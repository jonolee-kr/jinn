import { render } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { OperationsGraphWire } from "../model"

/**
 * ENG-1 — fitView animates the VIEWPORT via JS interpolation inside xyflow.
 * The global `prefers-reduced-motion` CSS in globals.css can only stop CSS
 * animation on nodes and edges; it cannot reach that. So the canvas has to read
 * the preference itself, and this pins the prop it actually passes.
 *
 * ReactFlow is stubbed here purely to capture props — the real canvas render is
 * covered by page.test.tsx, which mounts xyflow for the keyboard-path tests.
 */

const captured: Record<string, unknown>[] = []

vi.mock("@xyflow/react", () => ({
  ReactFlow: (props: Record<string, unknown>) => {
    captured.push(props)
    return <div data-testid="react-flow-stub" />
  },
  Controls: () => null,
  ConnectionLineType: { SmoothStep: "smoothstep" },
  Handle: () => null,
  Position: { Top: "top", Bottom: "bottom" },
  useNodesState: (initial: unknown[]) => [initial, () => {}, () => {}],
  useEdgesState: (initial: unknown[]) => [initial, () => {}, () => {}],
}))

vi.mock("@xyflow/react/dist/style.css", () => ({}))

import { OperationsCanvas } from "../canvas"

const GRAPH: OperationsGraphWire = {
  roots: [{
    id: "ENG-1",
    kind: "todo",
    title: "Operations dashboard",
    status: "executing",
    assignee: "forge",
    department: "engineering",
    priority: 1,
    updatedAt: "2026-07-26T08:30:00.000Z",
    approvalState: null,
    approvalRequest: null,
    sessionCount: 1,
  }],
  sessions: [{
    id: "sess-lead",
    rootId: "ENG-1",
    parentId: "ENG-1",
    parentSessionId: null,
    workItemId: "ENG-1",
    title: "Implement the dashboard",
    employee: "forge",
    engine: "claude",
    model: "claude-opus-5",
    status: "running",
    lastActivity: "2026-07-26T09:00:00.000Z",
    totalCost: 0,
    totalTurns: 1,
  }],
  nodeCap: 500,
  truncated: false,
  omitted: 0,
}

function stubReducedMotion(reduce: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? reduce : false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  })
}

function fitViewOptions() {
  return captured.at(-1)!.fitViewOptions as { padding: number; duration: number }
}

beforeEach(() => {
  captured.length = 0
})

describe("OperationsCanvas viewport motion", () => {
  it("animates the fit-view by default", () => {
    stubReducedMotion(false)

    render(<OperationsCanvas graph={GRAPH} selectedId={null} onSelect={() => {}} />)

    expect(fitViewOptions()).toEqual({ padding: 0.2, duration: 400 })
  })

  it("collapses the fit-view animation under prefers-reduced-motion", () => {
    stubReducedMotion(true)

    render(<OperationsCanvas graph={GRAPH} selectedId={null} onSelect={() => {}} />)

    expect(fitViewOptions().duration).toBe(0)
    expect(fitViewOptions().padding).toBe(0.2)
  })

  it("still fits the view and keeps the graph read-only in both modes", () => {
    for (const reduce of [false, true]) {
      stubReducedMotion(reduce)
      render(<OperationsCanvas graph={GRAPH} selectedId={null} onSelect={() => {}} />)
      expect(captured.at(-1)!.fitView).toBe(true)
      expect(captured.at(-1)!.nodesConnectable).toBe(false)
    }
  })
})

/**
 * The never-close-on-empty invariant. It belongs with the root-node work: Todo
 * roots are selectable now, so there are more ways to land on an empty
 * selection than when only sessions were.
 *
 * This asserts WIRING — that an empty selection cannot reach `onSelect`. It
 * says nothing about browser pointer behaviour; see the file header for why no
 * jsdom test may.
 */
describe("OperationsCanvas selection is open-only", () => {
  function renderCanvas() {
    const selected: string[] = []
    stubReducedMotion(false)
    render(<OperationsCanvas graph={GRAPH} selectedId={null} onSelect={(id) => selected.push(id)} />)
    const props = captured.at(-1)!
    return {
      selected,
      onSelectionChange: props.onSelectionChange as (p: { nodes: { id: string }[] }) => void,
    }
  }

  it("opens the selected node", () => {
    const { onSelectionChange, selected } = renderCanvas()

    onSelectionChange({ nodes: [{ id: "sess-lead" }] })

    expect(selected).toEqual(["sess-lead"])
  })

  it("NEVER closes the panel when selection goes empty", () => {
    const { onSelectionChange, selected } = renderCanvas()

    onSelectionChange({ nodes: [{ id: "sess-lead" }] })
    onSelectionChange({ nodes: [] })
    onSelectionChange({ nodes: [] })

    expect(selected).toEqual(["sess-lead"])
  })

  it("ignores the empty selection xyflow fires on mount", () => {
    const { onSelectionChange, selected } = renderCanvas()

    onSelectionChange({ nodes: [] })

    expect(selected).toEqual([])
  })
})

/**
 * ENG-1 regression — activation must not depend on the selection set CHANGING.
 *
 * xyflow only reports a selection when the selected id set differs: its
 * `handleNodeClick` no-ops when the node is already selected, and
 * `getSelectionChanges` emits nothing when the set is unchanged. So in any
 * state where the store still holds a node as selected while the panel is
 * closed, selection alone can never reopen it. `onNodeClick` fires on the click
 * event itself and has no such dependency.
 *
 * ⚠️ These assert HANDLER WIRING and the state machine — that activation is
 * history-independent and that the inert root is filtered. They prove nothing
 * about browser pointer behaviour, which jsdom cannot run (see file header).
 */
describe("OperationsCanvas activation is independent of selection history", () => {
  function renderCanvas() {
    const selected: string[] = []
    stubReducedMotion(false)
    render(<OperationsCanvas graph={GRAPH} selectedId={null} onSelect={(id) => selected.push(id)} />)
    const props = captured.at(-1)!
    return {
      selected,
      onNodeClick: props.onNodeClick as (e: unknown, node: { id: string; selectable?: boolean }) => void,
      onSelectionChange: props.onSelectionChange as (p: { nodes: { id: string }[] }) => void,
    }
  }

  it("opens the clicked node", () => {
    const { onNodeClick, selected } = renderCanvas()

    onNodeClick({}, { id: "ENG-1" })

    expect(selected).toEqual(["ENG-1"])
  })

  it("opens a root after a prior session interaction — the reported sequence", () => {
    const { onNodeClick, onSelectionChange, selected } = renderCanvas()

    // Session activated, then the panel closed (Escape) — which is what clears
    // the selection set and left the old selection-only path with nothing to
    // report on the next activation.
    onNodeClick({}, { id: "sess-lead" })
    onSelectionChange({ nodes: [] })

    onNodeClick({}, { id: "ENG-1" })

    expect(selected).toEqual(["sess-lead", "ENG-1"])
  })

  it("re-opens the SAME node xyflow already holds as selected", () => {
    const { onNodeClick, onSelectionChange, selected } = renderCanvas()

    onNodeClick({}, { id: "ENG-1" })
    // xyflow reports it selected, then the panel closes without the store ever
    // clearing — the state in which a selection-only path is permanently dead.
    onSelectionChange({ nodes: [{ id: "ENG-1" }] })

    onNodeClick({}, { id: "ENG-1" })

    expect(selected).toEqual(["ENG-1", "ENG-1", "ENG-1"])
  })

  it("leaves the inert root alone so it cannot close an open panel", () => {
    const { onNodeClick, selected } = renderCanvas()

    // xyflow calls onNodeClick for every node, including ones it refuses to
    // select. Without the guard this would set a selection that opens no panel
    // — closing whichever panel was already open.
    onNodeClick({}, { id: "operations:unassigned-live", selectable: false })

    expect(selected).toEqual([])
  })
})
