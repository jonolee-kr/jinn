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
