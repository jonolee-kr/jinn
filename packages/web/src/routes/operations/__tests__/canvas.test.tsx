import { render } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { OperationsGraphWire } from "../model"

/**
 * ENG-1 — canvas WIRING only. ReactFlow is stubbed here to capture the props
 * the canvas passes.
 *
 * ⚠️ WHAT THIS FILE CANNOT PROVE — do not add a test here (or anywhere in
 * jsdom) that claims the pointer path works in a browser. jsdom cannot validate
 * it: d3-zoom throws on mousedown (`nodrag.js:5` via `zoom.js:279`), so the
 * pane's pointer layer never runs and a synthetic click lands straight on the
 * node, bypassing hit-testing. ResizeObserver also reports zeros, so nodes stay
 * `visibility: hidden` and are never measured. A selection-driven click path
 * passed a full green suite here and was broken for every real user — that is
 * the false assurance this warning exists to prevent.
 *
 * Pointer acceptance is live-browser QA by a non-producer. What IS honestly
 * covered below: that `onNodeClick` is wired to the handler at all, and that an
 * empty selection can never close the panel.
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
 * Pointer activation goes through `onNodeClick`, mirroring the org map
 * (org-map.tsx:38-43) — the mechanism proven in production.
 *
 * NOT a claim that selection-driven activation is broken: live paired-browser
 * QA observed it working on the deployed build. `onNodeClick` is the proven
 * path; `onSelectionChange` is retained because keyboard activation requires
 * it, and the open-only rule stands on its own reasoning (empty fires
 * routinely, including on mount).
 *
 * These assert WIRING — that the prop is passed and reaches the handler, and
 * that an empty selection cannot close the panel. They do not, and cannot,
 * assert that a browser click lands. See the file header.
 */
describe("OperationsCanvas activation wiring", () => {
  function renderCanvas() {
    const selected: string[] = []
    stubReducedMotion(false)
    render(<OperationsCanvas graph={GRAPH} selectedId={null} onSelect={(id) => selected.push(id)} />)
    return { props: captured.at(-1)!, selected }
  }

  it("passes onNodeClick — the org map's proven pointer path", () => {
    const { props } = renderCanvas()

    expect(typeof props.onNodeClick).toBe("function")
  })

  it("opens the clicked session from onNodeClick", () => {
    const { props, selected } = renderCanvas()
    const onNodeClick = props.onNodeClick as (e: unknown, node: { id: string }) => void

    onNodeClick({}, { id: "sess-lead" })

    expect(selected).toEqual(["sess-lead"])
  })

  it("still opens from a keyboard selection change (Enter/Space path)", () => {
    const { props, selected } = renderCanvas()
    const onSelectionChange = props.onSelectionChange as (p: { nodes: { id: string }[] }) => void

    onSelectionChange({ nodes: [{ id: "sess-lead" }] })

    expect(selected).toEqual(["sess-lead"])
  })

  // The invariant, independent of root cause: empty selection fires routinely
  // — including once on mount — and closing on it made the panel appear then
  // vanish inside a single interaction.
  it("NEVER closes the panel when selection goes empty", () => {
    const { props, selected } = renderCanvas()
    const onSelectionChange = props.onSelectionChange as (p: { nodes: { id: string }[] }) => void

    onSelectionChange({ nodes: [{ id: "sess-lead" }] })
    onSelectionChange({ nodes: [] })
    onSelectionChange({ nodes: [] })

    expect(selected).toEqual(["sess-lead"])
  })
})
