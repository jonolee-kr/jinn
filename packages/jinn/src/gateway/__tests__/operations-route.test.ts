import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { ServerResponse } from "node:http";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * ENG-1 — `GET /api/operations/graph` at the route seam.
 *
 * Two things a unit test on the pure builder cannot prove:
 *   1. AUTH — the route sits behind the generic `/api/` gate and adds no bypass,
 *      so an unauthenticated caller is rejected exactly like `/api/sessions`.
 *   2. PAYLOAD SHAPE — the response carries dashboard metadata only. No
 *      transcript bodies, no engine session ids, no transport metadata.
 */

// Fresh JINN_HOME before importing api/registry (path constants resolve at import).
process.env.JINN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-operations-route-home-"));

type Api = typeof import("../api.js");
type Registry = typeof import("../../sessions/registry.js");
type Store = typeof import("../../work-items/store.js");
type Auth = typeof import("../auth.js");
let api: Api;
let registry: Registry;
let store: Store;
let auth: Auth;

const apiCtx = {
  getConfig: () => ({ gateway: {}, engines: { default: "codex" }, sessions: {}, portal: { portalName: "Jinn" } }),
  connectors: new Map(),
  startTime: Date.now(),
  emit: () => {},
  sessionManager: {
    getEngines: () => new Map(),
    getEngine: () => undefined,
    getQueue: () => ({ getPendingCount: () => 0, getTransportState: (_key: string, status: string) => status }),
  },
} as unknown as import("../api.js").ApiContext;

function makeRes() {
  const chunks: Buffer[] = [];
  let status = 200;
  const res = {
    writeHead(code: number) { status = code; return this; },
    setHeader() { return this; },
    write(body?: Buffer | string) { if (body) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body)); return true; },
    end(body?: Buffer | string) { if (body) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(body)); },
    on() { return this; },
    once() { return this; },
    emit() { return false; },
  } as unknown as ServerResponse;
  return {
    res,
    get status() { return status; },
    get body() {
      const text = Buffer.concat(chunks).toString("utf-8");
      return text ? JSON.parse(text) : null;
    },
  };
}

async function request(url: string) {
  const req = Object.assign(Readable.from([]), {
    method: "GET",
    url,
    headers: { host: "gateway.test" },
  }) as unknown as Parameters<Api["handleApiRequest"]>[0];
  const capture = makeRes();
  await api.handleApiRequest(req, capture.res, apiCtx);
  return { status: capture.status, body: capture.body };
}

beforeAll(async () => {
  api = await import("../api.js");
  registry = await import("../../sessions/registry.js");
  store = await import("../../work-items/store.js");
  auth = await import("../auth.js");

  const executing = store.createWorkItem({
    title: "Operations dashboard",
    status: "executing",
    department: "engineering",
    assignee: "forge",
    source: "human",
  });
  store.createWorkItem({ title: "Someday", status: "backlog", source: "human" });
  store.createWorkItem({ title: "Shipped", status: "done", source: "human" });

  const lead = registry.createSession({
    engine: "claude",
    source: "web",
    sourceRef: "web:lead",
    employee: "forge",
    model: "claude-opus-5",
    title: "Implement the dashboard",
    prompt: "Implement the Operations dashboard end to end",
  });
  store.linkSession(executing.id, lead.id);
  // Populate the row with exactly the things the dashboard must NOT emit, so
  // the allowlist assertion below is exercised against real data rather than a
  // sparse fixture that would pass vacuously.
  registry.insertMessage(lead.id, "user", "SECRET-TRANSCRIPT-BODY do not leak");
  registry.insertMessage(lead.id, "assistant", "SECRET-ASSISTANT-REPLY do not leak");
  registry.updateSession(lead.id, {
    status: "running",
    engineSessionId: "SECRET-ENGINE-SESSION-ID",
    transportMeta: { slackToken: "SECRET-TRANSPORT-TOKEN" },
    lastError: "SECRET-LAST-ERROR",
  });

  const child = registry.createSession({
    engine: "codex",
    source: "web",
    sourceRef: "web:child",
    employee: "sentinel",
    parentSessionId: lead.id,
    title: "Review the diff",
    prompt: "Review the Operations diff",
  });
  registry.updateSession(child.id, { status: "waiting" });

  const unclaimed = registry.createSession({
    engine: "claude",
    source: "web",
    sourceRef: "web:solo",
    employee: "scribe",
    title: "Write the note",
    prompt: "Write the release note",
  });
  registry.updateSession(unclaimed.id, { status: "running" });
});

/**
 * The gateway gates HTTP in server.ts:1111-1114 as:
 *
 *   authRequiredNow() && authRequiredForRequest(method, pathname)
 *     && !authenticateGatewayRequest(req, token, home).ok   -> 401
 *
 * `gate()` below composes the two REAL auth functions the same way, so this
 * covers the middleware decision for `/api/operations/graph`. What it does NOT
 * cover: that server.ts still wires those functions in (no gateway is booted
 * here) — that wiring is shared by every /api route, not specific to ENG-1.
 */
describe("gateway auth middleware decision", () => {
  const TOKEN = "operations-test-token";
  const gate = (method: string, pathname: string, headers: Record<string, string> = {}) => {
    if (!auth.authRequiredForRequest(method, pathname)) return "allowed-unauthenticated";
    const req = { headers, socket: { remoteAddress: "127.0.0.1" } } as never;
    return auth.authenticateGatewayRequest(req, TOKEN, process.env.JINN_HOME).ok ? "allowed" : 401;
  };

  it("rejects an unauthenticated request with 401", () => {
    expect(gate("GET", "/api/operations/graph")).toBe(401);
  });

  it("rejects a wrong bearer token with 401", () => {
    expect(gate("GET", "/api/operations/graph", { authorization: "Bearer wrong" })).toBe(401);
  });

  it("admits the operator's valid bearer token", () => {
    expect(gate("GET", "/api/operations/graph", { authorization: `Bearer ${TOKEN}` })).toBe("allowed");
  });

  it("gates identically to the neighbouring /api/sessions route, for every method", () => {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      expect(gate(method, "/api/operations/graph")).toBe(gate(method, "/api/sessions"));
      expect(gate(method, "/api/operations/graph")).toBe(401);
    }
  });
});

describe("GET /api/operations/graph", () => {
  it("returns the active Todo root with its recursive session tree", async () => {
    const { status, body } = await request("/api/operations/graph");

    expect(status).toBe(200);
    const todoRoot = body.roots.find((root: { kind: string }) => root.kind === "todo");
    expect(todoRoot.status).toBe("executing");
    expect(todoRoot.assignee).toBe("forge");
    expect(todoRoot.sessionCount).toBe(2);

    const claimed = body.sessions.filter((node: { rootId: string }) => node.rootId === todoRoot.id);
    expect(claimed.map((node: { employee: string }) => node.employee)).toEqual(["forge", "sentinel"]);
    expect(claimed[1].parentId).toBe(claimed[0].id);
  });

  it("excludes backlog and done Todos", async () => {
    const { body } = await request("/api/operations/graph");

    expect(body.roots.map((root: { title: string }) => root.title)).toEqual([
      "Operations dashboard",
      "Unassigned live",
    ]);
  });

  it("groups the unclaimed live agent under the synthetic root", async () => {
    const { body } = await request("/api/operations/graph");

    const unassigned = body.roots.find((root: { kind: string }) => root.kind === "unassigned");
    expect(unassigned.id).toBe("operations:unassigned-live");
    const adopted = body.sessions.filter((node: { rootId: string }) => node.rootId === unassigned.id);
    expect(adopted).toHaveLength(1);
    expect(adopted[0].employee).toBe("scribe");
    expect(adopted[0].status).toBe("running");
  });

  // A SHAPE LOCK, not a claim about vibes. The key set below is the entire
  // minimized session-node contract, enumerated. Adding any field to the payload
  // fails this test, which is the point: bulk aggregation of many sessions is a
  // wider exposure surface than one-session reads, so every field must be a
  // deliberate decision — needed for identity, state, attribution, or the attach
  // action. `promptExcerpt` was removed under exactly that test; `title` stays as
  // bounded node identity.
  //
  // The fixture row really does hold a transcript, an engine session id,
  // transport metadata and a last-error string, so the exclusion is a property
  // of the projection rather than of an empty fixture.
  it("locks the session node to the exact minimized key set", async () => {
    const { body } = await request("/api/operations/graph");

    expect(Object.keys(body).sort()).toEqual(["nodeCap", "omitted", "roots", "sessions", "truncated"]);
    expect(body.truncated).toBe(false);
    expect(body.omitted).toBe(0);
    expect(body.nodeCap).toBe(500);

    const ALLOWED_SESSION_KEYS = [
      "employee",
      "engine",
      "id",
      "lastActivity",
      "model",
      "parentId",
      "parentSessionId",
      "rootId",
      "status",
      "title",
      "totalCost",
      "totalTurns",
      "workItemId",
    ];
    expect(body.sessions.length).toBeGreaterThan(0);
    for (const node of body.sessions) {
      expect(Object.keys(node).sort()).toEqual(ALLOWED_SESSION_KEYS);
    }

    // Non-vacuity: the stored row really does hold each secret, so the payload
    // omitting them is a property of the projection, not of an empty fixture.
    const stored = registry.getSession(body.sessions[0].id)!;
    expect(stored.engineSessionId).toBe("SECRET-ENGINE-SESSION-ID");
    expect(stored.transportMeta).toEqual({ slackToken: "SECRET-TRANSPORT-TOKEN" });
    expect(stored.lastError).toBe("SECRET-LAST-ERROR");
    expect(registry.getMessages(stored.id).map((m) => m.content).join()).toContain("SECRET-TRANSCRIPT-BODY");
    expect(JSON.stringify(body)).not.toContain("SECRET-");
  });

  it("emits an exact allowlist of root keys", async () => {
    const { body } = await request("/api/operations/graph");

    for (const root of body.roots) {
      // Deliberately widened for the Todo lifecycle actions on root nodes:
      //   approvalState   — gates the approval verbs; without it the panel
      //                     cannot know whether to offer a decision at all.
      //   approvalRequest — WHAT is being approved. Offering approve/reject
      //                     without the question would be approving blind.
      // Nothing else was added; `legalTargets` needs only `status`, and both
      // mutations need only the id, so no version or child counts ship here.
      expect(Object.keys(root).sort()).toEqual([
        "approvalRequest",
        "approvalState",
        "assignee",
        "department",
        "id",
        "kind",
        "priority",
        "sessionCount",
        "status",
        "title",
        "updatedAt",
      ]);
    }
  });
});
