import { afterAll, beforeAll, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IncomingMessage } from "../../../shared/types.js";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-slack-policy-registry-"));
process.env.JINN_HOME = tmpHome;

type Registry = typeof import("../../../sessions/registry.js");
type Slack = typeof import("../index.js").SlackConnector;

let registry: Registry;
let SlackConnector: Slack;

function futureTs(offset = 0): string {
  return `${Math.floor(Date.now() / 1000) + 60 + offset}.000001`;
}

beforeAll(async () => {
  registry = await import("../../../sessions/registry.js");
  SlackConnector = (await import("../index.js")).SlackConnector;
});

afterAll(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

it("uses the real routable session registry fact for durable Slack thread claims", async () => {
  const rootTs = futureTs();
  const sessionKey = `slack:C1:${rootTs}`;
  const connector = new SlackConnector(
    { appToken: "xapp-test", botToken: "xoxb-test", channelPolicy: "mention" },
    { hasClaimedSession: (key) => registry.getRoutableSessionBySessionKey(key) !== undefined },
  );
  const client = {
    token: "xoxb-test",
    conversations: {
      replies: vi.fn().mockResolvedValue({ messages: [{ text: "parent message" }] }),
      info: vi.fn().mockResolvedValue({ channel: { name: "general" } }),
    },
  };
  (connector as any).app.client = client;
  const dispatched: IncomingMessage[] = [];
  connector.onMessage((message) => dispatched.push(message));
  const event = (offset: number) => ({
    channel: "C1",
    channel_type: "channel",
    user: "U1",
    ts: futureTs(offset),
    thread_ts: rootTs,
    text: "follow-up",
  });

  const session = registry.createSession({
    engine: "codex",
    source: "slack",
    sourceRef: sessionKey,
    connector: "slack",
    sessionKey,
  });
  await (connector as any).handleMessageEvent(event(1));
  expect(dispatched).toHaveLength(1);

  registry.archiveSession(session.id);
  await (connector as any).handleMessageEvent(event(2));
  expect(dispatched).toHaveLength(1);

  registry.unarchiveSession(session.id);
  await (connector as any).handleMessageEvent(event(3));
  expect(dispatched).toHaveLength(2);
});
