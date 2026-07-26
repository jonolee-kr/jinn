import { describe, expect, it } from "vitest"
import {
  buildRootTrees,
  countLiveSessions,
  findRoot,
  findSession,
  rootStatusMeta,
  sessionAriaLabel,
  sessionLabel,
  sessionStatusMeta,
  shortSessionId,
  type OperationsGraphWire,
  type OperationsRootWire,
  type OperationsSessionWire,
} from "../model"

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
    status: "idle",
    lastActivity: "2026-07-26T09:00:00.000Z",
    totalCost: 0,
    totalTurns: 0,
    ...overrides,
  }
}

function graph(
  roots: OperationsRootWire[],
  sessions: OperationsSessionWire[],
): OperationsGraphWire {
  return { roots, sessions, nodeCap: 500, truncated: false, omitted: 0 }
}

describe("buildRootTrees", () => {
  it("nests sessions under their graph parent", () => {
    const trees = buildRootTrees(
      graph(
        [root("TODO-1")],
        [
          session("s1"),
          session("s2", { parentId: "s1", parentSessionId: "s1" }),
          session("s3", { parentId: "s2", parentSessionId: "s2" }),
        ],
      ),
    )

    expect(trees).toHaveLength(1)
    expect(trees[0].children.map((node) => node.session.id)).toEqual(["s1"])
    expect(trees[0].children[0].children.map((node) => node.session.id)).toEqual(["s2"])
    expect(trees[0].children[0].children[0].children.map((node) => node.session.id)).toEqual(["s3"])
  })

  it("keeps one tree per root, in payload order", () => {
    const trees = buildRootTrees(
      graph(
        [root("TODO-1"), root("TODO-2", { status: "blocked" })],
        [session("s1"), session("s2", { rootId: "TODO-2", parentId: "TODO-2" })],
      ),
    )

    expect(trees.map((tree) => tree.root.id)).toEqual(["TODO-1", "TODO-2"])
    expect(trees[1].children.map((node) => node.session.id)).toEqual(["s2"])
  })

  it("emits an empty tree for a root with no sessions", () => {
    const trees = buildRootTrees(graph([root("TODO-1")], []))

    expect(trees[0].children).toEqual([])
  })

  it("falls back to the session's own root when parentId is unknown", () => {
    const trees = buildRootTrees(
      graph([root("TODO-1")], [session("s1", { parentId: "ghost", parentSessionId: "ghost" })]),
    )

    expect(trees[0].children.map((node) => node.session.id)).toEqual(["s1"])
  })

  it("drops a session whose root is absent rather than throwing", () => {
    const trees = buildRootTrees(
      graph([root("TODO-1")], [session("s1", { rootId: "GONE", parentId: "GONE" })]),
    )

    expect(trees[0].children).toEqual([])
  })
})

describe("status vocabulary", () => {
  it("pulses only the live session statuses", () => {
    expect(sessionStatusMeta("running")).toEqual({
      label: "Running",
      color: "var(--system-blue)",
      pulse: true,
    })
    expect(sessionStatusMeta("waiting").pulse).toBe(true)
    expect(sessionStatusMeta("idle").pulse).toBeUndefined()
    expect(sessionStatusMeta("error").label).toBe("Error")
    expect(sessionStatusMeta("interrupted").label).toBe("Interrupted")
  })

  it("title-cases an unknown status instead of failing", () => {
    expect(sessionStatusMeta("quarantined")).toEqual({
      label: "Quarantined",
      color: "var(--text-quaternary)",
    })
  })

  it("reads in_review as a human label", () => {
    expect(rootStatusMeta(root("TODO-1", { status: "in_review" })).label).toBe("In review")
  })

  it("labels the synthetic root as live", () => {
    const meta = rootStatusMeta(root("x", { kind: "unassigned", status: null }))
    expect(meta).toEqual({ label: "Live", color: "var(--system-blue)", pulse: true })
  })
})

describe("labels and lookups", () => {
  it("uses the title as the session's display name", () => {
    expect(sessionLabel(session("s1", { title: "Implement the dashboard" }))).toBe(
      "Implement the dashboard",
    )
  })

  // The payload carries no promptExcerpt (data minimization), so an untitled
  // session must still read as something a person can scan — never a raw
  // 36-char UUID on a canvas node or in the detail header.
  const UUID = "82d503da-d1f4-4ebb-ac4b-479054af0598"

  it("falls back to the employee identity for an untitled session", () => {
    expect(sessionLabel(session(UUID, { title: null, employee: "forge" }))).toBe("forge · 82d503da")
    expect(sessionLabel(session(UUID, { title: "   ", employee: "forge" }))).toBe("forge · 82d503da")
  })

  it("falls back to the engine when there is no employee", () => {
    expect(sessionLabel(session(UUID, { title: null, employee: null, engine: "claude" }))).toBe(
      "claude · 82d503da",
    )
  })

  it("falls back to the short form when there is no identity at all", () => {
    expect(sessionLabel(session(UUID, { title: null, employee: null, engine: "" }))).toBe(
      "Session 82d503da",
    )
  })

  it("never renders a raw UUID as the display name", () => {
    for (const overrides of [
      { title: null, employee: "forge" },
      { title: null, employee: null },
      { title: null, employee: null, engine: "" },
    ]) {
      expect(sessionLabel(session(UUID, overrides))).not.toContain(UUID)
    }
  })

  it("keeps untitled labels distinguishable, even for the same employee", () => {
    const first = sessionLabel(session(UUID, { title: null, employee: "forge" }))
    const second = sessionLabel(
      session("c17c4a7f-e6e3-4b9c-971f-e3d183ad7875", { title: null, employee: "forge" }),
    )

    expect(first).not.toBe(second)
  })

  it("does not repeat the employee in a node's accessible name", () => {
    expect(sessionAriaLabel(session(UUID, { title: "Implement", employee: "forge", status: "running" })))
      .toBe("Implement — forge, Running")
    // Untitled: the label already leads with the employee, so it is not repeated.
    expect(sessionAriaLabel(session(UUID, { title: null, employee: "forge", status: "running" })))
      .toBe("forge · 82d503da — Running")
  })

  it("shortens any id shape without throwing", () => {
    expect(shortSessionId("82d503da-d1f4-4ebb")).toBe("82d503da")
    expect(shortSessionId("abcdefghijkl")).toBe("abcdefgh")
    expect(shortSessionId("short")).toBe("short")
    expect(shortSessionId("")).toBe("")
  })

  it("counts only running and waiting sessions as live", () => {
    const g = graph(
      [root("TODO-1")],
      [
        session("s1", { status: "running" }),
        session("s2", { status: "waiting" }),
        session("s3", { status: "idle" }),
        session("s4", { status: "error" }),
        session("s5", { status: "interrupted" }),
      ],
    )

    expect(countLiveSessions(g)).toBe(2)
  })

  it("resolves a session or root by id and null for anything else", () => {
    const g = graph([root("TODO-1")], [session("s1")])

    expect(findSession(g, "s1")?.id).toBe("s1")
    expect(findSession(g, "nope")).toBeNull()
    expect(findSession(g, null)).toBeNull()
    expect(findRoot(g, "TODO-1")?.title).toBe("Todo TODO-1")
    expect(findRoot(g, "s1")).toBeNull()
  })
})
