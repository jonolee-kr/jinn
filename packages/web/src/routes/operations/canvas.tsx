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
  onSelect: (id: string | null) => void
}) {
  const layout = useMemo(() => buildOperationsLayout(graph, selectedId), [graph, selectedId])
  const [nodes, setNodes, onNodesChange] = useNodesState(layout.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState(layout.edges)

  useEffect(() => {
    setNodes(layout.nodes)
    setEdges(layout.edges)
  }, [layout, setNodes, setEdges])

  // Selection (not click) is the signal: xyflow drives it from BOTH pointer and
  // keyboard (Enter/Space on a focused node), so the detail panel opens either
  // way. Roots are non-selectable, so `nodes` only ever holds session nodes.
  const handleSelectionChange = useCallback(
    ({ nodes: selected }: { nodes: Node[] }) => onSelect(selected[0]?.id ?? null),
    [onSelect],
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
      fitViewOptions={{ padding: 0.2, duration: 400 }}
      minZoom={0.15}
      maxZoom={1.8}
      proOptions={{ hideAttribution: true }}
    >
      <Controls position="bottom-left" showInteractive={false} style={{ left: 16, bottom: 16 }} />
    </ReactFlow>
  )
}
