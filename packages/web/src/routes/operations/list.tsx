import { ListChecks, Radio } from "lucide-react"
import { EmployeeAvatar } from "@/components/ui/employee-avatar"
import { StatusChip } from "./nodes"
import {
  buildRootTrees,
  isActionableRoot,
  rootStatusMeta,
  sessionLabel,
  sessionStatusMeta,
  type OperationsGraphWire,
  type SessionTreeNode,
} from "./model"

/**
 * ENG-1 — the narrow-screen surface. A squashed canvas is unusable on a phone,
 * so the same forest renders as an indented tree of buttons with identical
 * selection semantics.
 */

function SessionRow({
  node,
  depth,
  selectedId,
  onSelect,
}: {
  node: SessionTreeNode
  depth: number
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const { session } = node
  const meta = sessionStatusMeta(session.status)
  const selected = session.id === selectedId

  return (
    <>
      <li>
        <button
          type="button"
          onClick={() => onSelect(session.id)}
          aria-pressed={selected}
          className="flex w-full items-center gap-[var(--space-2)] rounded-[var(--radius-md)] px-[var(--space-2)] py-[var(--space-2)] text-left transition-colors hover:bg-[var(--fill-quaternary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
          style={{
            marginLeft: depth * 16,
            background: selected ? "var(--fill-tertiary)" : undefined,
            borderLeft: `2px solid ${meta.color}`,
          }}
        >
          <EmployeeAvatar name={session.employee ?? "direct"} size={22} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[length:var(--text-subheadline)] font-[var(--weight-medium)] text-[var(--text-primary)]">
              {sessionLabel(session)}
            </span>
            <span className="truncate text-[length:var(--text-caption2)] text-[var(--text-tertiary)]">
              {session.employee ?? "Direct"} · {session.engine}
            </span>
          </span>
          <StatusChip meta={meta} />
        </button>
      </li>
      {node.children.map((child) => (
        <SessionRow
          key={child.session.id}
          node={child}
          depth={depth + 1}
          selectedId={selectedId}
          onSelect={onSelect}
        />
      ))}
    </>
  )
}

export function OperationsList({
  graph,
  selectedId,
  onSelect,
}: {
  graph: OperationsGraphWire
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const trees = buildRootTrees(graph)

  return (
    <div className="flex flex-col gap-[var(--space-5)]">
      {trees.map(({ root, children }) => {
        const meta = rootStatusMeta(root)
        const Icon = root.kind === "unassigned" ? Radio : ListChecks
        return (
          <section key={root.id} aria-label={root.title}>
            <header className="mb-[var(--space-2)] px-[var(--space-2)]">
              {isActionableRoot(root) ? (
                // Same affordance as a session row: the Todo card is the thing
                // the operator reaches for, so it must be clickable and tabbable.
                <button
                  type="button"
                  onClick={() => onSelect(root.id)}
                  aria-pressed={root.id === selectedId}
                  className="flex w-full items-center gap-[6px] rounded-[var(--radius-md)] px-[var(--space-2)] py-[var(--space-1)] text-left transition-colors hover:bg-[var(--fill-quaternary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
                  style={{ background: root.id === selectedId ? "var(--fill-tertiary)" : undefined }}
                >
                  <Icon size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                  <h2 className="truncate text-[length:var(--text-subheadline)] font-[var(--weight-semibold)] text-[var(--text-primary)]">
                    {root.title}
                  </h2>
                  {root.approvalState === "pending" && (
                    <span className="shrink-0 text-[length:var(--text-caption2)] font-[var(--weight-semibold)] text-[var(--system-orange)]">
                      Approval
                    </span>
                  )}
                  <span className="ml-auto"><StatusChip meta={meta} /></span>
                </button>
              ) : (
                <div className="flex items-center gap-[6px] px-[var(--space-2)]">
                  <Icon size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                  <h2 className="truncate text-[length:var(--text-subheadline)] font-[var(--weight-semibold)] text-[var(--text-primary)]">
                    {root.title}
                  </h2>
                  <span className="ml-auto"><StatusChip meta={meta} /></span>
                </div>
              )}
            </header>
            {children.length === 0 ? (
              <p className="px-[var(--space-2)] text-[length:var(--text-caption1)] text-[var(--text-quaternary)]">
                No sessions running yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-[2px]">
                {children.map((child) => (
                  <SessionRow
                    key={child.session.id}
                    node={child}
                    depth={0}
                    selectedId={selectedId}
                    onSelect={onSelect}
                  />
                ))}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}
