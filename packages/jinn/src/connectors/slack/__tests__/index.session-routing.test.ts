import { describe, it, expect, vi, beforeEach } from "vitest";
import type { IncomingMessage } from "../../../shared/types.js";

// Mock @slack/bolt before importing the connector. The App stub captures the
// handlers registered in start() so tests can drive synthetic events through
// the real handler body.
const registeredMessageHandlers: Array<(args: any) => Promise<void>> = [];
const registeredEventHandlers = new Map<string, (args: any) => Promise<void>>();
const mockStart = vi.fn().mockResolvedValue(undefined);
const mockAuthTest = vi.fn().mockResolvedValue({ user_id: "UBOT" });
const mockConversationsInfo = vi.fn().mockResolvedValue({ channel: { name: "general" } });
const mockConversationsReplies = vi.fn().mockResolvedValue({ messages: [] });

vi.mock("@slack/bolt", () => {
  const MockApp = vi.fn(function (this: any) {
    this.client = {
      token: "xoxb-test",
      auth: { test: mockAuthTest },
      conversations: { info: mockConversationsInfo, replies: mockConversationsReplies },
    };
    this.message = (handler: (args: any) => Promise<void>) => {
      registeredMessageHandlers.push(handler);
    };
    this.event = (name: string, handler: (args: any) => Promise<void>) => {
      registeredEventHandlers.set(name, handler);
    };
    this.start = mockStart;
    this.stop = vi.fn().mockResolvedValue(undefined);
  });
  return { App: MockApp };
});

vi.mock("../../../shared/logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

const { SlackConnector } = await import("../index.js");

const DM_CHANNEL = "D123";
const USER = "U123";
const THREAD_A = "1700000000.000100";
const THREAD_B = "1700009999.000700";

/** Boot the connector with a captured handler and return the message driver. */
async function boot(config: Record<string, unknown> = {}) {
  const connector = new SlackConnector({
    botToken: "xoxb-test",
    appToken: "xapp-test",
    ignoreOldMessagesOnBoot: false,
    ...config,
  } as any);
  const received: IncomingMessage[] = [];
  connector.onMessage((msg) => received.push(msg));
  await connector.start();

  const handler = registeredMessageHandlers.at(-1);
  expect(handler).toBeDefined();

  return {
    received,
    async send(event: Record<string, unknown>) {
      await handler!({ event: { user: USER, text: "hi", ...event } });
    },
  };
}

/** A DM message inside a Slack Assistant Thread rooted at `threadTs`. */
const assistantThread = (threadTs: string, ts = threadTs) => ({
  channel: DM_CHANNEL,
  channel_type: "im",
  ts,
  thread_ts: threadTs,
});

describe("SlackConnector session routing", () => {
  beforeEach(() => {
    registeredMessageHandlers.length = 0;
    registeredEventHandlers.clear();
    vi.clearAllMocks();
    mockAuthTest.mockResolvedValue({ user_id: "UBOT" });
    mockConversationsInfo.mockResolvedValue({ channel: { name: "general" } });
    mockConversationsReplies.mockResolvedValue({ messages: [] });
  });

  it("routes two assistant threads from the same user to distinct sessions", async () => {
    const { received, send } = await boot();

    await send(assistantThread(THREAD_A));
    await send(assistantThread(THREAD_B));

    expect(received).toHaveLength(2);
    expect(received[0].sessionKey).toBe(`slack:${DM_CHANNEL}:${THREAD_A}`);
    expect(received[1].sessionKey).toBe(`slack:${DM_CHANNEL}:${THREAD_B}`);
    expect(received[0].sessionKey).not.toBe(received[1].sessionKey);
  });

  it("resumes each assistant thread's own session on a follow-up", async () => {
    const { received, send } = await boot();

    await send(assistantThread(THREAD_A));
    await send(assistantThread(THREAD_B));
    await send(assistantThread(THREAD_A, "1700000500.000900"));
    await send(assistantThread(THREAD_B, "1700010500.000800"));

    expect(received.map((msg) => msg.sessionKey)).toEqual([
      `slack:${DM_CHANNEL}:${THREAD_A}`,
      `slack:${DM_CHANNEL}:${THREAD_B}`,
      `slack:${DM_CHANNEL}:${THREAD_A}`,
      `slack:${DM_CHANNEL}:${THREAD_B}`,
    ]);
  });

  it("keeps an ordinary unthreaded DM on the legacy per-user session key", async () => {
    const { received, send } = await boot();

    await send({ channel: DM_CHANNEL, channel_type: "im", ts: THREAD_A });

    expect(received).toHaveLength(1);
    expect(received[0].sessionKey).toBe(`slack:dm:${USER}`);
  });

  it("threads bot replies to the assistant thread root and leaves plain DMs unthreaded", async () => {
    const { received, send } = await boot();

    await send(assistantThread(THREAD_A));
    await send(assistantThread(THREAD_A, "1700000500.000900"));
    await send({ channel: DM_CHANNEL, channel_type: "im", ts: THREAD_A });

    expect(received[0].replyContext).toEqual({
      channel: DM_CHANNEL,
      thread: THREAD_A,
      messageTs: THREAD_A,
    });
    expect(received[1].replyContext).toEqual({
      channel: DM_CHANNEL,
      thread: THREAD_A,
      messageTs: "1700000500.000900",
    });
    expect(received[2].replyContext).toEqual({
      channel: DM_CHANNEL,
      thread: null,
      messageTs: THREAD_A,
    });
  });

  it("still skips channel root messages so the @mention-only policy holds", async () => {
    const { received, send } = await boot();

    await send({ channel: "C123", channel_type: "channel", ts: THREAD_A });

    expect(received).toHaveLength(0);
  });

  it("carries provenance and enforces the allowlist", async () => {
    const open = await boot();
    await open.send({ ...assistantThread(THREAD_A), text: "raw operator text" });

    expect(open.received[0].allowlistEnforced).toBe(false);
    expect(open.received[0].rawOperatorText).toBe("raw operator text");

    const gated = await boot({ allowFrom: [USER] });
    await gated.send(assistantThread(THREAD_A));
    await gated.send({ ...assistantThread(THREAD_B), user: "USTRANGER" });

    expect(gated.received).toHaveLength(1);
    expect(gated.received[0].userId).toBe(USER);
    expect(gated.received[0].allowlistEnforced).toBe(true);
  });
});
