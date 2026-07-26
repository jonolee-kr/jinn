/**
 * ENG-1 — the Operations dashboard's wire contract and pure selectors.
 *
 * The gateway (`GET /api/operations/graph`) already resolved every parent link
 * into an acyclic `parentId` (a session id or a root id), so everything here is
 * plain shaping: a forest for the narrow-screen list, status vocabulary shared
 * by the canvas and the list, and lookups for the detail panel.
 */

export type OperationsRootKind = "todo" | "unassigned"

export interface OperationsRootWire {
  id: string
  kind: OperationsRootKind
  title: string
  status: string | null
  assignee: string | null
  department: string | null
  priority: number | null
  updatedAt: string | null
  approvalState: "pending" | "approved" | "rejected" | null
  approvalRequest: string | null
  sessionCount: number
}

export interface OperationsSessionWire {
  id: string
  rootId: string
  parentId: string
  parentSessionId: string | null
  workItemId: string | null
  title: string | null
  employee: string | null
  engine: string
  model: string | null
  status: string
  lastActivity: string
  totalCost: number
  totalTurns: number
}

export interface OperationsGraphWire {
  roots: OperationsRootWire[]
  sessions: OperationsSessionWire[]
  nodeCap: number
  truncated: boolean
  omitted: number
}

export interface StatusMeta {
  label: string
  color: string
  pulse?: boolean
}

/** Session status vocabulary — mirrors the run-inspector chip so a session reads
 *  the same on the workflow run page and here. */
export const SESSION_STATUS: Record<string, StatusMeta> = {
  running: { label: "Running", color: "var(--system-blue)", pulse: true },
  waiting: { label: "Waiting", color: "var(--system-orange)", pulse: true },
  idle: { label: "Idle", color: "var(--text-quaternary)" },
  error: { label: "Error", color: "var(--system-red)" },
  interrupted: { label: "Interrupted", color: "var(--system-orange)" },
}

/** Todo status vocabulary for the roots. */
export const TODO_STATUS: Record<string, StatusMeta> = {
  assigned: { label: "Assigned", color: "var(--text-tertiary)" },
  executing: { label: "Executing", color: "var(--system-blue)", pulse: true },
  in_review: { label: "In review", color: "var(--system-purple)" },
  blocked: { label: "Blocked", color: "var(--system-red)" },
  escalated: { label: "Escalated", color: "var(--system-orange)" },
}

function titleCase(status: string): string {
  const words = status.replace(/_/g, " ")
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** Never throws on an unknown status — a newer gateway must degrade, not crash. */
export function statusMeta(status: string | null, table: Record<string, StatusMeta>): StatusMeta {
  if (!status) return { label: "—", color: "var(--text-quaternary)" }
  return table[status] ?? { label: titleCase(status), color: "var(--text-quaternary)" }
}

export function sessionStatusMeta(status: string): StatusMeta {
  return statusMeta(status, SESSION_STATUS)
}

export function rootStatusMeta(root: OperationsRootWire): StatusMeta {
  if (root.kind === "unassigned") return { label: "Live", color: "var(--system-blue)", pulse: true }
  return statusMeta(root.status, TODO_STATUS)
}

/**
 * Short, scannable id fragment — the first UUID segment.
 *
 * DISPLAY TEXT ONLY. Never use this for navigation, node identity, edge
 * resolution or selection: a truncated id in an href produces a link that looks
 * right and silently goes nowhere. Every functional path takes `session.id`.
 */
export function shortSessionId(id: string): string {
  return id.split("-")[0]?.slice(0, 8) || id
}

/**
 * A session's display name: `title` → employee/engine identity → short form.
 *
 * `title` is what every other surface in the app uses. The payload carries no
 * prompt content (data minimization), so an untitled session falls back to the
 * human identity working it, disambiguated by the short id — two untitled
 * sessions from the same employee must not render as the same string. The last
 * rung keeps an anonymous session scannable instead of a 36-char UUID.
 */
export function sessionLabel(session: OperationsSessionWire): string {
  const title = session.title?.trim()
  if (title) return title
  const identity = session.employee?.trim() || session.engine?.trim()
  const short = shortSessionId(session.id)
  return identity ? `${identity} · ${short}` : `Session ${short}`
}

/**
 * Accessible name for a session node. Skips the employee when the display name
 * already leads with it, so an untitled node does not announce as
 * "forge · 82d503da — forge, Running".
 */
export function sessionAriaLabel(session: OperationsSessionWire): string {
  const label = sessionLabel(session)
  const who = session.employee ?? "Direct"
  const state = sessionStatusMeta(session.status).label
  return label.startsWith(who) ? `${label} — ${state}` : `${label} — ${who}, ${state}`
}

export interface SessionTreeNode {
  session: OperationsSessionWire
  children: SessionTreeNode[]
}

export interface RootTree {
  root: OperationsRootWire
  children: SessionTreeNode[]
}

/**
 * Group the flat payload into one tree per root. `parentId` is guaranteed
 * acyclic by the gateway; a session pointing at an unknown parent still lands
 * directly under its root rather than vanishing.
 */
export function buildRootTrees(graph: OperationsGraphWire): RootTree[] {
  const nodeById = new Map<string, SessionTreeNode>(
    graph.sessions.map((session) => [session.id, { session, children: [] }]),
  )
  const trees: RootTree[] = graph.roots.map((root) => ({ root, children: [] }))
  const treeById = new Map(trees.map((tree) => [tree.root.id, tree]))

  for (const session of graph.sessions) {
    const node = nodeById.get(session.id)!
    const parent = nodeById.get(session.parentId)
    if (parent) {
      parent.children.push(node)
      continue
    }
    const tree = treeById.get(session.parentId) ?? treeById.get(session.rootId)
    tree?.children.push(node)
  }
  return trees
}

/** Session statuses that mean an agent is working right now. */
export const LIVE_SESSION_STATUSES: ReadonlySet<string> = new Set(["running", "waiting"])

/** Total live sessions in the payload — the header counter. */
export function countLiveSessions(graph: OperationsGraphWire): number {
  return graph.sessions.filter((session) => LIVE_SESSION_STATUSES.has(session.status)).length
}

export function findSession(
  graph: OperationsGraphWire,
  id: string | null,
): OperationsSessionWire | null {
  if (!id) return null
  return graph.sessions.find((session) => session.id === id) ?? null
}

export function findRoot(graph: OperationsGraphWire, id: string | null): OperationsRootWire | null {
  if (!id) return null
  return graph.roots.find((root) => root.id === id) ?? null
}

/** Only real Todo roots are interactive. The synthetic "Unassigned live" root
 *  has no Todo behind it, so there is nothing to open or act on. */
export function isActionableRoot(root: OperationsRootWire): boolean {
  return root.kind === "todo"
}

/** Accessible name for a Todo root node. */
export function rootAriaLabel(root: OperationsRootWire): string {
  const state = rootStatusMeta(root).label
  const approval = root.approvalState === "pending" ? ", approval pending" : ""
  return `${root.title} — ${state}${approval}`
}
