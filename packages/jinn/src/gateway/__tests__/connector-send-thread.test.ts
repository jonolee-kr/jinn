import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { ServerResponse } from "node:http";
import type { Connector } from "../../shared/types.js";

/**
 * The thread a caller asked for has to survive the whole path: route →
 * connector → Slack API. SlackConnector.sendMessage posts at the channel root
 * by design (the proxy route picks between sendMessage and replyMessage
 * deliberately), so it is the SEND ROUTE that must choose replyMessage once a
 * thread is named. Getting this wrong is a visibility escalation, not a
 * cosmetic bug: a file requested for a thread lands in the open channel.
 *
 * These drive the real SlackConnector with @slack/bolt faked at the network
 * seam, so the assertions are the thread_ts Slack actually receives — on the
 * upload and on the trailing text chunks.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-connector-thread-"));
process.env.JINN_HOME = tmp;

const workspace = path.join(tmp, "workspace");
fs.mkdirSync(workspace, { recursive: true });

const reportPath = path.join(workspace, "report.pdf");
fs.writeFileSync(reportPath, Buffer.from("%PDF-1.7 quarterly numbers"));

const CHANNEL = "C0ENGINEERING";
const THREAD = "1720000000.000100";
/** Over one Slack message, so the send produces an initial_comment AND a trailing chunk. */
const LONG_TEXT = `${"Quarterly summary line.\n".repeat(200)}TAIL MARKER`;

interface SlackCall {
  method: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any;
}
const slackCalls: SlackCall[] = [];

vi.mock("@slack/bolt", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const MockApp = vi.fn(function (this: any) {
    this.client = {
      token: "xoxb-test",
      auth: { test: vi.fn().mockResolvedValue({ user_id: "UBOT" }) },
      chat: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        postMessage: async (args: any) => {
          slackCalls.push({ method: "chat.postMessage", args });
          return { ts: "1720000000.999900" };
        },
      },
      conversations: {
        open: vi.fn(),
        list: vi.fn(),
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      filesUploadV2: async (args: any) => {
        slackCalls.push({ method: "filesUploadV2", args });
        return { files: [{ files: [{ permalink: "https://slack.test/files/F1/report.pdf" }] }] };
      },
    };
    this.message = () => {};
    this.event = () => {};
    this.start = vi.fn().mockResolvedValue(undefined);
    this.stop = vi.fn().mockResolvedValue(undefined);
  });
  return { App: MockApp };
});

type Api = typeof import("../api.js");
let api: Api;
let ctx: import("../api.js").ApiContext;

function makeRes() {
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    writeHead(s: number) {
      status = s;
      return this;
    },
    setHeader() {
      return this;
    },
    end(buf?: Buffer | string) {
      if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
    },
  } as unknown as ServerResponse;
  return {
    res,
    get status() {
      return status;
    },
    get body() {
      const raw = Buffer.concat(chunks).toString("utf-8");
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    },
  };
}

function makeReq(method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}) {
  const payload = body !== undefined ? [Buffer.from(JSON.stringify(body))] : [];
  return Object.assign(Readable.from(payload), {
    method,
    url: urlPath,
    headers: { host: "localhost", "content-type": "application/json", ...headers },
  }) as unknown as Parameters<Api["handleApiRequest"]>[0];
}

async function send(body: unknown) {
  const cap = makeRes();
  await api.handleApiRequest(
    makeReq("POST", "/api/connectors/slack/send", body, { authorization: "Bearer test-token" }),
    cap.res,
    ctx,
  );
  return cap;
}

const uploads = () => slackCalls.filter((call) => call.method === "filesUploadV2");
const posts = () => slackCalls.filter((call) => call.method === "chat.postMessage");

beforeAll(async () => {
  api = await import("../api.js");
  const reg = await import("../../sessions/registry.js");
  reg.initDb();

  const { SlackConnector } = await import("../../connectors/slack/index.js");
  const connector = new SlackConnector({
    botToken: "xoxb-test",
    appToken: "xapp-test",
    ignoreOldMessagesOnBoot: false,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any) as unknown as Connector;

  ctx = {
    getConfig: () => ({ gateway: {}, engines: {} }),
    connectors: new Map<string, Connector>([["slack", connector]]),
    startTime: Date.now(),
    gatewayAuthToken: "test-token",
    emit: () => {},
  } as unknown as import("../api.js").ApiContext;
});

beforeEach(() => {
  slackCalls.length = 0;
});

describe("POST /api/connectors/:name/send — the requested thread reaches Slack", () => {
  it("threads the upload and the trailing chunks when the caller named a thread", async () => {
    const posted = await send({ channel: CHANNEL, text: LONG_TEXT, thread: THREAD, files: [reportPath] });

    expect(posted.status).toBe(200);
    expect(posted.body).toEqual({ status: "sent", files: 1 });

    expect(uploads()).toHaveLength(1);
    expect(uploads()[0].args.channel_id).toBe(CHANNEL);
    expect(uploads()[0].args.thread_ts).toBe(THREAD);
    expect(uploads()[0].args.initial_comment).toMatch(/^Quarterly summary line\./);

    expect(posts().length).toBeGreaterThan(0);
    for (const post of posts()) {
      expect(post.args.thread_ts).toBe(THREAD);
      expect(post.args.channel).toBe(CHANNEL);
    }
    expect(posts().at(-1)!.args.text).toContain("TAIL MARKER");
  });

  it("threads a text-only send too — no attachment is needed to escape the thread", async () => {
    const posted = await send({ channel: CHANNEL, text: LONG_TEXT, thread: THREAD });

    expect(posted.status).toBe(200);
    expect(posted.body).toEqual({ status: "sent" });

    expect(uploads()).toEqual([]);
    expect(posts().length).toBeGreaterThan(1);
    for (const post of posts()) {
      expect(post.args.thread_ts).toBe(THREAD);
    }
  });

  it("posts at the channel root when the caller named no thread", async () => {
    const posted = await send({ channel: CHANNEL, text: LONG_TEXT, files: [reportPath] });

    expect(posted.status).toBe(200);
    expect(posted.body).toEqual({ status: "sent", files: 1 });

    expect(uploads()).toHaveLength(1);
    expect(uploads()[0].args).not.toHaveProperty("thread_ts");

    expect(posts().length).toBeGreaterThan(0);
    for (const post of posts()) {
      expect(post.args).not.toHaveProperty("thread_ts");
    }
  });
});
