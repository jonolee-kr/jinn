import { describe, it, expect } from "vitest";
import { resolveSlackChannelId, uploadSlackAttachments, type SlackFileApi, type UploadFetch } from "../upload.js";
import type { OutboundAttachment } from "../../../shared/types.js";

/**
 * The three-step external upload flow (files.upload is deprecated):
 * files.getUploadURLExternal → POST the bytes → files.completeUploadExternal.
 * The fake stands in for the Slack Web API (network), never for the module
 * under test.
 */

type Call = { method: string; args: unknown };

function makeApi(overrides: {
  channels?: Array<{ id: string; name: string }>;
  pages?: Array<{ channels: Array<{ id: string; name: string }>; next?: string }>;
  dmChannelId?: string;
} = {}) {
  const calls: Call[] = [];
  const pages = overrides.pages ?? [{ channels: overrides.channels ?? [] }];
  let pageIndex = 0;
  const api: SlackFileApi = {
    conversations: {
      async open(args) {
        calls.push({ method: "conversations.open", args });
        return { channel: { id: overrides.dmChannelId ?? "D0PERATOR" } };
      },
      async list(args) {
        calls.push({ method: "conversations.list", args });
        const page = pages[pageIndex++];
        return {
          channels: page.channels,
          ...(page.next ? { response_metadata: { next_cursor: page.next } } : {}),
        };
      },
    },
    files: {
      async getUploadURLExternal(args) {
        calls.push({ method: "files.getUploadURLExternal", args });
        return { upload_url: `https://files.slack.test/upload/${args.filename}`, file_id: `F_${args.filename}` };
      },
      async completeUploadExternal(args) {
        calls.push({ method: "files.completeUploadExternal", args });
        return { files: [{ id: "F_done" }] };
      },
    },
  };
  return { api, calls };
}

function makeFetch(result: { ok: boolean; status: number; statusText: string } = { ok: true, status: 200, statusText: "OK" }) {
  const puts: Array<{ url: string; method: string }> = [];
  const fetchImpl: UploadFetch = async (url, init) => {
    puts.push({ url, method: init.method });
    return result;
  };
  return { fetchImpl, puts };
}

const REPORT: OutboundAttachment = {
  filename: "report.pdf",
  bytes: Buffer.from("%PDF-1.7 numbers"),
  mime: "application/pdf",
};

describe("resolveSlackChannelId", () => {
  it("passes a channel id through untouched", async () => {
    const { api, calls } = makeApi();
    expect(await resolveSlackChannelId(api, "C0ENGINEERING")).toBe("C0ENGINEERING");
    expect(calls).toEqual([]);
  });

  it("opens a DM for a user id, with or without the @ prefix", async () => {
    const { api, calls } = makeApi({ dmChannelId: "D0JONATHAN" });
    expect(await resolveSlackChannelId(api, "@U0JONATHAN")).toBe("D0JONATHAN");
    expect(calls).toEqual([{ method: "conversations.open", args: { users: "U0JONATHAN" } }]);
  });

  it("pages conversations.list to resolve a #name", async () => {
    const { api, calls } = makeApi({
      pages: [
        { channels: [{ id: "C0RANDOM", name: "random" }], next: "cursor-2" },
        { channels: [{ id: "C0GENERAL", name: "general" }] },
      ],
    });

    expect(await resolveSlackChannelId(api, "#general")).toBe("C0GENERAL");
    expect(calls).toEqual([
      {
        method: "conversations.list",
        args: { limit: 200, exclude_archived: true, types: "public_channel,private_channel" },
      },
      {
        method: "conversations.list",
        args: { limit: 200, exclude_archived: true, types: "public_channel,private_channel", cursor: "cursor-2" },
      },
    ]);
  });

  it("throws when the name is not visible to the bot", async () => {
    const { api } = makeApi({ channels: [{ id: "C0RANDOM", name: "random" }] });
    await expect(resolveSlackChannelId(api, "#secret-ops")).rejects.toThrow(
      'Slack channel "secret-ops" not found (or the bot cannot see it)',
    );
  });
});

describe("uploadSlackAttachments", () => {
  it("reserves a slot, POSTs the bytes, then shares every file in one message", async () => {
    const { api, calls } = makeApi();
    const { fetchImpl, puts } = makeFetch();
    const shot: OutboundAttachment = { filename: "shot.png", bytes: Buffer.from("png bytes"), mime: "image/png" };

    await uploadSlackAttachments(
      api,
      "C0ENGINEERING",
      [REPORT, shot],
      { comment: "Report attached", threadTs: "1720000000.0001" },
      fetchImpl,
    );

    expect(calls).toEqual([
      { method: "files.getUploadURLExternal", args: { filename: "report.pdf", length: REPORT.bytes.length } },
      { method: "files.getUploadURLExternal", args: { filename: "shot.png", length: shot.bytes.length } },
      {
        method: "files.completeUploadExternal",
        args: {
          files: [
            { id: "F_report.pdf", title: "report.pdf" },
            { id: "F_shot.png", title: "shot.png" },
          ],
          channel_id: "C0ENGINEERING",
          initial_comment: "Report attached",
          thread_ts: "1720000000.0001",
        },
      },
    ]);
    expect(puts).toEqual([
      { url: "https://files.slack.test/upload/report.pdf", method: "POST" },
      { url: "https://files.slack.test/upload/shot.png", method: "POST" },
    ]);
  });

  it("omits initial_comment and thread_ts when the caller gave neither, and honours an explicit title", async () => {
    const { api, calls } = makeApi();
    const { fetchImpl } = makeFetch();

    await uploadSlackAttachments(api, "C0ENGINEERING", [{ ...REPORT, title: "Q3 numbers" }], {}, fetchImpl);

    expect(calls[1]).toEqual({
      method: "files.completeUploadExternal",
      args: {
        files: [{ id: "F_report.pdf", title: "Q3 numbers" }],
        channel_id: "C0ENGINEERING",
      },
    });
  });

  it("throws when the byte upload is rejected — never completes a partial share", async () => {
    const { api, calls } = makeApi();
    const { fetchImpl } = makeFetch({ ok: false, status: 413, statusText: "Payload Too Large" });

    await expect(uploadSlackAttachments(api, "C0ENGINEERING", [REPORT], {}, fetchImpl)).rejects.toThrow(
      "Upload of report.pdf failed: 413 Payload Too Large",
    );
    expect(calls.map((c) => c.method)).toEqual(["files.getUploadURLExternal"]);
  });

  it("throws when Slack hands back no upload slot", async () => {
    const { api } = makeApi();
    api.files.getUploadURLExternal = async () => ({});
    const { fetchImpl } = makeFetch();

    await expect(uploadSlackAttachments(api, "C0ENGINEERING", [REPORT], {}, fetchImpl)).rejects.toThrow(
      "Slack did not return an upload slot for report.pdf",
    );
  });

  it("refuses an empty file — Slack rejects zero-length uploads", async () => {
    const { api } = makeApi();
    const { fetchImpl } = makeFetch();

    await expect(
      uploadSlackAttachments(api, "C0ENGINEERING", [{ filename: "empty.txt", bytes: Buffer.alloc(0) }], {}, fetchImpl),
    ).rejects.toThrow("Refusing to upload an empty file: empty.txt");
  });
});
