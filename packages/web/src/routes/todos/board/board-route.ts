// Todos v2 board routing (slice 6, design-doc §1 + implementation notes).
// Pure helpers: the /todos/b/:board param ⇄ BoardId mapping and the per-board
// scroll cache the board restores on POP/breadcrumb return. No React in here.

/** The four board kinds the switcher serves (design-doc §1.1). */
export type BoardId =
  | { kind: "my" }
  | { kind: "attention" }
  | { kind: "everything" }
  | { kind: "department"; slug: string }

/** Reserved board keywords. A department slug can never shadow these — the
 *  keywords win at parse time (departments are kebab slugs; the onboarding
 *  namespace avoids these words). */
const RESERVED = new Set(["my", "attention", "everything"])

/** The landing board. Jinn work is normally authored through Onyx or an employee
 *  session rather than by the operator directly, so Everything is the honest
 *  default — My requests is a real but usually-empty lens (see boardScopeParams:
 *  it filters on `createdBy: "operator"` literally). */
export const DEFAULT_BOARD: BoardId = { kind: "everything" }

export const DEFAULT_BOARD_PATH = boardPath(DEFAULT_BOARD)

/** Parse the :board route param. Unknown/empty/malformed values fall back to the
 *  DEFAULT board rather than erroring — a stale or garbage slug should land on
 *  the board that actually shows work, not on a permanently-empty one. `my`
 *  still resolves, so existing deep links and bookmarks keep working. */
export function parseBoardParam(param: string | undefined | null): BoardId {
  const value = (param ?? "").trim().toLowerCase()
  if (value === "my") return { kind: "my" }
  if (value === "attention") return { kind: "attention" }
  if (value === "everything") return { kind: "everything" }
  if (!value) return DEFAULT_BOARD
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) return DEFAULT_BOARD
  return { kind: "department", slug: value }
}

/** The canonical key a BoardId serializes to in the URL (and cache keys). */
export function boardKey(id: BoardId): string {
  return id.kind === "department" ? id.slug : id.kind
}

export function boardPath(id: BoardId): string {
  return `/todos/b/${encodeURIComponent(boardKey(id))}`
}

export function isSameBoard(a: BoardId, b: BoardId): boolean {
  return boardKey(a) === boardKey(b)
}

// ── Per-board scroll cache (design-doc implementation notes) ────────────────
// Module-level so it survives route unmounts within one app session; POP or a
// breadcrumb return restores the exact scrollTop, a fresh PUSH starts at 0.
const scrollByBoard = new Map<string, number>()

export function rememberBoardScroll(key: string, top: number): void {
  if (!Number.isFinite(top) || top < 0) return
  scrollByBoard.set(key, top)
}

export function recallBoardScroll(key: string): number {
  return scrollByBoard.get(key) ?? 0
}

/** Test-only: reset the module cache between cases. */
export function clearBoardScrollCache(): void {
  scrollByBoard.clear()
}
