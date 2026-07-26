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
  /** Open-only by type: the canvas can never close the panel. */
  onSelect: (id: string) => void
}) {
  const layout = useMemo(() => buildOperationsLayout(graph, selectedId), [graph, selectedId])
  const [nodes, setNodes, onNodesChange] = useNodesState(layout.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState(layout.edges)

  useEffect(() => {
    setNodes(layout.nodes)
    setEdges(layout.edges)
  }, [layout, setNodes, setEdges])

  // Selection is the signal: xyflow drives it from BOTH pointer and keyboard
  // (Enter/Space on a focused node), so the panel opens either way. Verified in
  // a real browser on both node kinds.
  //
  // OPEN-ONLY. An empty selection must never close the panel. Empty fires
  // routinely — including once on mount — and now that Todo roots are
  // selectable too, there are more ways to land on it. Closing the panel
  // because selection happened to clear would close it for reasons unrelated to
  // anything the operator did. Closing is the Close button, Escape, or the
  // selected node leaving a refreshed payload; nothing else.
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
