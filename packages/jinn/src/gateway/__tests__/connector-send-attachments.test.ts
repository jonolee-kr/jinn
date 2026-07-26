import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { ServerResponse } from "node:http";
import { ensureSessionCapability } from "../../mcp/identity.js";
import { CALLER_SESSION_CAPABILITY_HEADER, CALLER_SESSION_HEADER, TOOL_CALL_HEADER, TOOL_CALL_HEADER_VALUE } from "../../mcp/identity.js";
import type { Connector, ConnectorCapabilities, OutboundAttachment, Target } from "../../shared/types.js";

/**
 * Route-level tests for outbound connector attachments.
 *
 * The security spine under test: the connector layer never touches the
 * filesystem. POST /api/connectors/:name/send does authority → capability →
 * path expansion → assessFileRead → caps → read bytes, and hands the connector
 * resolved bytes only.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-connector-send-"));
process.env.JINN_HOME = tmp;

const workspace = path.join(tmp, "workspace");
fs.mkdirSync(workspace, { recursive: true });

const reportPath = path.join(workspace, "report.pdf");
const REPORT_BYTES = Buffer.from("%PDF-1.7 quarterly numbers");
fs.writeFileSync(reportPath, REPORT_BYTES);

const shotPath = path.join(workspace, "shot.png");
const SHOT_BYTES = Buffer.from("\x89PNG\r\n\x1a\n screenshot", "binary");
fs.writeFileSync(shotPath, SHOT_BYTES);

const secretPath = path.join(workspace, ".env");
fs.writeFileSync(secretPath, "SLACK_BOT_TOKEN=xoxb-not-a-real-token");

// Sparse file: over the 50 MB cap by one byte, but costs no real disk. The cap
// is enforced by fstat before any bytes are read, so this never allocates.
const hugePath = path.join(workspace, "huge.bin");
fs.writeFileSync(hugePath, "");
fs.truncateSync(hugePath, 50 * 1024 * 1024 + 1);

/** Sparse too. Each is legal on its own; the three together exceed the request total. */
const sparse = (name: string, bytes: number) => {
  const target = path.join(workspace, name);
  fs.writeFileSync(target, "");
  fs.truncateSync(target, bytes);
  return target;
};
const MB = 1024 * 1024;
const chunkPaths = [sparse("chunk-a.bin", 20 * MB), sparse("chunk-b.bin", 20 * MB), sparse("chunk-c.bin", 20 * MB)];
// 30 + 20 lands exactly on the request total; 30 + 20 + 1 byte is one over it.
const thirtyPath = sparse("thirty.bin", 30 * MB);
const twentyPath = sparse("twenty.bin", 20 * MB);
const twentyPlusOnePath = sparse("twenty-plus-one.bin", 20 * MB + 1);
// Exactly at the per-file cap — the request total must not shrink what one file may be.
const atCapPath = sparse("at-cap.bin", 50 * MB);

type Api = typeof import("../api.js");
type Reg = typeof import("../../sessions/registry.js");
type Files = typeof import("../files.js");
let api: Api;
let reg: Reg;
let files: Files;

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

interface RecordedSend {
  /** Which transport verb the route chose — a named thread must not use sendMessage. */
  method: "sendMessage" | "replyMessage";
  target: Target;
  text: string;
  attachments?: readonly OutboundAttachment[];
}

/** A connector that records what the gateway handed it — never opens a path. */
function makeConnector(name: string, attachmentsOut: boolean, onSend?: () => never) {
  const sent: RecordedSend[] = [];
  const capabilities: ConnectorCapabilities = {
    threading: true,
    messageEdits: true,
    reactions: true,
    attachmentsIn: true,
    attachmentsOut,
  };
  const connector: Connector = {
    name,
    async start() {},
    async stop() {},
    getCapabilities: () => capabilities,
    getHealth: () => ({ status: "running", capabilities }),
    reconstructTarget: () => ({ channel: "" }),
    async sendMessage(target: Target, text: string, attachments?: readonly OutboundAttachment[]) {
      if (onSend) onSend();
      sent.push({ method: "sendMessage", target, text, attachments });
      return "1720000000.0001";
    },
    async replyMessage(target: Target, text: string, attachments?: readonly OutboundAttachment[]) {
      if (onSend) onSend();
      sent.push({ method: "replyMessage", target, text, attachments });
      return "1720000000.0002";
    },
    async addReaction() {},
    async removeReaction() {},
    async editMessage() {},
    onMessage() {},
  };
  return { connector, sent };
}

const slack = makeConnector("slack", true);
const telegram = makeConnector("telegram", false);
const broken = makeConnector("broken", true, () => {
  throw new Error("files.completeUploadExternal failed: not_in_channel");
});

const ctx = {
  getConfig: () => ({ gateway: {}, engines: {} }),
  connectors: new Map<string, Connector>([
    ["slack", slack.connector],
    ["telegram", telegram.connector],
    ["broken", broken.connector],
  ]),
  startTime: Date.now(),
  gatewayAuthToken: "test-token",
  emit: () => {},
} as unknown as import("../api.js").ApiContext;

const operatorHeaders = { authorization: "Bearer test-token" };

function toolHeaders(sessionId: string): Record<string, string> {
  return {
    [TOOL_CALL_HEADER]: TOOL_CALL_HEADER_VALUE,
    [CALLER_SESSION_HEADER]: sessionId,
    [CALLER_SESSION_CAPABILITY_HEADER]: ensureSessionCapability(sessionId),
  };
}

async function send(connector: string, body: unknown, headers: Record<string, string> = {}) {
  const cap = makeRes();
  await api.handleApiRequest(makeReq("POST", `/api/connectors/${connector}/send`, body, headers), cap.res, ctx);
  return cap;
}

beforeAll(async () => {
  api = await import("../api.js");
  reg = await import("../../sessions/registry.js");
  files = await import("../files.js");
  reg.initDb();
});

describe("POST /api/connectors/:name/send — outbound attachments", () => {
  it("hands the connector resolved bytes, never a path", async () => {
    const before = slack.sent.length;
    const posted = await send(
      "slack",
      { channel: "C123", text: "Report attached", files: [reportPath, shotPath] },
      operatorHeaders,
    );

    expect(posted.status).toBe(200);
    expect(posted.body).toEqual({ status: "sent", files: 2 });

    const call = slack.sent[before];
    expect(call.method).toBe("sendMessage");
    expect(call.target).toEqual({ channel: "C123", thread: undefined });
    expect(call.text).toBe("Report attached");
    expect(call.attachments).toEqual([
      { filename: "report.pdf", bytes: REPORT_BYTES, mime: "application/pdf" },
      { filename: "shot.png", bytes: SHOT_BYTES, mime: "image/png" },
    ]);
  });

  it("permits a capability-bound session — the caller this feature exists for", async () => {
    const session = reg.createSession({ engine: "codex", source: "web", sourceRef: "attach-sender" });
    const before = slack.sent.length;

    const posted = await send(
      "slack",
      { channel: "C123", text: "From an agent", files: [reportPath] },
      toolHeaders(session.id),
    );

    expect(posted.status).toBe(200);
    expect(posted.body).toEqual({ status: "sent", files: 1 });
    expect(slack.sent[before].attachments).toEqual([
      { filename: "report.pdf", bytes: REPORT_BYTES, mime: "application/pdf" },
    ]);
  });

  it("refuses an unidentified tool caller and an unauthenticated caller", async () => {
    const before = slack.sent.length;

    const unidentified = await send(
      "slack",
      { channel: "C123", text: "no identity", files: [reportPath] },
      { [TOOL_CALL_HEADER]: TOOL_CALL_HEADER_VALUE },
    );
    expect(unidentified.status).toBe(403);

    const unauthenticated = await send("slack", { channel: "C123", text: "no token", files: [reportPath] });
    expect(unauthenticated.status).toBe(403);

    expect(slack.sent.length).toBe(before);
  });
});

/**
 * The route-level test above cannot isolate the connector gate, because the
 * generic API guard already refuses anonymous mutations. These pin the gate
 * itself — specifically the deliberate divergence from
 * requireOperatorFileAuthority, which hard-403s `kind: "session"`.
 */
describe("requireConnectorFileAuthority", () => {
  function gate(headers: Record<string, string>) {
    const cap = makeRes();
    const req = makeReq("POST", "/api/connectors/slack/send", undefined, headers);
    const allowed = files.requireConnectorFileAuthority(req, cap.res, ctx);
    return { allowed, status: cap.status, body: cap.body };
  }

  it("permits the operator and a capability-bound session, refuses everyone else", () => {
    const session = reg.createSession({ engine: "codex", source: "web", sourceRef: "authority-probe" });

    expect(gate(operatorHeaders).allowed).toBe(true);
    expect(gate(toolHeaders(session.id)).allowed).toBe(true);

    const unidentified = gate({ [TOOL_CALL_HEADER]: TOOL_CALL_HEADER_VALUE });
    expect(unidentified.allowed).toBe(false);
    expect(unidentified.status).toBe(403);

    const anonymous = gate({});
    expect(anonymous.allowed).toBe(false);
    expect(anonymous.status).toBe(403);
  });

  it("refuses a session id that presents no capability", () => {
    const session = reg.createSession({ engine: "codex", source: "web", sourceRef: "capability-less" });
    const refused = gate({
      [TOOL_CALL_HEADER]: TOOL_CALL_HEADER_VALUE,
      [CALLER_SESSION_HEADER]: session.id,
    });

    expect(refused.allowed).toBe(false);
    expect(refused.status).toBe(403);
  });

  it("refuses a secret path for every caller, operator included", async () => {
    const before = slack.sent.length;
    const posted = await send(
      "slack",
      { channel: "C123", text: "exfil attempt", files: [secretPath] },
      operatorHeaders,
    );

    expect(posted.status).toBe(403);
    expect(posted.body).toEqual({ error: "Refusing to read environment secret files" });
    expect(slack.sent.length).toBe(before);
  });

  it("refuses an over-cap file, a missing file, and an over-count list", async () => {
    const before = slack.sent.length;

    const tooBig = await send("slack", { channel: "C123", text: "big", files: [hugePath] }, operatorHeaders);
    expect(tooBig.status).toBe(413);
    expect(tooBig.body).toEqual({ error: "attachment exceeds the 50 MB per-file limit" });

    const missing = path.join(workspace, "nope.txt");
    const notFound = await send("slack", { channel: "C123", text: "gone", files: [missing] }, operatorHeaders);
    expect(notFound.status).toBe(404);
    expect(notFound.body).toEqual({ error: `file not found: ${missing}` });

    const tooMany = await send(
      "slack",
      { channel: "C123", text: "many", files: Array.from({ length: 21 }, () => reportPath) },
      operatorHeaders,
    );
    expect(tooMany.status).toBe(400);
    expect(tooMany.body).toEqual({ error: "files must contain at most 20 local file paths" });

    expect(slack.sent.length).toBe(before);
  });

  /**
   * The per-file cap alone multiplies by the file cap: 20 × 50 MB of buffers
   * held at once, and concurrent requests multiply again. The total cap is a
   * SEPARATE limit, so it is asserted with files that are each individually
   * legal — and its message must name the total, because "per-file limit" is
   * unactionable for a caller whose every file is under the per-file cap.
   */
  it("refuses a request whose files sum past the total, naming the total not the per-file cap", async () => {
    const before = slack.sent.length;
    const posted = await send(
      "slack",
      { channel: "C123", text: "three legal files, illegal sum", files: chunkPaths },
      operatorHeaders,
    );

    expect(posted.status).toBe(413);
    expect(posted.body).toEqual({ error: "attachments exceed the 50 MB total limit for one request" });
    expect(slack.sent.length).toBe(before);
  });

  it("stops at the file that breaks the budget instead of resolving the rest of the list", async () => {
    const missing = path.join(workspace, "never-opened.txt");
    const posted = await send(
      "slack",
      { channel: "C123", text: "budget then a bad path", files: [...chunkPaths, missing] },
      operatorHeaders,
    );

    // The 404 the trailing path would raise never happens — the loop bailed.
    expect(posted.status).toBe(413);
    expect(posted.body).toEqual({ error: "attachments exceed the 50 MB total limit for one request" });
  });

  it("refuses a connector that cannot carry files instead of dropping them", async () => {
    const before = telegram.sent.length;
    const posted = await send(
      "telegram",
      { channel: "12345", text: "here you go", files: [reportPath] },
      operatorHeaders,
    );

    expect(posted.status).toBe(400);
    expect(posted.body).toEqual({ error: "connector telegram does not support outbound attachments" });
    expect(telegram.sent.length).toBe(before);
  });

  it("surfaces a transport failure instead of reporting a send that did not happen", async () => {
    const posted = await send(
      "broken",
      { channel: "C123", text: "will fail", files: [reportPath] },
      operatorHeaders,
    );

    expect(posted.status).toBe(502);
    expect(posted.body).toEqual({
      error: "connector send failed: files.completeUploadExternal failed: not_in_channel",
    });
  });

  it("passes a text-only send no attachments, and routes a named thread through replyMessage", async () => {
    const before = slack.sent.length;
    const posted = await send(
      "slack",
      { channel: "C123", text: "just text", thread: "1720000000.0003" },
      operatorHeaders,
    );

    expect(posted.status).toBe(200);
    expect(posted.body).toEqual({ status: "sent" });
    expect(slack.sent[before]).toEqual({
      method: "replyMessage",
      target: { channel: "C123", thread: "1720000000.0003" },
      text: "just text",
      attachments: undefined,
    });
  });

  it("routes an attachment send with a thread through replyMessage, not the channel root", async () => {
    const before = slack.sent.length;
    const posted = await send(
      "slack",
      { channel: "C123", text: "for the thread", thread: "1720000000.0004", files: [reportPath] },
      operatorHeaders,
    );

    expect(posted.status).toBe(200);
    expect(slack.sent[before].method).toBe("replyMessage");
    expect(slack.sent[before].target).toEqual({ channel: "C123", thread: "1720000000.0004" });
  });
});

/**
 * The budget's BOUNDARY is asserted against the resolver rather than the route:
 * a success here drops its buffers as soon as the assertion is done, where the
 * route's recording connector would retain 50 MB per accepted request for the
 * lifetime of the file. The route test above already proves the refusal
 * reaches the response.
 */
describe("resolveOutboundAttachments — the per-request byte budget", () => {
  it("accepts a list landing exactly on the total, and refuses it one byte over", () => {
    const exact = files.resolveOutboundAttachments([thirtyPath, twentyPath]);
    expect(exact.ok).toBe(true);
    expect(exact.ok && exact.attachments.map((a) => a.bytes.length)).toEqual([30 * MB, 20 * MB]);

    const over = files.resolveOutboundAttachments([thirtyPath, twentyPlusOnePath]);
    expect(over).toEqual({
      ok: false,
      status: 413,
      error: "attachments exceed the 50 MB total limit for one request",
    });
  });

  it("still accepts one file at exactly the per-file cap", () => {
    const resolved = files.resolveOutboundAttachments([atCapPath]);
    expect(resolved.ok).toBe(true);
    expect(resolved.ok && resolved.attachments[0].bytes.length).toBe(50 * MB);
  });

  it("reports the per-file limit — not the total — for a single oversized file", () => {
    expect(files.resolveOutboundAttachments([hugePath])).toEqual({
      ok: false,
      status: 413,
      error: "attachment exceeds the 50 MB per-file limit",
    });
  });
});
