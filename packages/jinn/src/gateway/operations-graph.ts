/**
 * ENG-1 — the Operations dashboard aggregate behind `GET /api/operations/graph`.
 *
 * One read, one payload: every active Todo root, the session tree actually
 * executing it (direct work-item links plus their recursive `parentSessionId`
 * descendants), and every live agent no active Todo claims — grouped under one
 * synthetic "Unassigned live" root so a running session can never be invisible.
 *
 * `buildOperationsGraph` is pure over its inputs so the filtering, recursion,
 * orphan and cycle rules are unit-testable without a database. `loadOperations-
 * Graph` is the thin impure collector the route calls.
 *
 * The node payload is an explicit allowlist projection of `Session` — never a
 * spread — so transcripts, transport metadata and engine session ids cannot
 * leak into a read-only dashboard.
 *
 * DATA MINIMIZATION: this route aggregates MANY sessions into one bulk payload,
 * which is a materially wider exposure surface than fetching a single session
 * from `/api/sessions`. A field ships here only if the node contract needs it —
 * identity, state, attribution, or the attach action. `promptExcerpt` failed
 * that test and was removed: it is redundant content, and the operator reaches
 * the real thing through "Open in Chat". `title` stays as bounded identity.
 */

import type { Session } from "../shared/types.js";
import { listSessions, listSessionsByWorkItem } from "../sessions/registry.js";
import { listWorkItems, type ApprovalState, type WorkItem, type WorkItemStatus } from "../work-items/store.js";

/** Todo statuses that represent open, operator-visible work. `backlog` has not
 *  started; `done`/`cancelled` are closed. */
export const ACTIVE_TODO_STATUSES: ReadonlySet<WorkItemStatus> = new Set<WorkItemStatus>([
  "assigned",
  "executing",
  "in_review",
  "blocked",
  "escalated",
]);

/** Session statuses that mean an agent is working right now. */
export const LIVE_SESSION_STATUSES: ReadonlySet<Session["status"]> = new Set<Session["status"]>([
  "running",
  "waiting",
]);

/** Synthetic root adopting live sessions that no active Todo claims. */
export const UNASSIGNED_ROOT_ID = "operations:unassigned-live";

/** Ceiling on emitted nodes. A pathological ledger is truncated and *reported*,
 *  never silently trimmed. Roots are allocated before their own subtrees, so a
 *  dropped root drops its whole subtree rather than orphaning it. */
export const OPERATIONS_NODE_CAP = 500;

export interface OperationsRootNode {
  id: string;
  kind: "todo" | "unassigned";
  title: string;
  /** Todo status; null for the synthetic root. */
  status: WorkItemStatus | null;
  assignee: string | null;
  department: string | null;
  priority: number | null;
  updatedAt: string | null;
  /** Gates the panel's approval verbs — they appear only when `pending`. */
  approvalState: ApprovalState | null;
  /** WHAT is being approved. Emitted so the operator never approves blind;
   *  without it the panel would offer a decision with no question attached. */
  approvalRequest: string | null;
  /** Session nodes emitted under this root. */
  sessionCount: number;
}

export interface OperationsSessionNode {
  id: string;
  /** The root this session was claimed by. */
  rootId: string;
  /** Graph parent: another emitted session, or `rootId` when the real parent is
   *  outside the emitted set (orphan reattachment). */
  parentId: string;
  /** The raw link, kept so the UI can show the true lineage. */
  parentSessionId: string | null;
  workItemId: string | null;
  /** Bounded node identity. Deliberately the ONLY prompt-derived field here —
   *  without it the graph degrades to a wall of UUIDs. */
  title: string | null;
  employee: string | null;
  engine: string;
  model: string | null;
  status: Session["status"];
  lastActivity: string;
  totalCost: number;
  totalTurns: number;
}

export interface OperationsGraph {
  roots: OperationsRootNode[];
  sessions: OperationsSessionNode[];
  nodeCap: number;
  truncated: boolean;
  /** Nodes discovered but not emitted because the cap was reached. */
  omitted: number;
}

export interface OperationsGraphSources {
  /** Candidate Todos — the builder applies the active-status filter itself. */
  workItems: readonly WorkItem[];
  /** The descendant universe and the live-agent scan set. */
  sessions: readonly Session[];
  /** Sessions linked directly to a Todo, keyed by Todo id. */
  linkedByTodo: ReadonlyMap<string, readonly Session[]>;
  nodeCap?: number;
}

/** Allowlist projection — the only place a `Session` becomes wire data. */
function toSessionNode(session: Session, rootId: string, parentId: string): OperationsSessionNode {
  return {
    id: session.id,
    rootId,
    parentId,
    parentSessionId: session.parentSessionId ?? null,
    workItemId: session.workItemId ?? null,
    title: session.title ?? null,
    employee: session.employee ?? null,
    engine: session.engine,
    model: session.model ?? null,
    status: session.status,
    lastActivity: session.lastActivity,
    totalCost: session.totalCost,
    totalTurns: session.totalTurns,
  };
}

function todoRoot(item: WorkItem, sessionCount: number): OperationsRootNode {
  return {
    id: item.id,
    kind: "todo",
    title: item.title,
    status: item.status,
    assignee: item.assignee,
    department: item.department,
    priority: item.priority,
    updatedAt: item.updatedAt,
    approvalState: item.approvalState,
    approvalRequest: item.approvalRequest,
    sessionCount,
  };
}

function unassignedRoot(sessionCount: number): OperationsRootNode {
  return {
    id: UNASSIGNED_ROOT_ID,
    kind: "unassigned",
    title: "Unassigned live",
    status: null,
    assignee: null,
    department: null,
    priority: null,
    updatedAt: null,
    // The synthetic root has no Todo behind it, so it carries no lifecycle
    // state and stays non-interactive.
    approvalState: null,
    approvalRequest: null,
    sessionCount,
  };
}

/** Breadth-first descendant walk from `seeds`. `visited` is shared across every
 *  root, so a session belongs to exactly one subtree and a `parentSessionId`
 *  cycle terminates instead of looping forever. `ownedElsewhere` stops the walk
 *  from swallowing a session that carries its own direct Todo link — that one is
 *  claimed by its own root, whatever order the roots are processed in. */
function collectSubtree(
  seeds: readonly Session[],
  childrenByParent: ReadonlyMap<string, Session[]>,
  visited: Set<string>,
  ownedElsewhere: (sessionId: string) => boolean,
): Session[] {
  const queue: Session[] = [];
  for (const seed of seeds) {
    // Seeds are checked too: a session listed under a Todo that pass 1 assigned
    // to a different root belongs to that root, not to whoever iterates first.
    if (visited.has(seed.id) || ownedElsewhere(seed.id)) continue;
    visited.add(seed.id);
    queue.push(seed);
  }
  for (let i = 0; i < queue.length; i++) {
    for (const child of childrenByParent.get(queue[i]!.id) ?? []) {
      if (visited.has(child.id) || ownedElsewhere(child.id)) continue;
      visited.add(child.id);
      queue.push(child);
    }
  }
  return queue;
}

/**
 * Pass 1 of attribution: the session -> Todo map implied by DIRECT work-item
 * links, resolved for every active Todo before any descent happens.
 *
 * `sessions.work_item_id` holds at most one Todo, so a session normally appears
 * in exactly one Todo's link list. If a hand-built map lists it twice, the tie
 * breaks on the session's own `workItemId` rather than on ledger order — so
 * attribution never depends on how the Todo ledger happens to sort.
 */
function resolveDirectOwners(
  activeItems: readonly WorkItem[],
  linkedByTodo: ReadonlyMap<string, readonly Session[]>,
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const item of activeItems) {
    for (const session of linkedByTodo.get(item.id) ?? []) {
      const existing = owners.get(session.id);
      if (existing === undefined || session.workItemId === item.id) {
        owners.set(session.id, item.id);
      }
    }
  }
  return owners;
}

function indexChildren(universe: ReadonlyMap<string, Session>): Map<string, Session[]> {
  const childrenByParent = new Map<string, Session[]>();
  for (const session of universe.values()) {
    const parent = session.parentSessionId;
    if (!parent) continue;
    const siblings = childrenByParent.get(parent);
    if (siblings) siblings.push(session);
    else childrenByParent.set(parent, [session]);
  }
  return childrenByParent;
}

/**
 * Assemble the dashboard graph.
 *
 * ATTRIBUTION CONTRACT: a session's `rootId` is a function of the data alone,
 * never of ledger order. A direct `workItemId` link always beats inherited
 * descent, and a session with no direct link belongs to its nearest
 * directly-linked ancestor — of which it has exactly one, since a session has
 * exactly one `parentSessionId`. Reordering `workItems` cannot move a session
 * between roots; it only changes the order roots are rendered in.
 */
export function buildOperationsGraph(sources: OperationsGraphSources): OperationsGraph {
  const nodeCap = Math.max(0, sources.nodeCap ?? OPERATIONS_NODE_CAP);

  const universe = new Map<string, Session>();
  for (const session of sources.sessions) universe.set(session.id, session);
  for (const linked of sources.linkedByTodo.values()) {
    for (const session of linked) if (!universe.has(session.id)) universe.set(session.id, session);
  }
  const childrenByParent = indexChildren(universe);

  const roots: OperationsRootNode[] = [];
  const sessions: OperationsSessionNode[] = [];
  const visited = new Set<string>();
  let budget = nodeCap;
  let omitted = 0;

  const emitGroup = (root: (count: number) => OperationsRootNode, claimed: readonly Session[]): void => {
    if (budget < 1) {
      omitted += 1 + claimed.length;
      return;
    }
    budget -= 1;
    const kept: Session[] = [];
    for (const session of claimed) {
      if (budget < 1) {
        omitted += 1;
        continue;
      }
      budget -= 1;
      kept.push(session);
    }
    const rootNode = root(kept.length);
    roots.push(rootNode);
    // Edges resolve against THIS group only (never into another root's subtree)
    // and only ever point BACKWARDS in discovery order. That single comparison
    // makes the emitted edge set a forest by construction: a `parentSessionId`
    // cycle or a self-parent can't produce a cyclic edge, it just reattaches the
    // node to its root — same as an orphan whose parent isn't in the set.
    const orderById = new Map(kept.map((session, index) => [session.id, index]));
    for (let index = 0; index < kept.length; index++) {
      const session = kept[index]!;
      const parent = session.parentSessionId;
      const parentOrder = parent ? orderById.get(parent) : undefined;
      const parentId = parent !== null && parentOrder !== undefined && parentOrder < index
        ? parent
        : rootNode.id;
      sessions.push(toSessionNode(session, rootNode.id, parentId));
    }
  };

  // Two passes, so a Todo can never absorb a session that belongs to another.
  // Pass 1 resolves every DIRECT link up front; pass 2 descends, and descent
  // stops at any session pass 1 already assigned to a different root.
  const activeItems = sources.workItems.filter((item) => ACTIVE_TODO_STATUSES.has(item.status));
  const directOwners = resolveDirectOwners(activeItems, sources.linkedByTodo);
  const ownedByAnotherRoot = (rootId: string) => (sessionId: string): boolean => {
    const owner = directOwners.get(sessionId);
    return owner !== undefined && owner !== rootId;
  };

  for (const item of activeItems) {
    const claimed = collectSubtree(
      sources.linkedByTodo.get(item.id) ?? [],
      childrenByParent,
      visited,
      ownedByAnotherRoot(item.id),
    );
    emitGroup((count) => todoRoot(item, count), claimed);
  }

  // Every live agent the Todo pass did not claim. Their own descendants come
  // along so a live parent/child pair keeps its shape under the synthetic root.
  const liveSeeds = sources.sessions.filter(
    (session) => LIVE_SESSION_STATUSES.has(session.status) && !visited.has(session.id),
  );
  const liveOrphans = collectSubtree(
    liveSeeds,
    childrenByParent,
    visited,
    ownedByAnotherRoot(UNASSIGNED_ROOT_ID),
  );
  if (liveOrphans.length > 0) emitGroup(unassignedRoot, liveOrphans);

  return { roots, sessions, nodeCap, truncated: omitted > 0, omitted };
}

/** Read the live graph from the registry + Todo ledger. */
export function loadOperationsGraph(nodeCap: number = OPERATIONS_NODE_CAP): OperationsGraph {
  const workItems = listWorkItems().filter((item) => ACTIVE_TODO_STATUSES.has(item.status));
  const linkedByTodo = new Map<string, readonly Session[]>(
    workItems.map((item) => [item.id, listSessionsByWorkItem(item.id)]),
  );
  return buildOperationsGraph({ workItems, sessions: listSessions(), linkedByTodo, nodeCap });
}
