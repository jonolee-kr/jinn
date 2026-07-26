import { describe, expect, it } from "vitest"
import { ROOT_SIZE, SESSION_SIZE, buildOperationsLayout } from "../layout"
import type { OperationsGraphWire, OperationsRootWire, OperationsSessionWire } from "../model"

function root(id: string, overrides: Partial<OperationsRootWire> = {}): OperationsRootWire {
  return {
    id,
    kind: "todo",
    title: `Todo ${id}`,
    status: "executing",
    assignee: "forge",
    department: "engineering",
    priority: 2,
    updatedAt: "2026-07-26T08:30:00.000Z",
    approvalState: null,
    approvalRequest: null,
    sessionCount: 0,
    ...overrides,
  }
}

function session(
  id: string,
  overrides: Partial<OperationsSessionWire> = {},
): OperationsSessionWire {
  return {
    id,
    rootId: "TODO-1",
    parentId: "TODO-1",
    parentSessionId: null,
    workItemId: "TODO-1",
    title: `Session ${id}`,
    employee: "forge",
    engine: "claude",
    model: "claude-opus-5",
    status: "running",
    lastActivity: "2026-07-26T09:00:00.000Z",
    totalCost: 0,
    totalTurns: 3,
    ...overrides,
  }
}

function graph(
  roots: OperationsRootWire[],
  sessions: OperationsSessionWire[],
): OperationsGraphWire {
  return { roots, sessions, nodeCap: 500, truncated: false, omitted: 0 }
}

describe("buildOperationsLayout", () => {
  it("returns nothing for an empty graph", () => {
    expect(buildOperationsLayout(graph([], []), null)).toEqual({ nodes: [], edges: [] })
  })

  it("emits one node per root and session, with the matching node type", () => {
    const { nodes } = buildOperationsLayout(
      graph([root("TODO-1")], [session("s1"), session("s2", { parentId: "s1" })]),
      null,
    )

    expect(nodes.map((node) => [node.id, node.type])).toEqual([
      ["TODO-1", "operationsRoot"],
      ["s1", "operationsSession"],
      ["s2", "operationsSession"],
    ])
  })

  it("derives one edge per session from parentId", () => {
    const { edges } = buildOperationsLayout(
      graph([root("TODO-1")], [session("s1"), session("s2", { parentId: "s1" })]),
      null,
    )

    expect(edges.map((edge) => [edge.source, edge.target])).toEqual([
      ["TODO-1", "s1"],
      ["s1", "s2"],
    ])
    expect(edges.map((edge) => edge.id)).toEqual(["TODO-1->s1", "s1->s2"])
  })

  it("skips an edge to a parent that is not in the payload", () => {
    const { edges } = buildOperationsLayout(
      graph([root("TODO-1")], [session("s1", { parentId: "ghost" })]),
      null,
    )

    expect(edges).toEqual([])
  })

  it("lays roots out above their sessions and separates disjoint roots", () => {
    const { nodes } = buildOperationsLayout(
      graph(
        [root("TODO-1"), root("TODO-2")],
        [session("s1"), session("s2", { rootId: "TODO-2", parentId: "TODO-2" })],
      ),
      null,
    )

    const at = (id: string) => nodes.find((node) => node.id === id)!.position
    expect(at("s1").y).toBeGreaterThan(at("TODO-1").y)
    expect(at("s2").y).toBeGreaterThan(at("TODO-2").y)
    expect(at("TODO-1").x).not.toBe(at("TODO-2").x)
  })

  // Also rewritten: this asserted a root could never be selected, which is no
  // longer the contract. Exactly one node is selected, and it may be either kind.
  it("marks exactly the selected node, session or root", () => {
    const g = graph([root("TODO-1")], [session("s1"), session("s2", { parentId: "s1" })])

    expect(buildOperationsLayout(g, "s2").nodes.map((n) => [n.id, n.selected])).toEqual([
      ["TODO-1", false],
      ["s1", false],
      ["s2", true],
    ])
    expect(buildOperationsLayout(g, "TODO-1").nodes.map((n) => [n.id, n.selected])).toEqual([
      ["TODO-1", true],
      ["s1", false],
      ["s2", false],
    ])
  })

  // REWRITTEN CONTRACT. This previously asserted `selectable: false,
  // focusable: false` on roots — it was green because it encoded the defect:
  // the Todo cards are the visually dominant thing on the canvas, and making
  // them inert is exactly why clicking them did nothing. Roots now carry the
  // Todo lifecycle actions, so they must be reachable.
  it("makes Todo roots interactive and named, like session nodes", () => {
    const { nodes } = buildOperationsLayout(
      graph(
        [root("TODO-1", { title: "Ship Operations" })],
        [session("s1", { title: "Implement", employee: "forge", status: "running" })],
      ),
      null,
    )

    expect(nodes[0]).toMatchObject({
      selectable: true,
      focusable: true,
      draggable: false,
      ariaRole: "button",
      ariaLabel: "Ship Operations — Executing",
    })
    expect(nodes[1]).toMatchObject({
      focusable: true,
      draggable: false,
      ariaRole: "button",
      ariaLabel: "Implement — forge, Running",
    })
  })

  it("announces a pending approval in the root's accessible name", () => {
    const { nodes } = buildOperationsLayout(
      graph([root("TODO-1", { title: "Ship it", approvalState: "pending" })], []),
      null,
    )

    expect(nodes[0].ariaLabel).toBe("Ship it — Executing, approval pending")
  })

  // The synthetic bucket has no Todo behind it, so there is nothing to open.
  it("leaves the Unassigned live root inert", () => {
    const { nodes } = buildOperationsLayout(
      graph([root("operations:unassigned-live", { kind: "unassigned", status: null, title: "Unassigned live" })], []),
      null,
    )

    expect(nodes[0]).toMatchObject({ selectable: false, focusable: false })
    expect(nodes[0].ariaRole).toBeUndefined()
  })

  it("marks a selected Todo root as selected", () => {
    const { nodes } = buildOperationsLayout(graph([root("TODO-1")], []), "TODO-1")

    expect(nodes[0].selected).toBe(true)
  })

  it("sizes nodes with the exported geometry the components render at", () => {
    expect(ROOT_SIZE).toEqual({ width: 268, height: 84 })
    expect(SESSION_SIZE).toEqual({ width: 268, height: 82 })
  })
})
