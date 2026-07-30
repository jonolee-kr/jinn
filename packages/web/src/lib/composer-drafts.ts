import type { KVStore } from "./view-mode";

/**
 * Per-session composer drafts. Unsent chat-box text is mirrored to
 * localStorage so leaving a chat — or reloading the page — doesn't throw it
 * away, and each session gets its own draft.
 *
 * Deliberately colon-namespaced (`jinn:draft:<id>`) rather than following the
 * hyphenated `jinn-view-mode-<id>` style: session ids are UUIDs full of
 * hyphens, so a colon keeps the prefix scan below unambiguous.
 */

const DRAFT_PREFIX = "jinn:draft:";

/** Draft key for the chat that has no session id yet. */
export const NEW_SESSION_DRAFT_KEY = "new";

/** Ceiling on stored drafts; the oldest is evicted past this. */
const MAX_DRAFTS = 50;

/**
 * `KVStore` plus the removal and enumeration `localStorage` also provides —
 * needed to drop a sent draft and to evict the oldest when over cap.
 */
export interface DraftStore extends KVStore {
  removeItem(key: string): void;
  readonly length: number;
  key(index: number): string | null;
}

interface StoredDraft {
  text: string;
  updatedAt: number;
}

interface DraftEntry {
  key: string;
  updatedAt: number;
}

export function draftKey(sessionKey: string): string {
  return `${DRAFT_PREFIX}${sessionKey}`;
}

function defaultStore(): DraftStore | null {
  return typeof localStorage !== "undefined" ? localStorage : null;
}

/** Parse a stored draft, treating anything unexpected as absent. */
function parseDraft(raw: string | null): StoredDraft | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const { text, updatedAt } = parsed as Record<string, unknown>;
    if (typeof text !== "string") return null;
    return { text, updatedAt: typeof updatedAt === "number" ? updatedAt : 0 };
  } catch {
    return null;
  }
}

/** Every stored draft, oldest `updatedAt` first. */
function draftEntries(store: DraftStore): DraftEntry[] {
  const entries: DraftEntry[] = [];
  // Collect before removing anything: removal reindexes the store mid-iteration.
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (!key?.startsWith(DRAFT_PREFIX)) continue;
    entries.push({ key, updatedAt: parseDraft(store.getItem(key))?.updatedAt ?? 0 });
  }
  return entries.sort((a, b) => a.updatedAt - b.updatedAt);
}

/** Drop the oldest drafts until writing `incomingKey` stays within the cap. */
function makeRoom(incomingKey: string, store: DraftStore): void {
  const others = draftEntries(store).filter((entry) => entry.key !== incomingKey);
  if (others.length < MAX_DRAFTS) return;
  for (const entry of others.slice(0, others.length - MAX_DRAFTS + 1)) {
    store.removeItem(entry.key);
  }
}

/** The stored draft for a session, or '' when there is none we can trust. */
export function readDraft(sessionKey: string, store: DraftStore | null = defaultStore()): string {
  try {
    return parseDraft(store?.getItem(draftKey(sessionKey)) ?? null)?.text ?? "";
  } catch {
    return "";
  }
}

export function clearDraft(sessionKey: string, store: DraftStore | null = defaultStore()): void {
  try {
    store?.removeItem(draftKey(sessionKey));
  } catch {
    /* ignore — a draft we can't clear must not break the composer */
  }
}

/**
 * Persist a session's composer text. Empty or whitespace-only text removes the
 * key rather than storing a blank, so a sent message leaves nothing behind.
 *
 * Never throws: storage can be full, disabled, or hostile, and none of that may
 * reach React render.
 */
export function writeDraft(
  sessionKey: string,
  text: string,
  store: DraftStore | null = defaultStore(),
): void {
  if (!text.trim()) {
    clearDraft(sessionKey, store);
    return;
  }
  if (!store) return;

  const key = draftKey(sessionKey);
  const payload = JSON.stringify({ text, updatedAt: Date.now() } satisfies StoredDraft);
  try {
    makeRoom(key, store);
    store.setItem(key, payload);
  } catch {
    // Likely a quota error — free the oldest draft and give it one more go.
    try {
      const oldest = draftEntries(store).find((entry) => entry.key !== key);
      if (oldest) store.removeItem(oldest.key);
      store.setItem(key, payload);
    } catch {
      /* ignore — losing a draft is acceptable, crashing the composer is not */
    }
  }
}
