import { describe, it, expect } from "vitest";
import { explainSlackError, resolveSlackChannelId, uploadSlackAttachments, type SlackFileApi } from "../upload.js";
import type { OutboundAttachment } from "../../../shared/types.js";

/**
 * The connector delegates the three-step external upload to the Bolt client's
 * filesUploadV2, which wraps getUploadURLExternal → POST bytes →
 * completeUploadExternal and throws on `ok: false`. The fake stands in for the
 * Slack Web API (network), never for the module under test.
 */

type Call = { method: string; args: unknown };

function makeApi(overrides: {
  channels?: Array<{ id: string; name: string }>;
  pages?: Array<{ channels: Array<{ id: string; name: string }>; next?: string }>;
  dmChannelId?: string;
  permalink?: string | null;
  uploadError?: unknown;
} = {}) {
  const calls: Call[] = [];
  const pages = overrides.pages ?? [{ channels: overrides.channels ?? [] }];
  let pageIndex = 0;
  const permalink = overrides.permalink === undefined ? "https://slack.test/files/F1/report.pdf" : overrides.permalink;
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
    async filesUploadV2(args) {
      calls.push({ method: "filesUploadV2", args });
      if (overrides.uploadError) throw overrides.uploadError;
      return { files: [{ files: permalink ? [{ permalink }] : [] }] };
    },
  };
  return { api, calls };
}

const REPORT_BYTES = Buffer.from("%PDF-1.7 numbers");
const REPORT: OutboundAttachment = { filename: "report.pdf", bytes: REPORT_BYTES, mime: "application/pdf" };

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

  it("refuses an empty target before spending an API call", async () => {
    const { api, calls } = makeApi();
    await expect(resolveSlackChannelId(api, "")).rejects.toThrow("Slack channel target is empty");
    await expect(resolveSlackChannelId(api, "  #  ")).rejects.toThrow("Slack channel target is empty");
    expect(calls).toEqual([]);
  });
});

describe("uploadSlackAttachments", () => {
  it("hands every file to filesUploadV2 in one call and returns the permalink", async () => {
    const { api, calls } = makeApi({ permalink: "https://slack.test/files/F9/shot.png" });
    const shotBytes = Buffer.from("png bytes");
    const shot: OutboundAttachment = { filename: "shot.png", bytes: shotBytes, mime: "image/png" };

    const permalink = await uploadSlackAttachments(api, "C0ENGINEERING", [REPORT, shot], {
      comment: "Report attached",
      threadTs: "1720000000.0001",
    });

    expect(calls).toEqual([
      {
        method: "filesUploadV2",
        args: {
          file_uploads: [
            { file: REPORT_BYTES, filename: "report.pdf", title: "report.pdf" },
            { file: shotBytes, filename: "shot.png", title: "shot.png" },
          ],
          channel_id: "C0ENGINEERING",
          initial_comment: "Report attached",
          thread_ts: "1720000000.0001",
        },
      },
    ]);
    expect(permalink).toBe("https://slack.test/files/F9/shot.png");
  });

  it("omits initial_comment and thread_ts when the caller gave neither, and honours an explicit title", async () => {
    const { api, calls } = makeApi();

    await uploadSlackAttachments(api, "C0ENGINEERING", [{ ...REPORT, title: "Q3 numbers" }], {});

    expect(calls).toEqual([
      {
        method: "filesUploadV2",
        args: {
          file_uploads: [{ file: REPORT_BYTES, filename: "report.pdf", title: "Q3 numbers" }],
          channel_id: "C0ENGINEERING",
        },
      },
    ]);
  });

  it("returns undefined when Slack shares the files but reports no permalink", async () => {
    const { api } = makeApi({ permalink: null });
    expect(await uploadSlackAttachments(api, "C0ENGINEERING", [REPORT], {})).toBeUndefined();
  });

  it("propagates a Slack API failure instead of resolving", async () => {
    const platformError = Object.assign(new Error("An API error occurred: not_in_channel"), {
      code: "slack_webapi_platform_error",
      data: { ok: false, error: "not_in_channel" },
    });
    const { api } = makeApi({ uploadError: platformError });

    await expect(uploadSlackAttachments(api, "C0ENGINEERING", [REPORT], {})).rejects.toBe(platformError);
  });

  it("refuses an empty file before calling Slack — zero-length uploads are rejected", async () => {
    const { api, calls } = makeApi();

    await expect(
      uploadSlackAttachments(api, "C0ENGINEERING", [{ filename: "empty.txt", bytes: Buffer.alloc(0) }], {}),
    ).rejects.toThrow("Refusing to upload an empty file: empty.txt");
    expect(calls).toEqual([]);
  });

  /**
   * filesUploadV2's `file` accepts string | Buffer | Stream, and a STRING is
   * read from disk by the SDK itself — which would bypass assessFileRead, the
   * authority check and the size caps entirely. The guard must fail closed even
   * when a future refactor casts a path through `any`, so these drive it with
   * exactly that shape rather than trusting the type system.
   */
  it("refuses a path string in place of bytes — the SDK would read it from disk", async () => {
    const { api, calls } = makeApi();
    const smuggled = { filename: "passwd", bytes: "/etc/passwd" } as unknown as OutboundAttachment;

    await expect(uploadSlackAttachments(api, "C0ENGINEERING", [smuggled], {})).rejects.toThrow(
      "Refusing to upload passwd: attachment bytes must be a Buffer, not a path — a string makes the Slack SDK read from disk and bypass the gateway's file-read policy",
    );
    expect(calls).toEqual([]);
  });

  it("refuses any non-Buffer body, including one smuggled alongside a valid file", async () => {
    const { api, calls } = makeApi();
    const stream = { filename: "piped.bin", bytes: { pipe: () => {} } } as unknown as OutboundAttachment;

    await expect(uploadSlackAttachments(api, "C0ENGINEERING", [REPORT, stream], {})).rejects.toThrow(
      "Refusing to upload piped.bin: attachment bytes must be a Buffer",
    );
    expect(calls).toEqual([]);
  });

  /**
   * Omitting channel_id makes Slack upload the file PRIVATELY instead of
   * erroring, so a resolution bug would read as success while the operator
   * receives nothing.
   */
  it("refuses an unresolved channel rather than uploading the file privately", async () => {
    const { api, calls } = makeApi();

    await expect(uploadSlackAttachments(api, "", [REPORT], {})).rejects.toThrow(
      "Refusing to upload to an unresolved Slack channel — an omitted channel_id uploads the file privately instead of failing",
    );
    await expect(uploadSlackAttachments(api, "   ", [REPORT], {})).rejects.toThrow(
      "Refusing to upload to an unresolved Slack channel",
    );
    expect(calls).toEqual([]);
  });
});

describe("explainSlackError", () => {
  const platform = (data: Record<string, unknown>) =>
    Object.assign(new Error("An API error occurred"), { code: "slack_webapi_platform_error", data });

  it("names the missing scope so the failure is actionable", () => {
    expect(explainSlackError(platform({ ok: false, error: "missing_scope", needed: "files:write" }))).toBe(
      "missing_scope (needs scope: files:write) — the Slack app is missing a scope",
    );
  });

  it("maps the terse codes that actually bite", () => {
    expect(explainSlackError(platform({ error: "not_in_channel" }))).toBe(
      "not_in_channel — the bot is not a member of that channel; invite it with /invite",
    );
    expect(explainSlackError(platform({ error: "channel_not_found" }))).toBe(
      "channel_not_found — the channel id/name is wrong, or the bot cannot see that conversation",
    );
    expect(explainSlackError(platform({ error: "invalid_auth" }))).toBe(
      "invalid_auth — the bot token was rejected; check connectors.instances[].botToken",
    );
  });

  it("passes an unmapped code through, and falls back to the message for a non-Slack error", () => {
    expect(explainSlackError(platform({ error: "ratelimited" }))).toBe("ratelimited");
    expect(explainSlackError(new Error("socket hang up"))).toBe("socket hang up");
  });
});
