import { describe, expect, it } from "vitest";
import type { Session } from "../../shared/types.js";
import type { WorkItem, WorkItemStatus } from "../../work-items/store.js";
import {
  ACTIVE_TODO_STATUSES,
  OPERATIONS_NODE_CAP,
  UNASSIGNED_ROOT_ID,
  buildOperationsGraph,
  type OperationsGraphSources,
} from "../operations-graph.js";

/**
 * ENG-1 — the pure Operations graph builder.
 *
 * Pins the rules the dashboard's correctness rests on: which Todos are roots,
 * how far the session recursion reaches, where an orphan or a live-but-unclaimed
 * agent lands, that a `parentSessionId` cycle terminates, and that truncation is
 * reported rather than silently applied.
 */

function session(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    engine: "claude",
    engineSessionId: null,
    source: "web",
    sourceRef: `web:${id}`,
    connector: null,
    sessionKey: `web:${id}`,
    replyContext: null,
    messageId: null,
    transportMeta: null,
    employee: null,
    model: "opus",
    title: `Session ${id}`,
    promptExcerpt: `prompt ${id}`,
    parentSessionId: null,
    status: "idle",
    effortLevel: null,
    totalCost: 0,
    totalTurns: 0,
    lastContextTokens: null,
    createdAt: "2026-07-26T09:00:00.000Z",
    lastActivity: "2026-07-26T09:00:00.000Z",
    lastError: null,
    ...overrides,
  };
}

function todo(id: string, status: WorkItemStatus, overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    title: `Todo ${id}`,
    body: null,
    status,
    department: "engineering",
    assignee: "forge",
    createdBy: "operator",
    parentId: null,
    rootId: id,
    depth: 0,
    dueAt: null,
    priority: 2,
    rank: null,
    version: 1,
    source: "human",
    sourceRef: null,
    acceptance: null,
    verifyPolicy: null,
    rounds: 0,
    budgetUsd: null,
    approvalState: null,
    approvalRequest: null,
    approvalRef: null,
    approvalTarget: null,
    approvalTargetKind: null,
    approvalEscalatedAt: null,
    approvalDecidedBy: null,
    approvalDecidedAt: null,
    createdAt: "2026-07-26T08:00:00.000Z",
    updatedAt: "2026-07-26T08:30:00.000Z",
    closedAt: null,
    ...overrides,
  };
}

function sources(
  workItems: WorkItem[],
  sessions: Session[],
  links: Record<string, Session[]> = {},
  nodeCap?: number,
): OperationsGraphSources {
  return {
    workItems,
    sessions,
    linkedByTodo: new Map(Object.entries(links)),
    nodeCap,
  };
}

describe("active-status filtering", () => {
  it("emits a root for exactly the five active statuses", () => {
    const statuses: WorkItemStatus[] = [
      "backlog",
      "assigned",
      "executing",
      "in_review",
      "done",
      "blocked",
      "escalated",
      "cancelled",
    ];
    const graph = buildOperationsGraph(sources(statuses.map((s) => todo(s, s)), []));

    expect(graph.roots.map((root) => root.id)).toEqual([
      "assigned",
      "executing",
      "in_review",
      "blocked",
      "escalated",
    ]);
  });

  it("exports the same active set the filter uses", () => {
    expect([...ACTIVE_TODO_STATUSES].sort()).toEqual([
      "assigned",
      "blocked",
      "escalated",
      "executing",
      "in_review",
    ]);
  });

  it("projects the Todo root fields the dashboard renders", () => {
    const item = todo("TODO-1", "executing", { title: "Ship it", assignee: "sentinel", priority: 1 });
    const graph = buildOperationsGraph(sources([item], []));

    expect(graph.roots).toEqual([{
      id: "TODO-1",
      kind: "todo",
      title: "Ship it",
      status: "executing",
      assignee: "sentinel",
      department: "engineering",
      priority: 1,
      updatedAt: "2026-07-26T08:30:00.000Z",
      sessionCount: 0,
    }]);
  });
});

describe("recursive descendants", () => {
  it("walks the whole parentSessionId chain below a linked session", () => {
    const root = session("s1", { workItemId: "TODO-1" });
    const child = session("s2", { parentSessionId: "s1" });
    const grandchild = session("s3", { parentSessionId: "s2" });
    const greatGrandchild = session("s4", { parentSessionId: "s3" });
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [root, child, grandchild, greatGrandchild], { "TODO-1": [root] }),
    );

    expect(graph.sessions.map((node) => node.id)).toEqual(["s1", "s2", "s3", "s4"]);
    expect(graph.sessions.map((node) => node.parentId)).toEqual(["TODO-1", "s1", "s2", "s3"]);
    expect(graph.roots[0]!.sessionCount).toBe(4);
  });

  it("keeps idle, waiting and interrupted descendants as operational context", () => {
    const root = session("s1", { workItemId: "TODO-1", status: "running" });
    const kids = [
      session("s2", { parentSessionId: "s1", status: "idle" }),
      session("s3", { parentSessionId: "s1", status: "waiting" }),
      session("s4", { parentSessionId: "s1", status: "interrupted" }),
      session("s5", { parentSessionId: "s1", status: "error" }),
    ];
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [root, ...kids], { "TODO-1": [root] }),
    );

    expect(graph.sessions.map((node) => node.status)).toEqual([
      "running",
      "idle",
      "waiting",
      "interrupted",
      "error",
    ]);
  });

  it("claims a session for the first active Todo that reaches it", () => {
    const shared = session("s1", { workItemId: "TODO-1" });
    const graph = buildOperationsGraph(
      sources(
        [todo("TODO-1", "executing"), todo("TODO-2", "blocked")],
        [shared],
        { "TODO-1": [shared], "TODO-2": [shared] },
      ),
    );

    expect(graph.sessions).toHaveLength(1);
    expect(graph.sessions[0]!.rootId).toBe("TODO-1");
    expect(graph.roots.map((root) => root.sessionCount)).toEqual([1, 0]);
  });

  it("projects only dashboard fields — no transcript, transport or engine-session data", () => {
    const linked = session("s1", {
      workItemId: "TODO-1",
      employee: "forge",
      engine: "codex",
      model: "gpt-5.6-terra",
      status: "running",
      totalCost: 1.25,
      totalTurns: 7,
      engineSessionId: "engine-secret",
      transportMeta: { token: "secret" },
      lastError: "boom",
    });
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [linked], { "TODO-1": [linked] }),
    );

    expect(graph.sessions[0]).toEqual({
      id: "s1",
      rootId: "TODO-1",
      parentId: "TODO-1",
      parentSessionId: null,
      workItemId: "TODO-1",
      title: "Session s1",
      promptExcerpt: "prompt s1",
      employee: "forge",
      engine: "codex",
      model: "gpt-5.6-terra",
      status: "running",
      lastActivity: "2026-07-26T09:00:00.000Z",
      totalCost: 1.25,
      totalTurns: 7,
    });
  });
});

describe("unassigned live grouping", () => {
  it("adopts running and waiting sessions no active Todo claims", () => {
    const running = session("live1", { status: "running" });
    const waiting = session("live2", { status: "waiting" });
    const idle = session("quiet", { status: "idle" });
    const graph = buildOperationsGraph(sources([], [running, waiting, idle]));

    expect(graph.roots).toEqual([{
      id: UNASSIGNED_ROOT_ID,
      kind: "unassigned",
      title: "Unassigned live",
      status: null,
      assignee: null,
      department: null,
      priority: null,
      updatedAt: null,
      sessionCount: 2,
    }]);
    expect(graph.sessions.map((node) => node.id)).toEqual(["live1", "live2"]);
    expect(graph.sessions.every((node) => node.rootId === UNASSIGNED_ROOT_ID)).toBe(true);
  });

  it("omits the synthetic root entirely when every live agent has a Todo", () => {
    const linked = session("s1", { workItemId: "TODO-1", status: "running" });
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [linked], { "TODO-1": [linked] }),
    );

    expect(graph.roots.map((root) => root.id)).toEqual(["TODO-1"]);
  });

  it("does not re-adopt a live session already claimed by a Todo subtree", () => {
    const linked = session("s1", { workItemId: "TODO-1" });
    const liveChild = session("s2", { parentSessionId: "s1", status: "running" });
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [linked, liveChild], { "TODO-1": [linked] }),
    );

    expect(graph.roots.map((root) => root.id)).toEqual(["TODO-1"]);
    expect(graph.sessions.map((node) => node.id)).toEqual(["s1", "s2"]);
  });

  it("keeps a live parent/child pair nested under the synthetic root", () => {
    const parent = session("live1", { status: "running" });
    const child = session("live2", { parentSessionId: "live1", status: "waiting" });
    const graph = buildOperationsGraph(sources([], [parent, child]));

    expect(graph.sessions.map((node) => [node.id, node.parentId])).toEqual([
      ["live1", UNASSIGNED_ROOT_ID],
      ["live2", "live1"],
    ]);
  });

  it("pulls a non-live descendant of an unclaimed live agent along", () => {
    const live = session("live1", { status: "running" });
    const idleChild = session("child1", { parentSessionId: "live1", status: "idle" });
    const graph = buildOperationsGraph(sources([], [live, idleChild]));

    expect(graph.sessions.map((node) => node.id)).toEqual(["live1", "child1"]);
    expect(graph.roots[0]!.sessionCount).toBe(2);
  });
});

describe("orphan reattachment", () => {
  it("attaches a session whose parent is outside the node set to its Todo root", () => {
    const linked = session("s2", { workItemId: "TODO-1", parentSessionId: "ghost" });
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [linked], { "TODO-1": [linked] }),
    );

    expect(graph.sessions[0]!.parentId).toBe("TODO-1");
    expect(graph.sessions[0]!.parentSessionId).toBe("ghost");
  });

  it("attaches an unclaimed live session with a missing parent to the synthetic root", () => {
    const orphan = session("live1", { status: "running", parentSessionId: "ghost" });
    const graph = buildOperationsGraph(sources([], [orphan]));

    expect(graph.sessions[0]!.parentId).toBe(UNASSIGNED_ROOT_ID);
    expect(graph.sessions[0]!.parentSessionId).toBe("ghost");
  });

  it("never draws an edge into another root's subtree", () => {
    const first = session("s1", { workItemId: "TODO-1" });
    // Linked to TODO-2 but parented under TODO-1's session — the edge must stay
    // inside TODO-2's group.
    const second = session("s2", { workItemId: "TODO-2", parentSessionId: "s1" });
    const graph = buildOperationsGraph(
      sources(
        [todo("TODO-1", "executing"), todo("TODO-2", "blocked")],
        [first, second],
        { "TODO-1": [first], "TODO-2": [second] },
      ),
    );

    // TODO-1's recursion claims s2 as a descendant before TODO-2 is reached.
    expect(graph.sessions.map((node) => [node.id, node.rootId, node.parentId])).toEqual([
      ["s1", "TODO-1", "TODO-1"],
      ["s2", "TODO-1", "s1"],
    ]);
  });
});

describe("cycle safety", () => {
  it("terminates on a two-session parent cycle", () => {
    const a = session("a", { workItemId: "TODO-1", parentSessionId: "b" });
    const b = session("b", { parentSessionId: "a" });
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [a, b], { "TODO-1": [a] }),
    );

    expect(graph.sessions.map((node) => [node.id, node.parentId])).toEqual([
      ["a", "TODO-1"],
      ["b", "a"],
    ]);
  });

  it("terminates on a self-parented session", () => {
    const loop = session("loop", { workItemId: "TODO-1", parentSessionId: "loop" });
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [loop], { "TODO-1": [loop] }),
    );

    expect(graph.sessions).toHaveLength(1);
    expect(graph.sessions[0]!.parentId).toBe("TODO-1");
  });

  it("terminates on a three-session cycle reached from the live scan", () => {
    const a = session("a", { status: "running", parentSessionId: "c" });
    const b = session("b", { parentSessionId: "a" });
    const c = session("c", { parentSessionId: "b" });
    const graph = buildOperationsGraph(sources([], [a, b, c]));

    expect(graph.sessions.map((node) => node.id)).toEqual(["a", "b", "c"]);
  });
});

describe("truncation", () => {
  it("reports omitted nodes instead of silently dropping them", () => {
    const linked = session("s1", { workItemId: "TODO-1" });
    const kids = [2, 3, 4].map((n) => session(`s${n}`, { parentSessionId: "s1" }));
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [linked, ...kids], { "TODO-1": [linked] }, 3),
    );

    expect(graph.sessions.map((node) => node.id)).toEqual(["s1", "s2"]);
    expect(graph.roots[0]!.sessionCount).toBe(2);
    expect(graph.truncated).toBe(true);
    expect(graph.omitted).toBe(2);
    expect(graph.nodeCap).toBe(3);
  });

  it("drops a whole group rather than orphaning its sessions", () => {
    const first = session("s1", { workItemId: "TODO-1" });
    const second = session("s2", { workItemId: "TODO-2" });
    const graph = buildOperationsGraph(
      sources(
        [todo("TODO-1", "executing"), todo("TODO-2", "blocked")],
        [first, second],
        { "TODO-1": [first], "TODO-2": [second] },
        2,
      ),
    );

    expect(graph.roots.map((root) => root.id)).toEqual(["TODO-1"]);
    expect(graph.sessions.map((node) => node.id)).toEqual(["s1"]);
    expect(graph.omitted).toBe(2);
  });

  it("is untruncated with a default-sized graph", () => {
    const linked = session("s1", { workItemId: "TODO-1" });
    const graph = buildOperationsGraph(
      sources([todo("TODO-1", "executing")], [linked], { "TODO-1": [linked] }),
    );

    expect(graph.truncated).toBe(false);
    expect(graph.omitted).toBe(0);
    expect(graph.nodeCap).toBe(OPERATIONS_NODE_CAP);
  });

  it("returns an empty graph for an empty company", () => {
    expect(buildOperationsGraph(sources([], []))).toEqual({
      roots: [],
      sessions: [],
      nodeCap: OPERATIONS_NODE_CAP,
      truncated: false,
      omitted: 0,
    });
  });
});
