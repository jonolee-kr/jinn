import dagre from "@dagrejs/dagre"
import type { Edge, Node } from "@xyflow/react"
import { isActionableRoot, rootAriaLabel, sessionAriaLabel, type OperationsGraphWire } from "./model"

/**
 * ENG-1 — top-down dagre layout for the Operations canvas.
 *
 * Mirrors the org map's dagre helper (components/org/layout/dagre-fallback.ts)
 * rather than reusing `computeOrgLayout`, which is hard-typed to Employee /
 * OrgHierarchy. The graph here is a FOREST — dagre places disconnected roots
 * side by side, so no synthetic super-root is needed.
 */

export const ROOT_SIZE = { width: 268, height: 84 }
export const SESSION_SIZE = { width: 268, height: 82 }

function dagreLayout(
  nodes: { id: string; width: number; height: number }[],
  edges: [string, string][],
): Map<string, { x: number; y: number }> {
  const g = new dagre.graphlib.Graph().setDefaultEdgeLabel(() => ({}))
  g.setGraph({ rankdir: "TB", nodesep: 36, ranksep: 64, marginx: 24, marginy: 24 })
  for (const node of nodes) g.setNode(node.id, { width: node.width, height: node.height })
  for (const [source, target] of edges) g.setEdge(source, target)
  dagre.layout(g)
  const positions = new Map<string, { x: number; y: number }>()
  for (const node of nodes) {
    const laid = g.node(node.id)
    positions.set(node.id, { x: laid.x - node.width / 2, y: laid.y - node.height / 2 })
  }
  return positions
}

/** Build the xyflow node/edge sets for a payload. Pure — no React, no DOM. */
export function buildOperationsLayout(
  graph: OperationsGraphWire,
  selectedId: string | null,
): { nodes: Node[]; edges: Edge[] } {
  if (graph.roots.length === 0) return { nodes: [], edges: [] }

  const sized = [
    ...graph.roots.map((root) => ({ id: root.id, ...ROOT_SIZE })),
    ...graph.sessions.map((session) => ({ id: session.id, ...SESSION_SIZE })),
  ]
  const known = new Set(sized.map((node) => node.id))
  const edgePairs: [string, string][] = graph.sessions
    .filter((session) => known.has(session.parentId))
    .map((session) => [session.parentId, session.id])

  const positions = dagreLayout(sized, edgePairs)

  const nodes: Node[] = [
    // Todo roots are interactive: they carry the Todo lifecycle actions. The
    // synthetic "Unassigned live" root has no Todo behind it and stays inert.
    ...graph.roots.map((root) => {
      const actionable = isActionableRoot(root)
      return {
        id: root.id,
        type: "operationsRoot",
        data: { root } as unknown as Record<string, unknown>,
        position: positions.get(root.id) ?? { x: 0, y: 0 },
        draggable: false,
        selected: actionable && root.id === selectedId,
        selectable: actionable,
        focusable: actionable,
        ...(actionable ? { ariaRole: "button" } : {}),
        ariaLabel: rootAriaLabel(root),
      }
    }),
    // Sessions are the interactive layer: tabbable, named, and Enter/Space
    // selects them (xyflow's own keyboard selection drives onSelectionChange).
    ...graph.sessions.map((session) => ({
      id: session.id,
      type: "operationsSession",
      data: { session } as unknown as Record<string, unknown>,
      position: positions.get(session.id) ?? { x: 0, y: 0 },
      selected: session.id === selectedId,
      draggable: false,
      focusable: true,
      ariaRole: "button",
      ariaLabel: sessionAriaLabel(session),
    })),
  ]

  const edges: Edge[] = edgePairs.map(([source, target]) => ({
    id: `${source}->${target}`,
    source,
    target,
    type: "smoothstep",
  }))

  return { nodes, edges }
}
