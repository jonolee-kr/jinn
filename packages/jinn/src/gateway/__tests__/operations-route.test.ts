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
  registry.updateSession(lead.id, { status: "running" });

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

describe("auth posture", () => {
  it("requires gateway auth, exactly like the neighbouring session routes", () => {
    expect(auth.authRequiredForRequest("GET", "/api/operations/graph")).toBe(true);
    expect(auth.authRequiredForRequest("GET", "/api/sessions")).toBe(true);
  });

  it("adds no unauthenticated bypass for any method", () => {
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      expect(auth.authRequiredForRequest(method, "/api/operations/graph")).toBe(true);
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

  it("carries exactly the dashboard fields — no transcripts, no secrets", async () => {
    const { body } = await request("/api/operations/graph");

    expect(Object.keys(body).sort()).toEqual(["nodeCap", "omitted", "roots", "sessions", "truncated"]);
    expect(body.truncated).toBe(false);
    expect(body.omitted).toBe(0);
    expect(body.nodeCap).toBe(500);
    for (const node of body.sessions) {
      expect(Object.keys(node).sort()).toEqual([
        "employee",
        "engine",
        "id",
        "lastActivity",
        "model",
        "parentId",
        "parentSessionId",
        "promptExcerpt",
        "rootId",
        "status",
        "title",
        "totalCost",
        "totalTurns",
        "workItemId",
      ]);
    }
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("messages");
    expect(serialized).not.toContain("transportMeta");
    expect(serialized).not.toContain("engineSessionId");
  });
});
