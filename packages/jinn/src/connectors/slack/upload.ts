import type { OutboundAttachment } from "../../shared/types.js";

/**
 * Outbound file uploads for Slack.
 *
 * The Bolt client already ships `filesUploadV2`, which wraps the whole
 * three-step external flow (`files.getUploadURLExternal` → POST the bytes →
 * `files.completeUploadExternal`; `files.upload` is deprecated) and throws on
 * Slack's HTTP-200-with-`ok:false` failures. So this module only resolves the
 * channel, shapes the call, and translates errors — it does not re-implement
 * the protocol. Requires the `files:write` scope.
 *
 * It takes bytes, never paths: the gateway has already applied the file-read
 * policy and the size caps by the time anything lands here.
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
  filesUploadV2(args: {
    file_uploads: Array<{ file: Buffer; filename: string; title: string }>;
    channel_id: string;
    initial_comment?: string;
    thread_ts?: string;
  }): Promise<{ files?: Array<{ files?: Array<{ permalink?: string }> }> }>;
}

/**
 * Turn any target spelling into the channel id `filesUploadV2` needs: `Uxxxx`
 * opens (or reuses) a DM, `Cxxxx`/`Dxxxx`/`Gxxxx` passes through, anything else
 * is looked up by name.
 */
export async function resolveSlackChannelId(api: SlackFileApi, target: string): Promise<string> {
  const cleaned = target.trim().replace(/^[@#]/, "").trim();
  if (!cleaned) throw new Error("Slack channel target is empty");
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
 * Upload every attachment and share them in a single message — files that share
 * a channel, thread and comment are completed together by filesUploadV2.
 * Returns the permalink Slack reports, for proof the files actually landed.
 * Throws on any failure, so a caller is never told a send succeeded when the
 * files did not.
 */
export async function uploadSlackAttachments(
  api: SlackFileApi,
  channelId: string,
  attachments: readonly OutboundAttachment[],
  options: { comment?: string; threadTs?: string } = {},
): Promise<string | undefined> {
  // Slack uploads a file PRIVATELY when channel_id is missing rather than
  // erroring, so a resolution bug would read as a successful send while the
  // operator receives nothing. Refuse instead.
  if (!channelId.trim()) {
    throw new Error(
      "Refusing to upload to an unresolved Slack channel — an omitted channel_id uploads the file privately instead of failing",
    );
  }
  for (const attachment of attachments) {
    // filesUploadV2's `file` accepts string | Buffer | Stream, and it reads a
    // STRING from disk itself — which would bypass assessFileRead, the caller
    // authority check and the size/count caps that exist precisely because
    // connectors must never touch the filesystem. Assert rather than trust the
    // type: this has to fail closed even if someone later casts through `any`
    // or "simplifies" by threading a path here.
    if (!Buffer.isBuffer(attachment.bytes)) {
      throw new Error(
        `Refusing to upload ${attachment.filename}: attachment bytes must be a Buffer, not a path — a string makes the Slack SDK read from disk and bypass the gateway's file-read policy`,
      );
    }
    if (attachment.bytes.length === 0) throw new Error(`Refusing to upload an empty file: ${attachment.filename}`);
  }

  const result = await api.filesUploadV2({
    file_uploads: attachments.map((attachment) => ({
      file: attachment.bytes,
      filename: attachment.filename,
      title: attachment.title || attachment.filename,
    })),
    channel_id: channelId,
    ...(options.comment ? { initial_comment: options.comment } : {}),
    ...(options.threadTs ? { thread_ts: options.threadTs } : {}),
  });

  return result.files?.flatMap((completion) => completion.files ?? []).find((file) => file.permalink)?.permalink;
}

/** Slack's terse codes, mapped to something the operator can act on. */
const SLACK_ERROR_HINTS: Record<string, string> = {
  not_in_channel: "the bot is not a member of that channel; invite it with /invite",
  channel_not_found: "the channel id/name is wrong, or the bot cannot see that conversation",
  missing_scope: "the Slack app is missing a scope",
  invalid_auth: "the bot token was rejected; check connectors.instances[].botToken",
};

/**
 * Describe a failed Slack call. The Web API answers HTTP 200 with `ok: false`;
 * the Bolt client turns that into a thrown error carrying the terse code (and
 * `needed` for scope failures) on `.data`, which a bare `err.message` drops.
 */
export function explainSlackError(err: unknown): string {
  const data = (err as { data?: { error?: string; needed?: string } } | null)?.data;
  const code = data?.error;
  if (!code) return err instanceof Error ? err.message : String(err);
  const needed = data?.needed ? ` (needs scope: ${data.needed})` : "";
  const hint = SLACK_ERROR_HINTS[code];
  return hint ? `${code}${needed} — ${hint}` : `${code}${needed}`;
}
