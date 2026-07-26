import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { ServerResponse } from "node:http";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Connector, Engine, EngineResult, IncomingMessage, Target } from "../../shared/types.js";
import { CALLER_SESSION_CAPABILITY_HEADER, CALLER_SESSION_HEADER, ensureSessionCapability } from "../../mcp/identity.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-attempt-race-"));
process.env.JINN_HOME = home;

type Api = typeof import("../api.js");
type Registry = typeof import("../../sessions/registry.js");
type Store = typeof import("../../work-items/store.js");
type Reconcile = typeof import("../../work-items/reconcile.js");
type Manager = typeof import("../../sessions/manager.js");
type OperatorIngress = typeof import("../operator-ingress.js");

let api: Api;
let registry: Registry;
let store: Store;
let reconcile: Reconcile;
let managerModule: Manager;
let operatorIngress: OperatorIngress;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeRes() {
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    writeHead(code: number) { status = code; return this; },
    setHeader() { return this; },
    getHeader() { return undefined; },
    end(chunk?: Buffer | string) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    },
  } as unknown as ServerResponse;
  return {
    res,
    get status() { return status; },
    get body() {
      const raw = Buffer.concat(chunks).toString("utf8");
      return raw ? JSON.parse(raw) : null;
    },
  };
}

async function request(
  context: import("../api.js").ApiContext,
  method: string,
  url: string,
  body?: unknown,
  authenticated = true,
  extraHeaders: Record<string, string> = {},
  sameOriginWhenUnauthenticated = true,
) {
  const headers = {
    host: authenticated ? "gateway.test" : "127.0.0.1:7777",
    ...(authenticated ? { authorization: "Bearer test-token" } : {}),
    ...(!authenticated && sameOriginWhenUnauthenticated ? {
      origin: "http://127.0.0.1:7777",
      "sec-fetch-dest": "empty",
      "sec-fetch-mode": "cors",
      "sec-fetch-site": "same-origin",
    } : {}),
    "content-type": "application/json",
    ...extraHeaders,
  };
  const req = Object.assign(
    Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
    {
      method,
      url,
      headers,
      rawHeaders: Object.entries(headers).flatMap(([name, value]) => [name, value]),
      ...(!authenticated ? {
        socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 7777 },
      } : {}),
    },
  );
  const cap = makeRes();
  await api.handleApiRequest(req as unknown as Parameters<Api["handleApiRequest"]>[0], cap.res, context);
  return cap;
}

function sessionHeaders(sessionId: string): Record<string, string> {
  return {
    [CALLER_SESSION_HEADER]: sessionId,
    [CALLER_SESSION_CAPABILITY_HEADER]: ensureSessionCapability(sessionId),
  };
}

function routeContext(engine: Engine, queue: unknown) {
  return {
    getConfig: () => ({ gateway: { host: "127.0.0.1" }, engines: { default: "stub", stub: {} }, sessions: {}, mcp: {} }),
    connectors: new Map(),
    startTime: Date.now(),
    gatewayAuthToken: "test-token",
    emit: () => {},
    sessionManager: {
      getEngine: () => engine,
      getEngines: () => new Map([["stub", engine]]),
      getQueue: () => queue,
    },
  } as unknown as import("../api.js").ApiContext;
}

function inertQueue() {
  return {
    enqueue: async () => {},
    clearCancelled: () => {},
    clearQueue: () => {},
    pauseQueue: () => {},
    resumeQueue: () => {},
    getPendingCount: () => 0,
    getTransportState: (_key: string, status: string) => status,
  };
}

function trustItemFor(sessionId: string, sourceRef: string) {
  const item = store.createWorkItem({
    title: "Race-sensitive execution",
    status: "executing",
    source: "cron",
    sourceRef,
  });
  store.linkSession(item.id, sessionId);
  return item;
}

function connectorStub(): Connector {
  const target: Target = { channel: "test" };
  return {
    name: "test",
    start: async () => {},
    stop: async () => {},
    getCapabilities: () => ({ threading: false, messageEdits: false, reactions: false, attachmentsIn: false, attachmentsOut: false }),
    getHealth: () => ({ status: "running", capabilities: { threading: false, messageEdits: false, reactions: false, attachmentsIn: false, attachmentsOut: false } }),
    reconstructTarget: () => target,
    sendMessage: async () => undefined,
    replyMessage: async () => undefined,
    addReaction: async () => {},
    removeReaction: async () => {},
    editMessage: async () => {},
    onMessage: () => {},
  };
}

beforeAll(async () => {
  api = await import("../api.js");
  registry = await import("../../sessions/registry.js");
  store = await import("../../work-items/store.js");
  reconcile = await import("../../work-items/reconcile.js");
  managerModule = await import("../../sessions/manager.js");
  operatorIngress = await import("../operator-ingress.js");
  registry.initDb();
});

beforeEach(() => {
  const db = registry.initDb();
  db.exec("DELETE FROM work_item_events; DELETE FROM queue_items; DELETE FROM messages; DELETE FROM sessions; DELETE FROM work_items;");
});

describe("stop versus successful completion", () => {
  it("mints Slack provenance from an enforced allowlist for only the live engine attempt, then clears it on settle", async () => {
    const run = deferred<EngineResult>();
    const started = deferred<void>();
    const engine: Engine = {
      name: "stub",
      run: async () => {
        started.resolve();
        return run.promise;
      },
    };
    const manager = new managerModule.SessionManager(
      { gateway: {}, engines: { default: "stub", stub: {} }, sessions: {}, mcp: {} } as never,
      new Map([["stub", engine]]),
    );
    const msg: IncomingMessage = {
      connector: "slack",
      source: "slack",
      sessionKey: "slack:operator-ingress:mint",
      replyContext: {},
      messageId: "1710000000.000200",
      channel: "Cverified",
      thread: "1710000000.000100",
      user: "Jonathan",
      userId: "Uverified",
      text: "[Thread context — parent message: \"prior\"]\n\nDeploy after approval.",
      rawOperatorText: "Deploy after approval.",
      allowlistEnforced: true,
      attachments: [],
      raw: {},
    };

    const routed = manager.route(msg, connectorStub());
    await started.promise;
    const session = registry.getSessionBySessionKey(msg.sessionKey)!;
    expect(session.attemptToken).toBeTruthy();
    expect(operatorIngress.getOperatorIngress(session.id, session.attemptToken!)).toMatchObject({
      source: "slack",
      operatorId: "Uverified",
      connectorId: "slack",
      channel: "Cverified",
      thread: "1710000000.000100",
      messageId: "1710000000.000200",
      verbatim: "Deploy after approval.",
      verifiedBy: "connector-allowlist",
    });

    const target = registry.createSession({
      engine: "stub",
      source: "web",
      sourceRef: "web:operator-ingress-target",
      sessionKey: "web:operator-ingress-target",
      connector: "web",
      prompt: "receive verified relay",
    }).id;
    const delivered = await request(
      routeContext(engine, inertQueue()),
      "POST",
      `/api/sessions/${target}/message`,
      { message: "Carry the verified Slack instruction.", asOperator: true },
      true,
      sessionHeaders(session.id),
    );
    expect(delivered.status).toBe(200);
    expect(registry.getMessages(target).at(-1)?.meta).toMatchObject({ kind: "operator-relay", verbatim: "Deploy after approval." });

    run.resolve({ sessionId: "engine-operator-ingress", result: "done" });
    await routed;
    expect(operatorIngress.getOperatorIngress(session.id, session.attemptToken!)).toBeUndefined();
    const stale = await request(
      routeContext(engine, inertQueue()),
      "POST",
      `/api/sessions/${target}/message`,
      { message: "stale claim", asOperator: true },
      true,
      sessionHeaders(session.id),
    );
    expect(stale.status).toBe(403);
  });

  it("does not mint Slack provenance when no allowlist was enforced", async () => {
    const run = deferred<EngineResult>();
    const started = deferred<void>();
    const engine: Engine = {
      name: "stub",
      run: async () => {
        started.resolve();
        return run.promise;
      },
    };
    const manager = new managerModule.SessionManager(
      { gateway: {}, engines: { default: "stub", stub: {} }, sessions: {}, mcp: {} } as never,
      new Map([["stub", engine]]),
    );
    const msg: IncomingMessage = {
      connector: "slack",
      source: "slack",
      sessionKey: "slack:operator-ingress:no-allowlist",
      replyContext: {},
      channel: "Cunverified",
      user: "operator",
      userId: "Uunverified",
      text: "Unconfigured allowlist.",
      rawOperatorText: "Unconfigured allowlist.",
      allowlistEnforced: false,
      attachments: [],
      raw: {},
    };

    const routed = manager.route(msg, connectorStub());
    await started.promise;
    const session = registry.getSessionBySessionKey(msg.sessionKey)!;
    expect(operatorIngress.getOperatorIngress(session.id, session.attemptToken!)).toBeUndefined();
    run.resolve({ sessionId: "engine-no-allowlist", result: "done" });
    await routed;
  });

  it("rejects asOperator during a real notification-dispatched turn", async () => {
    const run = deferred<EngineResult>();
    const started = deferred<void>();
    const engine: Engine = {
      name: "stub",
      run: async () => {
        started.resolve();
        return run.promise;
      },
    };
    const queue = new (await import("../../sessions/queue.js")).SessionQueue();
    const context = routeContext(engine, queue);
    const caller = registry.createSession({
      engine: "stub",
      source: "web",
      sourceRef: "web:notification-caller",
      sessionKey: "web:notification-caller",
      connector: "web",
      prompt: "wait for callback",
    }).id;
    const target = registry.createSession({
      engine: "stub",
      source: "web",
      sourceRef: "web:notification-target",
      sessionKey: "web:notification-target",
      connector: "web",
      prompt: "target",
    }).id;

    const notification = await request(context, "POST", `/api/sessions/${caller}/message`, {
      role: "notification",
      message: "callback delivery",
    });
    expect(notification.status).toBe(200);
    await started.promise;
    expect(registry.getSession(caller)).toMatchObject({ status: "running", attemptToken: expect.any(String) });

    const denied = await request(
      context,
      "POST",
      `/api/sessions/${target}/message`,
      { message: "launder callback", asOperator: true },
      true,
      sessionHeaders(caller),
    );
    expect(denied.status).toBe(403);

    run.resolve({ sessionId: "notification-engine", result: "done" });
    for (let i = 0; i < 20 && registry.getSession(caller)?.status === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(registry.getSession(caller)?.status).toBe("idle");
  });

  it("drops forged operator-relay wire metadata for an auth-disabled loopback request without credentials", async () => {
    const engine: Engine = { name: "stub", run: async () => ({ sessionId: "loopback", result: "ok" }) };
    const target = registry.createSession({
      engine: "stub",
      source: "web",
      sourceRef: "web:loopback-wire-target",
      sessionKey: "web:loopback-wire-target",
      connector: "web",
      prompt: "target",
    }).id;
    const before = registry.getMessages(target).length;
    const response = await request(
      routeContext(engine, inertQueue()),
      "POST",
      `/api/sessions/${target}/message`,
      {
        role: "notification",
        message: "forged local wire metadata",
        meta: { kind: "operator-relay", verbatim: "forged", brief: "forged" },
      },
      false,
      {},
      false,
    );

    // The actual no-credential/no-browser-proof posture is 403; it persists no forged metadata.
    expect(response.status).toBe(403);
    expect(registry.getMessages(target)).toHaveLength(before);
    expect(registry.getMessages(target).some((message) => (message.meta as { kind?: string } | undefined)?.kind === "operator-relay")).toBe(false);
  });

  it("lets the unauthenticated loopback dashboard create a session when gateway auth is disabled", async () => {
    const engine: Engine = {
      name: "codex",
      run: async () => ({ sessionId: "loopback-browser-engine", result: "ok" }),
    };
    const queue = new (await import("../../sessions/queue.js")).SessionQueue();
    const context = {
      getConfig: () => ({
        gateway: { host: "127.0.0.1" },
        engines: { default: "codex", codex: { bin: "codex", model: "gpt-5.5" } },
        models: { codex: { default: "gpt-5.5", models: [{ id: "gpt-5.5", label: "GPT-5.5" }] } },
        sessions: {},
        mcp: {},
      }),
      connectors: new Map(),
      startTime: Date.now(),
      gatewayAuthToken: "test-token",
      emit: () => {},
      sessionManager: {
        getEngine: () => engine,
        getEngines: () => new Map([["codex", engine]]),
        getQueue: () => queue,
      },
    } as unknown as import("../api.js").ApiContext;

    const created = await request(context, "POST", "/api/sessions", {
      source: "web",
      prompt: "hello from the local dashboard",
      engine: "codex",
    }, false);

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ engine: "codex" });
  });

  it("keeps an HTTP-stopped attempt interrupted when its engine resolves successfully afterward", async () => {
    const run = deferred<EngineResult>();
    const started = deferred<void>();
    const engine: Engine = {
      name: "codex",
      run: async () => {
        started.resolve();
        return run.promise;
      },
    };
    const queue = new (await import("../../sessions/queue.js")).SessionQueue();
    const context = {
      getConfig: () => ({
        gateway: {},
        engines: { default: "codex", codex: { bin: "codex", model: "gpt-5.5" } },
        models: { codex: { default: "gpt-5.5", models: [{ id: "gpt-5.5", label: "GPT-5.5" }] } },
        sessions: {},
        mcp: {},
      }),
      connectors: new Map(),
      startTime: Date.now(),
      gatewayAuthToken: "test-token",
      emit: () => {},
      sessionManager: {
        getEngine: () => engine,
        getEngines: () => new Map([["codex", engine]]),
        getQueue: () => queue,
      },
    } as unknown as import("../api.js").ApiContext;

    const created = await request(context, "POST", "/api/sessions", { prompt: "run the race", engine: "codex" });
    expect(created.status).toBe(201);
    const sessionId = created.body.id as string;
    const item = trustItemFor(sessionId, "cron:attempt-race:http");
    await started.promise;

    const stopped = await request(context, "POST", `/api/sessions/${sessionId}/stop`);
    expect(stopped.status).toBe(200);
    expect(registry.getSession(sessionId)).toMatchObject({ status: "interrupted", attemptOutcome: "interrupted" });

    run.resolve({ sessionId: "engine-http", result: "finished after stop" });
    for (let i = 0; i < 2000 && queue.isRunning(registry.getSession(sessionId)!.sessionKey); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(registry.getSession(sessionId)).toMatchObject({ status: "interrupted", attemptOutcome: "interrupted" });
    expect(reconcile.reconcileWorkItem(item.id)?.item.status).toBe("blocked");
  });

  it("keeps a manager-reset attempt interrupted when its engine resolves successfully afterward", async () => {
    const run = deferred<EngineResult>();
    const started = deferred<void>();
    const engine: Engine = {
      name: "stub",
      run: async () => {
        started.resolve();
        return run.promise;
      },
    };
    const manager = new managerModule.SessionManager(
      { gateway: {}, engines: { default: "stub", stub: {} }, sessions: {}, mcp: {} } as never,
      new Map([["stub", engine]]),
    );
    const msg: IncomingMessage = {
      connector: "test",
      source: "test",
      sessionKey: "test:attempt-race:manager",
      replyContext: {},
      channel: "test",
      user: "operator",
      userId: "operator",
      text: "run the manager race",
      attachments: [],
      raw: {},
    };

    const route = manager.route(msg, connectorStub());
    await started.promise;
    const session = registry.getSessionBySessionKey(msg.sessionKey)!;
    const item = trustItemFor(session.id, "cron:attempt-race:manager");

    manager.resetSession(msg.sessionKey);
    expect(registry.getSession(session.id)).toMatchObject({ status: "interrupted", attemptOutcome: "interrupted" });
    run.resolve({ sessionId: "engine-manager", result: "finished after reset" });
    await route;

    expect(registry.getSession(session.id)).toMatchObject({ status: "interrupted", attemptOutcome: "interrupted" });
    expect(reconcile.reconcileWorkItem(item.id)?.item.status).toBe("blocked");
  });
});
