import { expect, test } from "vitest";
import { buildReplyContext, deriveSessionKey, isOldSlackMessage } from "./threads.js";

test("deriveSessionKey keeps DM sessions per user", () => {
  const key = deriveSessionKey({
    channel: "D123",
    user: "U123",
    channel_type: "im",
    ts: "1700000000.000100",
  });
  expect(key).toBe("slack:dm:U123");
});

test("deriveSessionKey uses ts for channel root messages", () => {
  const key = deriveSessionKey({
    channel: "C123",
    user: "U123",
    ts: "1700000000.000100",
  });
  expect(key).toBe("slack:C123:1700000000.000100");
});

test("deriveSessionKey uses thread_ts for thread replies (matches root)", () => {
  const key = deriveSessionKey({
    channel: "C123",
    user: "U123",
    ts: "1700000100.000200",
    thread_ts: "1700000000.000100",
  });
  expect(key).toBe("slack:C123:1700000000.000100");
});

test("deriveSessionKey treats same-ts thread_ts as root message", () => {
  const key = deriveSessionKey({
    channel: "C123",
    user: "U123",
    ts: "1700000000.000100",
    thread_ts: "1700000000.000100",
  });
  expect(key).toBe("slack:C123:1700000000.000100");
});

test("buildReplyContext sets thread for channel root messages", () => {
  const context = buildReplyContext({
    channel: "C123",
    ts: "1700000000.000100",
    channel_type: "channel",
  });
  expect(context).toEqual({
    channel: "C123",
    thread: "1700000000.000100",
    messageTs: "1700000000.000100",
  });
});

test("buildReplyContext sets thread_ts for thread replies", () => {
  const context = buildReplyContext({
    channel: "C123",
    ts: "1700000100.000200",
    thread_ts: "1700000000.000100",
  });
  expect(context).toEqual({
    channel: "C123",
    thread: "1700000000.000100",
    messageTs: "1700000100.000200",
  });
});

test("buildReplyContext does NOT set thread for DMs", () => {
  const context = buildReplyContext({
    channel: "D123",
    ts: "1700000000.000100",
    channel_type: "im",
  });
  expect(context).toEqual({
    channel: "D123",
    thread: null,
    messageTs: "1700000000.000100",
  });
});

test("isOldSlackMessage compares against boot time", () => {
  expect(isOldSlackMessage("1700000000.000100", 1700000001000)).toBe(true);
  expect(isOldSlackMessage("1700000002.000100", 1700000001000)).toBe(false);
});

// ── Slack Assistant Threads (ENG-2) ────────────────────────────────────────
// Assistant Threads arrive as channel_type "im" WITH thread_ts set. They must
// key on the thread root so each thread is its own Jinn session, while an
// unthreaded DM keeps the legacy per-user key.

test("deriveSessionKey keeps an unthreaded DM separate from a threaded DM", () => {
  const base = { channel: "D123", user: "U123", channel_type: "im", ts: "1700000000.000100" };
  const unthreaded = deriveSessionKey(base);
  const threaded = deriveSessionKey({ ...base, thread_ts: "1700000000.000100" });

  expect(unthreaded).toBe("slack:dm:U123");
  expect(threaded).not.toBe(unthreaded);
});

test("deriveSessionKey uses the thread root for an assistant thread root message", () => {
  const key = deriveSessionKey({
    channel: "D123",
    user: "U123",
    channel_type: "im",
    ts: "1700000000.000100",
    thread_ts: "1700000000.000100",
  });
  expect(key).toBe("slack:D123:1700000000.000100");
});

test("deriveSessionKey resumes an assistant thread from its replies", () => {
  const root = deriveSessionKey({
    channel: "D123",
    user: "U123",
    channel_type: "im",
    ts: "1700000000.000100",
    thread_ts: "1700000000.000100",
  });
  const reply = deriveSessionKey({
    channel: "D123",
    user: "U123",
    channel_type: "im",
    ts: "1700000500.000900",
    thread_ts: "1700000000.000100",
  });

  expect(reply).toBe("slack:D123:1700000000.000100");
  expect(reply).toBe(root);
});

test("deriveSessionKey separates two assistant threads in the same DM channel", () => {
  const first = deriveSessionKey({
    channel: "D123",
    user: "U123",
    channel_type: "im",
    ts: "1700000000.000100",
    thread_ts: "1700000000.000100",
  });
  const second = deriveSessionKey({
    channel: "D123",
    user: "U123",
    channel_type: "im",
    ts: "1700009999.000700",
    thread_ts: "1700009999.000700",
  });

  expect(first).toBe("slack:D123:1700000000.000100");
  expect(second).toBe("slack:D123:1700009999.000700");
  expect(first).not.toBe(second);
});

test("buildReplyContext threads bot replies into an assistant thread root", () => {
  const context = buildReplyContext({
    channel: "D123",
    channel_type: "im",
    ts: "1700000000.000100",
    thread_ts: "1700000000.000100",
  });
  expect(context).toEqual({
    channel: "D123",
    thread: "1700000000.000100",
    messageTs: "1700000000.000100",
  });
});

test("buildReplyContext threads bot replies onto an assistant thread reply", () => {
  const context = buildReplyContext({
    channel: "D123",
    channel_type: "im",
    ts: "1700000500.000900",
    thread_ts: "1700000000.000100",
  });
  expect(context).toEqual({
    channel: "D123",
    thread: "1700000000.000100",
    messageTs: "1700000500.000900",
  });
});

test("channel routing is unchanged by DM threading", () => {
  const root = { channel: "C123", user: "U123", channel_type: "channel", ts: "1700000000.000100" };
  const reply = { ...root, ts: "1700000100.000200", thread_ts: "1700000000.000100" };

  expect(deriveSessionKey(root)).toBe("slack:C123:1700000000.000100");
  expect(deriveSessionKey(reply)).toBe("slack:C123:1700000000.000100");
  expect(buildReplyContext(root)).toEqual({
    channel: "C123",
    thread: "1700000000.000100",
    messageTs: "1700000000.000100",
  });
  expect(buildReplyContext(reply)).toEqual({
    channel: "C123",
    thread: "1700000000.000100",
    messageTs: "1700000100.000200",
  });
});
