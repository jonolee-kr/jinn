import type { OutboundAttachment } from "../../shared/types.js";

/**
 * Outbound file uploads for Slack.
 *
 * `files.upload` is deprecated, so this uses the three-step external flow:
 * reserve a slot per file (`files.getUploadURLExternal`), POST the bytes to the
 * returned URL, then share them all in one message
 * (`files.completeUploadExternal`). Requires the `files:write` scope.
 *
 * The module takes bytes, never paths — the gateway has already applied the
 * file-read policy and the size caps by the time anything lands here.
 */

const SLACK_USER_ID = /^U[A-Z0-9]{6,}$/;
const SLACK_CHANNEL_ID = /^[CDG][A-Z0-9]{6,}$/;
const CHANNEL_PAGE_SIZE = 200;

/** The subset of the Slack Web API this module calls. */
export interface SlackFileApi {
  conversations: {
    open(args: { users: string }): Promise<{ channel?: { id?: string } }>;
    list(args: {
      limit: number;
      exclude_archived: boolean;
      types: string;
      cursor?: string;
    }): Promise<{
      channels?: Array<{ id?: string; name?: string }>;
      response_metadata?: { next_cursor?: string };
    }>;
  };
  files: {
    getUploadURLExternal(args: {
      filename: string;
      length: number;
    }): Promise<{ upload_url?: string; file_id?: string }>;
    completeUploadExternal(args: {
      files: Array<{ id: string; title: string }>;
      channel_id: string;
      initial_comment?: string;
      thread_ts?: string;
    }): Promise<unknown>;
  };
}

/** Just enough of `fetch` for the byte POST, so the flow is testable offline. */
export type UploadFetch = (
  url: string,
  init: { method: "POST"; body: FormData },
) => Promise<{ ok: boolean; status: number; statusText: string }>;

const defaultFetch: UploadFetch = (url, init) => fetch(url, init);

/**
 * Turn any target spelling into the channel id `files.completeUploadExternal`
 * needs: `Uxxxx` opens (or reuses) a DM, `Cxxxx`/`Dxxxx`/`Gxxxx` passes
 * through, anything else is looked up by name.
 */
export async function resolveSlackChannelId(api: SlackFileApi, target: string): Promise<string> {
  const cleaned = target.replace(/^[@#]/, "");
  if (SLACK_USER_ID.test(cleaned)) {
    const dm = await api.conversations.open({ users: cleaned });
    const id = dm.channel?.id;
    if (!id) throw new Error(`Slack could not open a DM with ${cleaned}`);
    return id;
  }
  if (SLACK_CHANNEL_ID.test(cleaned)) return cleaned;
  return findChannelIdByName(api, cleaned);
}

async function findChannelIdByName(api: SlackFileApi, name: string): Promise<string> {
  let cursor: string | undefined;
  do {
    const page = await api.conversations.list({
      limit: CHANNEL_PAGE_SIZE,
      exclude_archived: true,
      types: "public_channel,private_channel",
      ...(cursor ? { cursor } : {}),
    });
    const hit = page.channels?.find((channel) => channel.name === name);
    if (hit?.id) return hit.id;
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor);
  throw new Error(`Slack channel "${name}" not found (or the bot cannot see it)`);
}

/**
 * Upload every attachment and share them in a single message. Throws on any
 * failure — a partially uploaded set is never completed, and the caller is
 * never told a send succeeded when the files did not land.
 */
export async function uploadSlackAttachments(
  api: SlackFileApi,
  channelId: string,
  attachments: readonly OutboundAttachment[],
  options: { comment?: string; threadTs?: string } = {},
  fetchImpl: UploadFetch = defaultFetch,
): Promise<void> {
  const uploaded: Array<{ id: string; title: string }> = [];
  for (const attachment of attachments) {
    uploaded.push(await reserveAndPut(api, attachment, fetchImpl));
  }
  await api.files.completeUploadExternal({
    files: uploaded,
    channel_id: channelId,
    ...(options.comment ? { initial_comment: options.comment } : {}),
    ...(options.threadTs ? { thread_ts: options.threadTs } : {}),
  });
}

async function reserveAndPut(
  api: SlackFileApi,
  attachment: OutboundAttachment,
  fetchImpl: UploadFetch,
): Promise<{ id: string; title: string }> {
  if (attachment.bytes.length === 0) {
    throw new Error(`Refusing to upload an empty file: ${attachment.filename}`);
  }
  const ticket = await api.files.getUploadURLExternal({
    filename: attachment.filename,
    length: attachment.bytes.length,
  });
  if (!ticket.upload_url || !ticket.file_id) {
    throw new Error(`Slack did not return an upload slot for ${attachment.filename}`);
  }

  const form = new FormData();
  // Buffer's backing store types as ArrayBufferLike, which is not a BlobPart.
  // Node Buffers are never SharedArrayBuffer-backed, so re-view the same bytes
  // rather than copying the whole attachment.
  const view = new Uint8Array(
    attachment.bytes.buffer as ArrayBuffer,
    attachment.bytes.byteOffset,
    attachment.bytes.byteLength,
  );
  form.append("file", new Blob([view]), attachment.filename);
  const put = await fetchImpl(ticket.upload_url, { method: "POST", body: form });
  if (!put.ok) {
    throw new Error(`Upload of ${attachment.filename} failed: ${put.status} ${put.statusText}`);
  }

  return { id: ticket.file_id, title: attachment.title || attachment.filename };
}
