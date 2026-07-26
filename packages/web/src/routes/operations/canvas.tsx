import "@xyflow/react/dist/style.css"
import {
  ConnectionLineType,
  Controls,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Node,
} from "@xyflow/react"
import { useCallback, useEffect, useMemo } from "react"
import { buildOperationsLayout } from "./layout"
import { operationsNodeTypes } from "./nodes"
import type { OperationsGraphWire } from "./model"

/** Same read as the other motion-aware surfaces (chat/fold-region, todos/column). */
function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
}

/**
 * ENG-1 — the read-only Operations canvas. Same xyflow shell as the org map
 * (fit-view, quiet Controls, no attribution), fed by the dagre forest layout.
 * Nodes are not draggable: the graph is DERIVED from live state, not authored.
 */
export function OperationsCanvas({
  graph,
  selectedId,
  onSelect,
}: {
  graph: OperationsGraphWire
  selectedId: string | null
  /** Open-only: the canvas can never close the panel. */
  onSelect: (id: string) => void
}) {
  const layout = useMemo(() => buildOperationsLayout(graph, selectedId), [graph, selectedId])
  const [nodes, setNodes, onNodesChange] = useNodesState(layout.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState(layout.edges)

  useEffect(() => {
    setNodes(layout.nodes)
    setEdges(layout.edges)
  }, [layout, setNodes, setEdges])

  // POINTER: `onNodeClick`, mirroring the org map (org-map.tsx:38-43) — the
  // mechanism proven in production on this same xyflow version. It is the
  // primary pointer path here.
  //
  // What is NOT claimed: that selection-driven activation is broken. Live
  // paired-browser QA observed it working on the deployed build — click →
  // panel present at 0/+50/+500ms, no unmount. So this is the proven path, not
  // a repair of a known-broken one, and swapping back is a design question
  // rather than a settled prohibition.
  const handleNodeClick = useCallback(
    (_: React.MouseEvent, node: Node) => onSelect(node.id),
    [onSelect],
  )

  // KEYBOARD: xyflow turns Enter/Space on a focused node into a selection
  // change, never a click, so this is genuinely required — dropping it would
  // silently regress keyboard activation while the pointer path still looked
  // complete.
  //
  // Open-only, on its own reasoning: an empty selection fires routinely,
  // including once on mount, so treating it as "close" would close the panel
  // for reasons unrelated to the operator. Closing is the Close button,
  // Escape, or the session leaving a refreshed payload — nothing else.
  const handleSelectionChange = useCallback(
    ({ nodes: selected }: { nodes: Node[] }) => {
      const id = selected[0]?.id
      if (id) onSelect(id)
    },
    [onSelect],
  )

  // fitView interpolates the VIEWPORT in JS, which the global reduced-motion CSS
  // cannot reach — so the preference has to be honoured here. Read once: fitView
  // only runs at mount (the 15s poll does not re-fit).
  const fitViewOptions = useMemo(
    () => ({ padding: 0.2, duration: prefersReducedMotion() ? 0 : 400 }),
    [],
  )

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      onNodeClick={handleNodeClick}
      onSelectionChange={handleSelectionChange}
      nodeTypes={operationsNodeTypes}
      connectionLineType={ConnectionLineType.SmoothStep}
      nodesConnectable={false}
      fitView
      fitViewOptions={fitViewOptions}
      minZoom={0.15}
      maxZoom={1.8}
      proOptions={{ hideAttribution: true }}
    >
      <Controls position="bottom-left" showInteractive={false} style={{ left: 16, bottom: 16 }} />
    </ReactFlow>
  )
}
