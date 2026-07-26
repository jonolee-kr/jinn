import { Link } from "react-router-dom"
import { ChevronRight, MessageCircle, X } from "lucide-react"
import { sessionPath } from "@/components/chat/chat-route-helpers"
import { EmployeeAvatar } from "@/components/ui/employee-avatar"
import { StatusChip } from "./nodes"
import { sessionLabel, sessionStatusMeta, type OperationsSessionWire } from "./model"

/**
 * ENG-1 — the inspect panel for a selected session. Read-only metadata plus the
 * one action: open the real chat surface. That link reuses the existing chat
 * deep-link (`/?session=<id>`), so no new transcript surface and no new
 * authorization path are introduced here.
 */

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-[var(--space-3)]">
      <dt className="shrink-0 text-[length:var(--text-caption1)] text-[var(--text-tertiary)]">{label}</dt>
      <dd
        className="min-w-0 truncate text-right text-[length:var(--text-caption1)] text-[var(--text-secondary)]"
        style={{ fontFamily: "var(--font-code)" }}
      >
        {value}
      </dd>
    </div>
  )
}

function formatCost(cost: number): string {
  return cost > 0 ? `$${cost.toFixed(cost < 1 ? 4 : 2)}` : "$0.00"
}

export function OperationsDetail({
  session,
  onClose,
  ref,
}: {
  session: OperationsSessionWire
  onClose: () => void
  /** The page focuses this on open and restores focus to the node on close. */
  ref?: React.Ref<HTMLElement>
}) {
  const meta = sessionStatusMeta(session.status)

  return (
    <aside
      ref={ref}
      // tabIndex -1 makes the panel programmatically focusable but keeps it out
      // of the tab sequence. Focusing a labelled complementary landmark is what
      // announces "Session details: <name>" when it opens.
      tabIndex={-1}
      aria-label={`Session details: ${sessionLabel(session)}`}
      className="flex w-full flex-col gap-[var(--space-4)] overflow-y-auto border-l border-[var(--separator)] bg-[var(--bg-secondary)] p-[var(--space-4)] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent)] lg:w-[320px] lg:shrink-0"
    >
      <header className="flex items-start gap-[var(--space-2)]">
        <EmployeeAvatar name={session.employee ?? "direct"} size={28} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[length:var(--text-subheadline)] font-[var(--weight-semibold)] text-[var(--text-primary)]">
            {sessionLabel(session)}
          </div>
          <div className="mt-[3px] flex items-center gap-[var(--space-2)]">
            <span className="truncate text-[length:var(--text-caption1)] text-[var(--text-tertiary)]">
              {session.employee ?? "Direct"}
            </span>
            <StatusChip meta={meta} />
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close session details"
          className="shrink-0 rounded-[var(--radius-sm,8px)] p-1 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--fill-quaternary)] hover:text-[var(--text-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        >
          <X size={15} aria-hidden />
        </button>
      </header>

      {session.promptExcerpt && (
        <p className="rounded-[var(--radius-md)] bg-[var(--fill-quaternary)] p-[var(--space-3)] text-[length:var(--text-caption1)] leading-relaxed text-[var(--text-secondary)]">
          {session.promptExcerpt}
        </p>
      )}

      <dl className="flex flex-col gap-[var(--space-2)]">
        <Field label="Session" value={session.id} />
        <Field label="Engine" value={session.engine} />
        <Field label="Model" value={session.model ?? "—"} />
        <Field label="Turns" value={String(session.totalTurns)} />
        <Field label="Cost" value={formatCost(session.totalCost)} />
        <Field label="Last activity" value={new Date(session.lastActivity).toLocaleString()} />
        <Field label="Todo" value={session.workItemId ?? "—"} />
        <Field label="Parent session" value={session.parentSessionId ?? "—"} />
      </dl>

      <Link
        to={sessionPath(session.id)}
        className="flex items-center gap-[var(--space-2)] rounded-[var(--radius-md)] bg-[var(--fill-quaternary)] px-[var(--space-3)] py-[var(--space-3)] transition-colors hover:bg-[var(--fill-tertiary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
      >
        <MessageCircle size={15} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
        <span className="flex-1 text-[length:var(--text-footnote)] font-[var(--weight-medium)] text-[var(--text-primary)]">
          Open in Chat
        </span>
        <ChevronRight size={14} className="shrink-0 text-[var(--text-quaternary)]" aria-hidden />
      </Link>
    </aside>
  )
}
