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
    promptExcerpt: null,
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

  it("marks only the selected session and never a root", () => {
    const { nodes } = buildOperationsLayout(
      graph([root("TODO-1")], [session("s1"), session("s2", { parentId: "s1" })]),
      "s2",
    )

    expect(nodes.map((node) => [node.id, node.selected])).toEqual([
      ["TODO-1", undefined],
      ["s1", false],
      ["s2", true],
    ])
  })

  it("makes sessions focusable and named, and roots inert", () => {
    const { nodes } = buildOperationsLayout(
      graph(
        [root("TODO-1", { title: "Ship Operations" })],
        [session("s1", { title: "Implement", employee: "forge", status: "running" })],
      ),
      null,
    )

    expect(nodes[0]).toMatchObject({
      selectable: false,
      focusable: false,
      draggable: false,
      ariaLabel: "Ship Operations — Executing",
    })
    expect(nodes[1]).toMatchObject({
      focusable: true,
      draggable: false,
      ariaRole: "button",
      ariaLabel: "Implement — forge, Running",
    })
  })

  it("sizes nodes with the exported geometry the components render at", () => {
    expect(ROOT_SIZE).toEqual({ width: 268, height: 84 })
    expect(SESSION_SIZE).toEqual({ width: 268, height: 82 })
  })
})
