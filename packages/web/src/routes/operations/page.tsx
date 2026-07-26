import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { queryKeys } from "@/lib/query-keys"
import { PageLayout } from "@/components/page-layout"
import { useBreadcrumbs } from "@/context/breadcrumb-context"
import { OperationsDetail } from "./detail"
import { OperationsList } from "./list"
import { OperationsTodoDetail } from "./todo-detail"
import { countLiveSessions, findRoot, findSession, isActionableRoot } from "./model"

/**
 * ENG-1 — Operations: every active Todo and the agents actually executing it,
 * in one derived, read-only view. The canvas is the desktop surface; a narrow
 * viewport gets the same forest as an indented list rather than a squashed map.
 */

const OperationsCanvas = lazy(() =>
  import("./canvas").then((m) => ({ default: m.OperationsCanvas })),
)

const NARROW_QUERY = "(max-width: 900px)"

function useIsNarrow(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && (window.matchMedia?.(NARROW_QUERY).matches ?? false),
  )
  useEffect(() => {
    const query = window.matchMedia?.(NARROW_QUERY)
    if (!query) return
    const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches)
    query.addEventListener("change", onChange)
    return () => query.removeEventListener("change", onChange)
  }, [])
  return narrow
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-[var(--space-3)] px-[var(--space-5)] text-center">
      {children}
    </div>
  )
}

export default function OperationsPage() {
  useBreadcrumbs([{ label: "Operations" }])
  const narrow = useIsNarrow()
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const graphQuery = useQuery({
    queryKey: queryKeys.operations.all,
    queryFn: api.getOperationsGraph,
    // Live updates arrive via session:* invalidation (use-query-invalidation);
    // the interval is the backstop for a dropped socket.
    refetchInterval: 15_000,
  })

  const graph = graphQuery.data
  // The panel is polymorphic: a selection is either a session or a Todo root.
  const selected = graph ? findSession(graph, selectedId) : null
  const selectedRootRaw = graph ? findRoot(graph, selectedId) : null
  const selectedRoot = selectedRootRaw && isActionableRoot(selectedRootRaw) ? selectedRootRaw : null
  const panelOpen = Boolean(selected || selectedRoot)

  // Disclosure-panel focus management. The panel mounts AFTER the whole canvas
  // in DOM order, so without this a keyboard user would have to tab through
  // every remaining session node to reach "Open in Chat". Focus moves into the
  // panel on open and returns to the node that opened it on close/Escape.
  const panelRef = useRef<HTMLElement | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  // Open-only by type: neither surface can close the panel. Closing is the
  // Close button, Escape, or the selected node leaving a refreshed payload.
  const selectSession = useCallback((id: string) => {
    const active = document.activeElement
    // Re-selecting from inside the panel must not make the panel its own
    // return target; keep the originating node.
    if (active instanceof HTMLElement && !panelRef.current?.contains(active)) {
      returnFocusRef.current = active
    }
    setSelectedId(id)
  }, [])

  const closePanel = useCallback(() => setSelectedId(null), [])

  useEffect(() => {
    if (selectedId) panelRef.current?.focus()
  }, [selectedId, selected?.id, selectedRoot?.id])

  useEffect(() => {
    if (selectedId) return
    const target = returnFocusRef.current
    returnFocusRef.current = null
    // The node is still mounted (only the panel unmounted), so this lands the
    // caret back where the user was instead of dumping it on <body>.
    //
    // Deferred a frame on purpose. When focus is on a canvas node, xyflow
    // treats Escape as a selection key and its own handler schedules
    // `requestAnimationFrame(() => node.blur())` — a synchronous focus here
    // loses to that blur and the caret lands on <body>. Ours is queued later,
    // so it runs last and wins.
    if (!target?.isConnected) return
    const frame = requestAnimationFrame(() => {
      if (target.isConnected) target.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedId])

  // A selected session that disappears from a refreshed payload must not leave
  // a stale panel open.
  useEffect(() => {
    if (!selectedId || !graph) return
    const stillThere = findSession(graph, selectedId) || findRoot(graph, selectedId)
    if (!stillThere) setSelectedId(null)
  }, [graph, selectedId])

  useEffect(() => {
    if (!selectedId) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setSelectedId(null)
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [selectedId])

  const liveCount = graph ? countLiveSessions(graph) : 0
  const rootCount = graph?.roots.filter((root) => root.kind === "todo").length ?? 0

  return (
    <PageLayout>
      <div className="flex h-full flex-col overflow-hidden bg-[var(--bg)]">
        <header className="flex flex-wrap items-end justify-between gap-x-[var(--space-3)] gap-y-[var(--space-2)] border-b border-[var(--separator)] px-[var(--space-5)] pb-[var(--space-3)] pt-[var(--space-4)]">
          <div>
            <h1 className="font-[var(--font-display)] text-[length:var(--text-title1)] font-bold leading-tight tracking-[var(--tracking-tight)] text-[var(--text-primary)]">
              Operations
            </h1>
            <p className="mt-1 text-[length:var(--text-footnote)] text-[var(--text-tertiary)]">
              {graphQuery.isSuccess
                ? `${rootCount} active ${rootCount === 1 ? "Todo" : "Todos"} · ${liveCount} live ${liveCount === 1 ? "session" : "sessions"}`
                : "Who is working on what, right now"}
            </p>
          </div>
          {graph?.truncated && (
            <p
              role="status"
              className="text-[length:var(--text-caption1)] text-[var(--system-orange)]"
            >
              Showing the first {graph.nodeCap} nodes — {graph.omitted} hidden.
            </p>
          )}
        </header>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Phone: the detail takes the screen over rather than squeezing the
              list into a column too narrow to read. Desktop keeps both. */}
          <div className={`relative min-w-0 flex-1 ${narrow && panelOpen ? "hidden" : ""}`}>
            {graphQuery.isPending ? (
              <Centered>
                <p className="text-[length:var(--text-subheadline)] text-[var(--text-tertiary)]">
                  Loading operations…
                </p>
              </Centered>
            ) : graphQuery.isError ? (
              <Centered>
                <p
                  className="rounded-[var(--radius-md)] px-[var(--space-4)] py-[var(--space-3)] text-[length:var(--text-subheadline)] text-[var(--system-red)]"
                  style={{ background: "color-mix(in srgb, var(--system-red) 10%, transparent)" }}
                >
                  Failed to load operations:{" "}
                  {graphQuery.error instanceof Error ? graphQuery.error.message : "unknown error"}
                </p>
                <button
                  type="button"
                  onClick={() => graphQuery.refetch()}
                  className="cursor-pointer rounded-[var(--radius-md)] border-none bg-[var(--accent)] px-[var(--space-4)] py-[var(--space-2)] text-[length:var(--text-footnote)] font-[var(--weight-semibold)] text-[var(--accent-contrast)]"
                >
                  Retry
                </button>
              </Centered>
            ) : graphQuery.data.roots.length === 0 ? (
              <Centered>
                <h2 className="text-[length:var(--text-title3)] font-bold tracking-[var(--tracking-tight)] text-[var(--text-primary)]">
                  Nothing running
                </h2>
                <p className="max-w-[340px] text-[length:var(--text-subheadline)] leading-relaxed text-[var(--text-tertiary)]">
                  No Todo is active and no agent is live. Assign work from Todos and it appears here
                  the moment a session starts.
                </p>
              </Centered>
            ) : narrow ? (
              <div className="h-full overflow-y-auto px-[var(--space-4)] py-[var(--space-4)]" data-scrollable>
                <OperationsList graph={graphQuery.data} selectedId={selectedId} onSelect={selectSession} />
              </div>
            ) : (
              <Suspense
                fallback={
                  <Centered>
                    <p className="text-[length:var(--text-caption1)] text-[var(--text-tertiary)]">
                      Loading map…
                    </p>
                  </Centered>
                }
              >
                <OperationsCanvas graph={graphQuery.data} selectedId={selectedId} onSelect={selectSession} />
              </Suspense>
            )}
          </div>

          {selected ? (
            <OperationsDetail session={selected} onClose={closePanel} ref={panelRef} />
          ) : selectedRoot ? (
            <OperationsTodoDetail root={selectedRoot} onClose={closePanel} ref={panelRef} />
          ) : null}
        </div>
      </div>
    </PageLayout>
  )
}
