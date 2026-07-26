import type { ReplyContext } from "../../shared/types.js";

export interface SlackMessageEventLike {
  channel: string;
  user?: string;
  ts?: string;
  thread_ts?: string;
  channel_type?: string;
}

export function deriveSessionKey(event: SlackMessageEventLike): string {
  // Unthreaded DM — one stable session per user (legacy behavior).
  if (event.channel_type === "im" && !event.thread_ts) {
    return `slack:dm:${event.user || "unknown"}`;
  }

  // Thread reply — use thread_ts (which is the root message's ts). Slack
  // Assistant Threads arrive as channel_type "im" WITH thread_ts, so they key
  // on their root here and get one session per thread. DM channel ids start
  // with "D" and channel ids with "C", so the two can never collide.
  if (event.thread_ts && event.thread_ts !== event.ts) {
    return `slack:${event.channel}:${event.thread_ts}`;
  }

  // Root message — use ts so thread replies will match
  return `slack:${event.channel}:${event.ts}`;
}

export function buildReplyContext(event: SlackMessageEventLike): ReplyContext {
  // Unthreaded DM — reply at top level, since there is no thread to reply into.
  if (event.channel_type === "im" && !event.thread_ts) {
    return {
      channel: event.channel,
      thread: null,
      messageTs: event.ts ?? null,
    };
  }

  // Threaded messages (channels, and DMs inside a Slack Assistant Thread)
  // always set thread so the bot replies inside the thread.
  // For root messages: thread = ts (starts a thread under the root)
  // For thread replies: thread = thread_ts (continues existing thread)
  const thread = event.thread_ts && event.thread_ts !== event.ts
    ? event.thread_ts
    : event.ts ?? null;

  return {
    channel: event.channel,
    thread,
    messageTs: event.ts ?? null,
  };
}

export function isOldSlackMessage(ts: string | undefined, bootTimeMs: number): boolean {
  if (!ts) return false;
  const secs = Number(ts.split(".")[0]);
  if (!Number.isFinite(secs)) return false;
  return secs * 1000 < bootTimeMs;
}
