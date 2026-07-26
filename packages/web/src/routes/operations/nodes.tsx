import { Handle, Position, type NodeProps } from "@xyflow/react"
import { ListChecks, Radio } from "lucide-react"
import { EmployeeAvatar } from "@/components/ui/employee-avatar"
import {
  rootStatusMeta,
  sessionLabel,
  sessionStatusMeta,
  type OperationsRootWire,
  type OperationsSessionWire,
  type StatusMeta,
} from "./model"

/** Shared status pip + label. `pulse` marks an agent that is live right now. */
export function StatusChip({ meta }: { meta: StatusMeta }) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-[5px] text-[length:var(--text-caption2)] font-[var(--weight-medium)]"
      style={{ color: meta.color }}
    >
      <span
        aria-hidden
        className={`size-1.5 rounded-full ${meta.pulse ? "animate-[jinn-pulse_1.4s_infinite] motion-reduce:animate-none" : ""}`}
        style={{ backgroundColor: meta.color }}
      />
      {meta.label}
    </span>
  )
}

function nodeShell(selected: boolean, accent: string): React.CSSProperties {
  return {
    border: `1px solid ${selected ? "var(--accent)" : "var(--separator)"}`,
    boxShadow: selected ? "0 0 0 1px var(--accent), var(--shadow-card)" : "var(--shadow-subtle)",
    borderLeft: `3px solid ${accent}`,
  }
}

/** A Todo root — or the synthetic "Unassigned live" bucket. */
export function OperationsRootNode({ data, selected }: NodeProps) {
  const { root } = data as unknown as { root: OperationsRootWire }
  const meta = rootStatusMeta(root)
  const Icon = root.kind === "unassigned" ? Radio : ListChecks
  const detail = root.kind === "unassigned"
    ? `${root.sessionCount} live ${root.sessionCount === 1 ? "session" : "sessions"} with no active Todo`
    : [root.assignee, root.department].filter(Boolean).join(" · ") || "Unassigned"

  return (
    <div
      className="hover-lift flex h-[84px] w-[268px] flex-col justify-center gap-[3px] overflow-hidden rounded-[var(--radius-md)] bg-[var(--material-regular)] px-[var(--space-3)] py-[var(--space-2)] backdrop-blur-[20px]"
      style={nodeShell(!!selected, meta.color)}
    >
      <div className="flex items-center gap-[6px]">
        <Icon size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
        <span className="truncate text-[length:var(--text-caption2)] font-[var(--weight-medium)] uppercase tracking-[0.06em] text-[var(--text-tertiary)]">
          {root.kind === "unassigned" ? "Live agents" : root.id}
        </span>
        <span className="ml-auto"><StatusChip meta={meta} /></span>
      </div>
      <div className="truncate text-[length:var(--text-subheadline)] font-[var(--weight-semibold)] leading-[var(--leading-tight)] text-[var(--text-primary)]">
        {root.title}
      </div>
      <div className="truncate text-[length:var(--text-caption1)] text-[var(--text-tertiary)]">{detail}</div>
      <Handle type="target" position={Position.Top} style={{ opacity: 0 }} />
      <Handle type="source" position={Position.Bottom} style={{ opacity: 0 }} />
    </div>
  )
}

/** One execution attempt. Carries the employee identity working it. */
export function OperationsSessionNode({ data, selected }: NodeProps) {
  const { session } = data as unknown as { session: OperationsSessionWire }
  const meta = sessionStatusMeta(session.status)
  const who = session.employee ?? "Direct"

  return (
    <div
      className="hover-lift flex h-[82px] w-[268px] items-center gap-[var(--space-2)] overflow-hidden rounded-[var(--radius-md)] bg-[var(--material-regular)] px-[var(--space-3)] backdrop-blur-[20px]"
      style={nodeShell(!!selected, meta.color)}
    >
      <EmployeeAvatar name={session.employee ?? "direct"} size={24} />
      <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <div className="flex items-center gap-[6px]">
          <span className="truncate text-[length:var(--text-caption1)] font-[var(--weight-semibold)] text-[var(--text-secondary)]">
            {who}
          </span>
          <span className="ml-auto"><StatusChip meta={meta} /></span>
        </div>
        <div className="truncate text-[length:var(--text-subheadline)] font-[var(--weight-medium)] leading-[var(--leading-tight)] text-[var(--text-primary)]">
          {sessionLabel(session)}
        </div>
        <div className="truncate text-[length:var(--text-caption2)] text-[var(--text-quaternary)]">
          {session.engine}
          {session.model ? ` · ${session.model}` : ""}
          {` · ${session.totalTurns} ${session.totalTurns === 1 ? "turn" : "turns"}`}
        </div>
      </div>
      <Handle type="target" position={Position.Top} style={{ opacity: 0 }} />
      <Handle type="source" position={Position.Bottom} style={{ opacity: 0 }} />
    </div>
  )
}

export const operationsNodeTypes = {
  operationsRoot: OperationsRootNode,
  operationsSession: OperationsSessionNode,
}
