import { describe, expect, it, vi } from "vitest";
import { SlackConnector } from "../index.js";
import type { IncomingMessage, SlackConnectorConfig } from "../../../shared/types.js";
import { logger } from "../../../shared/logger.js";

type SlackEvent = {
  channel: string;
  channel_type?: string;
  user?: string;
  ts: string;
  thread_ts?: string;
  text?: string;
  team?: string;
  bot_id?: string;
  files?: unknown[];
};

function futureTs(offset = 0): string {
  return `${Math.floor(Date.now() / 1000) + 60 + offset}.000001`;
}

function messageEvent(overrides: Partial<SlackEvent> = {}): SlackEvent {
  return {
    channel: "C1",
    channel_type: "channel",
    user: "U1",
    ts: futureTs(),
    text: "follow-up",
    team: "T1",
    ...overrides,
  };
}

function makeConnector(
  config: Partial<SlackConnectorConfig> = {},
  deps?: { hasClaimedSession?: (sessionKey: string) => boolean },
) {
  const connector = new SlackConnector({
    appToken: "xapp-test",
    botToken: "xoxb-test",
    ...config,
  }, deps);
  const client = {
    token: "xoxb-test",
    auth: { test: vi.fn().mockResolvedValue({ user_id: "B1" }) },
    conversations: {
      replies: vi.fn().mockResolvedValue({ messages: [{ text: "parent message" }] }),
      info: vi.fn().mockResolvedValue({ channel: { name: "general" } }),
    },
  };
  (connector as any).app.client = client;
  const dispatched: IncomingMessage[] = [];
  connector.onMessage((message) => dispatched.push(message));
  return { connector, client, dispatched };
}

async function deliverMessage(connector: SlackConnector, event: SlackEvent): Promise<void> {
  await (connector as any).handleMessageEvent(event);
}

async function deliverMention(connector: SlackConnector, event: SlackEvent): Promise<void> {
  await (connector as any).handleMentionEvent(event);
}

describe("SlackConnector channel policy", () => {
  it("accepts DMs without a mention under the mention policy", async () => {
    const { connector, dispatched } = makeConnector({ channelPolicy: "mention" });
    const event = messageEvent({ channel: "D1", channel_type: "im", user: "U_DM", text: "hello" });

    await deliverMessage(connector, event);

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      sessionKey: "slack:dm:U_DM",
      text: "hello",
    });
  });

  it.each(["open-threads", "mention"] as const)("ignores channel roots without a mention in %s mode", async (channelPolicy) => {
    const { connector, client, dispatched } = makeConnector({ channelPolicy });

    await deliverMessage(connector, messageEvent({ thread_ts: undefined }));

    expect(dispatched).toHaveLength(0);
    expect(client.conversations.replies).not.toHaveBeenCalled();
    expect(client.conversations.info).not.toHaveBeenCalled();
  });

  it("dispatches a channel-root mention exactly once with stripped text", async () => {
    const { connector, dispatched } = makeConnector({ channelPolicy: "mention" });
    (connector as any).botUserId = "B1";
    const event = messageEvent({ ts: futureTs(1), text: "<@B1> investigate this" });

    await deliverMention(connector, event);
    await deliverMessage(connector, event);

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      sessionKey: `slack:C1:${event.ts}`,
      text: "investigate this",
    });
  });

  it.each(["mention-first", "message-first"] as const)("deduplicates a thread mention when %s is delivered", async (order) => {
    const claims = vi.fn(() => false);
    const { connector, dispatched } = makeConnector({ channelPolicy: "mention" }, { hasClaimedSession: claims });
    (connector as any).botUserId = "B1";
    const rootTs = futureTs(2);
    const event = messageEvent({ ts: futureTs(3), thread_ts: rootTs, text: "<@B1> continue" });

    if (order === "mention-first") {
      await deliverMention(connector, event);
      await deliverMessage(connector, event);
    } else {
      await deliverMessage(connector, event);
      await deliverMention(connector, event);
    }

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      sessionKey: `slack:C1:${rootTs}`,
      text: "continue",
    });
    expect(claims).not.toHaveBeenCalled();
  });

  it("drops an unclaimed channel thread without Slack API calls", async () => {
    const claimedSessions = new Set<string>();
    const hasClaimedSession = vi.fn((key: string) => claimedSessions.has(key));
    const { connector, client, dispatched } = makeConnector(
      { channelPolicy: "mention" },
      { hasClaimedSession },
    );
    const rootTs = futureTs(4);

    await deliverMessage(connector, messageEvent({ ts: futureTs(5), thread_ts: rootTs }));

    expect(dispatched).toHaveLength(0);
    expect(hasClaimedSession).toHaveBeenCalledWith(`slack:C1:${rootTs}`);
    expect(client.conversations.replies).not.toHaveBeenCalled();
    expect(client.conversations.info).not.toHaveBeenCalled();
    expect(claimedSessions).toEqual(new Set());
  });

  it("accepts a claimed channel thread without another mention", async () => {
    const rootTs = futureTs(6);
    const { connector, client, dispatched } = makeConnector(
      { channelPolicy: "mention" },
      { hasClaimedSession: (key) => key === `slack:C1:${rootTs}` },
    );
    const event = messageEvent({ ts: futureTs(7), thread_ts: rootTs });

    await deliverMessage(connector, event);

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      sessionKey: `slack:C1:${rootTs}`,
      replyContext: { channel: "C1", thread: rootTs, messageTs: event.ts },
      text: '[Thread context — parent message: "parent message"]\n\nfollow-up',
    });
    expect(client.conversations.replies).toHaveBeenCalledTimes(1);
    expect(client.conversations.info).toHaveBeenCalledTimes(1);
  });

  it("keeps a mention claim durable across connector instances", async () => {
    const durableClaims = new Set<string>();
    const hasClaimedSession = (key: string) => durableClaims.has(key);
    const rootTs = futureTs(8);
    const mention = messageEvent({ ts: futureTs(9), thread_ts: rootTs, text: "<@B1> start here" });
    const first = makeConnector({ channelPolicy: "mention" }, { hasClaimedSession });

    await deliverMention(first.connector, mention);
    expect(first.dispatched).toHaveLength(1);
    durableClaims.add(first.dispatched[0].sessionKey);

    const second = makeConnector({ channelPolicy: "mention" }, { hasClaimedSession });
    await deliverMessage(second.connector, messageEvent({ ts: futureTs(10), thread_ts: rootTs }));

    expect(second.dispatched).toHaveLength(1);
    expect(second.dispatched[0].sessionKey).toBe(`slack:C1:${rootTs}`);
  });

  it("does not let an unauthorized mention claim a thread", async () => {
    const durableClaims = new Set<string>();
    const { connector, dispatched } = makeConnector(
      { channelPolicy: "mention", allowFrom: ["U_ALLOWED"] },
      { hasClaimedSession: (key) => durableClaims.has(key) },
    );
    const rootTs = futureTs(11);

    await deliverMention(connector, messageEvent({ ts: futureTs(12), thread_ts: rootTs, user: "U_DENIED", text: "<@B1> no" }));
    await deliverMessage(connector, messageEvent({ ts: futureTs(13), thread_ts: rootTs, user: "U_ALLOWED" }));

    expect(dispatched).toHaveLength(0);
    expect(durableClaims).toEqual(new Set());
  });

  it("deduplicates a retried app_mention delivery", async () => {
    const { connector, dispatched } = makeConnector({ channelPolicy: "mention" });
    const event = messageEvent({ ts: futureTs(14), text: "<@B1> once" });

    await deliverMention(connector, event);
    await deliverMention(connector, event);

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ sessionKey: `slack:C1:${event.ts}`, text: "once" });
  });

  it("fails closed when claim lookup throws while DMs remain unaffected", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const hasClaimedSession = vi.fn(() => {
      throw new Error("database unavailable");
    });
    const { connector, dispatched } = makeConnector({ channelPolicy: "mention" }, { hasClaimedSession });
    const rootTs = futureTs(15);

    await deliverMessage(connector, messageEvent({ ts: futureTs(16), thread_ts: rootTs }));
    await deliverMessage(connector, messageEvent({ channel: "D1", channel_type: "im", user: "U_DM", ts: futureTs(17) }));

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].sessionKey).toBe("slack:dm:U_DM");
    expect(hasClaimedSession).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("keeps the legacy open-threads behavior when channelPolicy is absent", async () => {
    const hasClaimedSession = vi.fn(() => false);
    const { connector, dispatched } = makeConnector({}, { hasClaimedSession });
    const rootTs = futureTs(18);

    await deliverMessage(connector, messageEvent({ ts: futureTs(19), thread_ts: rootTs }));

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].sessionKey).toBe(`slack:C1:${rootTs}`);
    expect(hasClaimedSession).not.toHaveBeenCalled();
  });

  it("treats an unrecognized channel policy as strict and warns once", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const { connector, dispatched } = makeConnector({ channelPolicy: "invalid" as any });
    const rootTs = futureTs(20);

    await deliverMessage(connector, messageEvent({ ts: futureTs(21), thread_ts: rootTs }));
    await deliverMessage(connector, messageEvent({ ts: futureTs(22), thread_ts: rootTs }));

    expect(dispatched).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("preserves operator provenance on message and mention dispatches", async () => {
    const message = makeConnector({ allowFrom: ["U1"] });
    const messageRootTs = futureTs(23);
    await deliverMessage(message.connector, messageEvent({ ts: futureTs(24), thread_ts: messageRootTs, text: "thread text" }));

    const mention = makeConnector({ allowFrom: ["U1"] });
    const mentionEvent = messageEvent({ ts: futureTs(25), text: "<@B1> mention text" });
    await deliverMention(mention.connector, mentionEvent);

    expect(message.dispatched).toHaveLength(1);
    expect(message.dispatched[0]).toMatchObject({
      allowlistEnforced: true,
      rawOperatorText: "thread text",
      transportMeta: { channelType: "channel", team: "T1", channelName: "general" },
    });
    expect(mention.dispatched).toHaveLength(1);
    expect(mention.dispatched[0]).toMatchObject({
      allowlistEnforced: true,
      rawOperatorText: "<@B1> mention text",
      transportMeta: { channelType: "channel", team: "T1", channelName: "general" },
    });
  });
});
