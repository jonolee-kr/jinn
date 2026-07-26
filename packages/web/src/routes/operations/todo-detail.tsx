import { useState } from "react"
import { Link } from "react-router-dom"
import { ChevronRight, ListChecks, X } from "lucide-react"
import { ApiError, type WorkItemStatusWire } from "@/lib/api"
import { operatorSafeTodoError } from "@/lib/todos"
import { legalTargets } from "@/lib/legal-targets"
import { todoPath } from "@/lib/todo-id"
import { useDecideApproval, useSetWorkItemStatus } from "@/routes/todos/use-todos"
import { StatusChip } from "./nodes"
import { rootStatusMeta, type OperationsRootWire } from "./model"

/**
 * ENG-1 — the Todo variant of the inspect panel.
 *
 * Deliberately a separate component from the session panel (detail.tsx), which
 * Sentinel verified working live and which must stay byte-identical.
 *
 * This calls the SAME hooks the Todo surfaces call — `useSetWorkItemStatus`,
 * `useDecideApproval` — and the same `legalTargets` the board drags against. No
 * shared abstraction is extracted and no Operations-only rule is invented: the
 * transitions offered here are exactly `legalTargets(status)`, and the gateway
 * stays the authority.
 *
 * Error handling is deliberately NOT copied from the board, which has no
 * onError at all — a refused action there shows the operator nothing. Every
 * refusal here is surfaced, falling back to the server's own message when the
 * safe-message table has no entry for it (a status conflict returns 403 with no
 * `code`, so the table misses it).
 */

const STATUS_LABEL: Record<string, string> = {
  backlog: "Backlog",
  assigned: "Assigned",
  executing: "Executing",
  in_review: "In review",
  done: "Done",
  blocked: "Blocked",
  escalated: "Escalated",
  cancelled: "Cancelled",
}

function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status
}

/** Surface the refusal. `operatorSafeTodoError` maps what it recognises; the
 *  server's own message is the fallback so nothing fails silently. */
function refusalMessage(error: unknown): string {
  const fallback = error instanceof ApiError && error.message
    ? error.message
    : "That action was refused. Try again, or open the Todo for the full surface."
  return operatorSafeTodoError(error, fallback)
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-[var(--space-3)]">
      <dt className="shrink-0 text-[length:var(--text-caption1)] text-[var(--text-tertiary)]">{label}</dt>
      <dd className="min-w-0 truncate text-right text-[length:var(--text-caption1)] text-[var(--text-secondary)]">
        {value}
      </dd>
    </div>
  )
}

export function OperationsTodoDetail({
  root,
  onClose,
  ref,
}: {
  root: OperationsRootWire
  onClose: () => void
  ref?: React.Ref<HTMLElement>
}) {
  const meta = rootStatusMeta(root)
  const setStatus = useSetWorkItemStatus()
  const decide = useDecideApproval()
  const [error, setError] = useState<string | null>(null)
  const [sendingBack, setSendingBack] = useState(false)
  const [note, setNote] = useState("")

  const busy = setStatus.isPending || decide.isPending
  const targets = root.status ? legalTargets(root.status as WorkItemStatusWire) : []
  const approvalPending = root.approvalState === "pending"

  const runStatus = (status: WorkItemStatusWire) => {
    setError(null)
    setStatus.mutate({ id: root.id, status }, { onError: (err) => setError(refusalMessage(err)) })
  }

  const runDecision = (decision: "approve" | "reject", withNote?: string) => {
    setError(null)
    decide.mutate(
      { id: root.id, decision, note: withNote?.trim() || undefined },
      {
        onError: (err) => setError(refusalMessage(err)),
        onSuccess: () => {
          setSendingBack(false)
          setNote("")
        },
      },
    )
  }

  return (
    <aside
      ref={ref}
      tabIndex={-1}
      aria-label={`Todo details: ${root.title}`}
      data-testid="operations-todo-detail"
      className="flex w-full flex-col gap-[var(--space-4)] overflow-y-auto border-l border-[var(--separator)] bg-[var(--bg-secondary)] p-[var(--space-4)] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)] lg:w-[320px] lg:shrink-0"
    >
      <header className="flex items-start gap-[var(--space-2)]">
        <ListChecks size={20} className="mt-[2px] shrink-0 text-[var(--text-tertiary)]" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="text-[length:var(--text-subheadline)] font-[var(--weight-semibold)] text-[var(--text-primary)]">
            {root.title}
          </div>
          <div className="mt-[3px] flex items-center gap-[var(--space-2)]">
            <span
              className="truncate text-[length:var(--text-caption1)] text-[var(--text-tertiary)]"
              style={{ fontFamily: "var(--font-code)" }}
            >
              {root.id}
            </span>
            <StatusChip meta={meta} />
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Todo details"
          className="shrink-0 rounded-[var(--radius-sm,8px)] p-1 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--fill-quaternary)] hover:text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        >
          <X size={15} aria-hidden />
        </button>
      </header>

      {error && (
        <p
          role="alert"
          data-testid="operations-todo-error"
          className="rounded-[var(--radius-md)] p-[var(--space-3)] text-[length:var(--text-caption1)] leading-relaxed text-[var(--system-red)]"
          style={{ background: "color-mix(in srgb, var(--system-red) 10%, transparent)" }}
        >
          {error}
        </p>
      )}

      <dl className="flex flex-col gap-[var(--space-2)]">
        <Field label="Status" value={statusLabel(root.status ?? "—")} />
        <Field label="Assignee" value={root.assignee ?? "Unassigned"} />
        <Field label="Department" value={root.department ?? "—"} />
        <Field label="Priority" value={root.priority === null ? "—" : String(root.priority)} />
        <Field
          label="Updated"
          value={root.updatedAt ? new Date(root.updatedAt).toLocaleString() : "—"}
        />
        <Field label="Sessions" value={String(root.sessionCount)} />
      </dl>

      {approvalPending && (
        <section aria-label="Approval decision" className="flex flex-col gap-[var(--space-2)]">
          <h3 className="text-[length:var(--text-caption1)] font-[var(--weight-semibold)] text-[var(--text-secondary)]">
            Approval requested
          </h3>
          {root.approvalRequest && (
            <p className="rounded-[var(--radius-md)] bg-[var(--fill-quaternary)] p-[var(--space-3)] text-[length:var(--text-caption1)] leading-relaxed text-[var(--text-secondary)]">
              {root.approvalRequest}
            </p>
          )}
          {sendingBack ? (
            <div className="flex flex-col gap-[var(--space-2)]">
              <textarea
                autoFocus
                data-testid="operations-sendback-note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="Add a note for the send-back (optional)…"
                rows={2}
                className="apple-input w-full resize-none text-[length:var(--text-caption1)]"
              />
              <div className="flex items-center gap-[var(--space-2)]">
                <button
                  type="button"
                  data-testid="operations-sendback-confirm"
                  disabled={busy}
                  onClick={() => runDecision("reject", note)}
                  className="focus-ring rounded-full bg-[var(--accent)] px-3 py-1 text-[length:var(--text-caption1)] font-[var(--weight-semibold)] text-[var(--accent-contrast)]"
                >
                  Send back
                </button>
                <button
                  type="button"
                  onClick={() => setSendingBack(false)}
                  className="focus-ring rounded-full px-2 py-1 text-[length:var(--text-caption1)] text-[var(--text-secondary)]"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-[var(--space-2)]">
              <button
                type="button"
                data-testid="operations-approve"
                disabled={busy}
                onClick={() => runDecision("approve")}
                className="focus-ring rounded-full px-3 py-1 text-[length:var(--text-caption1)] font-[var(--weight-semibold)]"
                style={{
                  background: "color-mix(in srgb, var(--system-green) 16%, transparent)",
                  color: "var(--system-green)",
                }}
              >
                Approve
              </button>
              <button
                type="button"
                data-testid="operations-sendback"
                disabled={busy}
                onClick={() => setSendingBack(true)}
                className="focus-ring rounded-full px-3 py-1 text-[length:var(--text-caption1)] text-[var(--text-secondary)]"
              >
                Send back
              </button>
              <button
                type="button"
                data-testid="operations-reject"
                disabled={busy}
                onClick={() => runDecision("reject")}
                className="focus-ring rounded-full px-3 py-1 text-[length:var(--text-caption1)] text-[var(--system-red)]"
              >
                Reject
              </button>
            </div>
          )}
        </section>
      )}

      {targets.length > 0 && (
        <section aria-label="Move to" className="flex flex-col gap-[var(--space-2)]">
          <h3 className="text-[length:var(--text-caption1)] font-[var(--weight-semibold)] text-[var(--text-secondary)]">
            Move to
          </h3>
          <div className="flex flex-wrap items-center gap-[var(--space-2)]">
            {targets.map((target) => (
              <button
                key={target.status}
                type="button"
                data-testid={`operations-status-${target.status}`}
                disabled={busy || target.gated}
                title={target.gated ? target.reason : undefined}
                onClick={() => runStatus(target.status)}
                className="focus-ring rounded-full bg-[var(--fill-quaternary)] px-3 py-1 text-[length:var(--text-caption1)] font-[var(--weight-medium)] text-[var(--text-primary)] transition-colors hover:bg-[var(--fill-tertiary)] disabled:opacity-40"
              >
                {statusLabel(target.status)}
              </button>
            ))}
          </div>
        </section>
      )}

      {/* The escape hatch: Operations offers the common lifecycle actions, not
          a reimplementation of the Todo surface. Everything else is one click. */}
      <Link
        to={todoPath(root.id)}
        data-testid="operations-open-in-todos"
        className="flex items-center gap-[var(--space-2)] rounded-[var(--radius-md)] bg-[var(--fill-quaternary)] px-[var(--space-3)] py-[var(--space-3)] transition-colors hover:bg-[var(--fill-tertiary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
      >
        <ListChecks size={15} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
        <span className="flex-1 text-[length:var(--text-footnote)] font-[var(--weight-medium)] text-[var(--text-primary)]">
          Open in Todos
        </span>
        <ChevronRight size={14} className="shrink-0 text-[var(--text-quaternary)]" aria-hidden />
      </Link>
    </aside>
  )
}
