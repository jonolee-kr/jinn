import { describe, it, expect, beforeEach } from "vitest";
import {
  cacheDraft,
  clearDraft,
  draftKey,
  readDraft,
  writeDraft,
  type DraftStore,
} from "../composer-drafts";

/** In-memory `DraftStore` — the same surface `localStorage` exposes. */
function memStore(seed: Record<string, string> = {}): DraftStore {
  const m = new Map(Object.entries(seed));
  return {
    get length() {
      return m.size;
    },
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => {
      m.set(k, v);
    },
    removeItem: (k) => {
      m.delete(k);
    },
    key: (i) => Array.from(m.keys())[i] ?? null,
  };
}

/** A store that fails on every operation — stands in for a disabled or full quota. */
function hostileStore(): DraftStore {
  const boom = (): never => {
    throw new Error("SecurityError: storage is unavailable");
  };
  return {
    get length(): number {
      return boom();
    },
    getItem: boom,
    setItem: boom,
    removeItem: boom,
    key: boom,
  };
}

/**
 * Run `body` with a global `localStorage` whose *getter* throws. Sandboxed
 * iframes, blocked third-party storage and some privacy modes behave this way:
 * merely touching the property raises, before any method is called.
 */
function withThrowingLocalStorage(body: () => void): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError: storage is disabled");
    },
  });
  try {
    body();
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
}

/** Fill `store` with `count` drafts whose `updatedAt` ascends from 1 (oldest first). */
function seedDrafts(store: DraftStore, count: number): void {
  for (let i = 1; i <= count; i++) {
    store.setItem(draftKey(`s${i}`), JSON.stringify({ text: `draft ${i}`, updatedAt: i }));
  }
}

/**
 * Read the way a fresh page load does: in-memory mirror cold, storage warm.
 * Storage specs must go through this — otherwise the memory cache answers and a
 * broken localStorage write would still look like it round-tripped.
 */
function readAfterReload(sessionKey: string, store: DraftStore): string {
  clearDraft(sessionKey, null); // drops the cached entry only; `null` store is untouched
  return readDraft(sessionKey, store);
}

/** Session keys these specs reuse; the memory cache is module-level. */
const REUSED_KEYS = [
  ...Array.from({ length: 51 }, (_, i) => `s${i}`),
  "fresh",
  "cached",
  "getter",
  "tombstone",
];

beforeEach(() => {
  for (const key of REUSED_KEYS) clearDraft(key, null);
});

describe("composer-drafts", () => {
  it("namespaces the key per session with an unambiguous colon prefix", () => {
    expect(draftKey("9e98cc08-b32a-4bde-aac4-df37099801fa")).toBe(
      "jinn:draft:9e98cc08-b32a-4bde-aac4-df37099801fa",
    );
    expect(draftKey("new")).toBe("jinn:draft:new");
  });

  it("returns an empty string for a session with no stored draft", () => {
    expect(readDraft("s1", memStore())).toBe("");
  });

  it("round-trips a draft per session through storage", () => {
    const store = memStore();
    writeDraft("s1", "hello from A", store);
    writeDraft("s2", "hello from B", store);
    expect(readAfterReload("s1", store)).toBe("hello from A");
    expect(readAfterReload("s2", store)).toBe("hello from B");
  });

  it("persists a draft as text plus updatedAt", () => {
    const store = memStore();
    writeDraft("s1", "hello", store);
    const stored = JSON.parse(store.getItem(draftKey("s1")) as string) as Record<string, unknown>;
    expect(stored.text).toBe("hello");
    expect(typeof stored.updatedAt).toBe("number");
  });

  it("removes the key instead of storing empty text", () => {
    const store = memStore();
    writeDraft("s1", "typed then deleted", store);
    writeDraft("s1", "", store);
    expect(store.getItem(draftKey("s1"))).toBe(null);
    expect(readDraft("s1", store)).toBe("");
  });

  it("removes the key instead of storing whitespace-only text", () => {
    const store = memStore();
    writeDraft("s1", "typed then deleted", store);
    writeDraft("s1", "   \n\t ", store);
    expect(store.getItem(draftKey("s1"))).toBe(null);
  });

  it("clearDraft removes only that session's draft", () => {
    const store = memStore();
    writeDraft("s1", "for A", store);
    writeDraft("s2", "for B", store);
    clearDraft("s1", store);
    expect(store.getItem(draftKey("s1"))).toBe(null);
    expect(readAfterReload("s2", store)).toBe("for B");
  });

  it("reads an empty string from malformed JSON", () => {
    const store = memStore({ [draftKey("s1")]: "{not json" });
    expect(readDraft("s1", store)).toBe("");
  });

  it("reads an empty string from a stored value of the wrong shape", () => {
    const store = memStore({
      [draftKey("s1")]: JSON.stringify({ text: 42 }),
      [draftKey("s2")]: JSON.stringify(["nope"]),
      [draftKey("s3")]: JSON.stringify(null),
    });
    expect(readDraft("s1", store)).toBe("");
    expect(readDraft("s2", store)).toBe("");
    expect(readDraft("s3", store)).toBe("");
  });

  it("never propagates a throwing store", () => {
    const store = hostileStore();
    expect(readDraft("s1", store)).toBe("");
    expect(() => writeDraft("s1", "text", store)).not.toThrow();
    expect(() => writeDraft("s1", "", store)).not.toThrow();
    expect(() => clearDraft("s1", store)).not.toThrow();
  });

  it("tolerates a missing store (no localStorage)", () => {
    expect(readDraft("s1", null)).toBe("");
    expect(() => writeDraft("s1", "text", null)).not.toThrow();
    expect(() => clearDraft("s1", null)).not.toThrow();
  });

  it("survives a localStorage getter that throws on access", () => {
    // `defaultStore()` is a default parameter, so it evaluates BEFORE the
    // function body's try/catch. A throwing getter must still not escape.
    withThrowingLocalStorage(() => {
      expect(readDraft("getter")).toBe("");
      expect(() => writeDraft("s41", "text", undefined)).not.toThrow();
      expect(() => clearDraft("s42")).not.toThrow();
    });
  });

  it("caps the table at 50 drafts, evicting the oldest by updatedAt", () => {
    const store = memStore();
    seedDrafts(store, 50);

    writeDraft("fresh", "brand new", store);

    expect(store.length).toBe(50);
    expect(readAfterReload("s1", store)).toBe(""); // oldest evicted
    expect(readAfterReload("s2", store)).toBe("draft 2"); // next-oldest kept
    expect(readAfterReload("s50", store)).toBe("draft 50");
    expect(readAfterReload("fresh", store)).toBe("brand new");
  });

  it("evicts nothing when updating a draft that already exists at cap", () => {
    const store = memStore();
    seedDrafts(store, 50);

    writeDraft("s1", "edited in place", store);

    expect(store.length).toBe(50);
    expect(readAfterReload("s1", store)).toBe("edited in place");
    expect(readAfterReload("s2", store)).toBe("draft 2");
  });

  it("never evicts keys outside the draft namespace", () => {
    const store = memStore({ "jinn-view-mode-s1": "cli" });
    seedDrafts(store, 50);

    writeDraft("fresh", "brand new", store);

    expect(store.getItem("jinn-view-mode-s1")).toBe("cli");
    expect(readAfterReload("fresh", store)).toBe("brand new");
  });

  it("retries a quota-failed write once after evicting the oldest draft", () => {
    const inner = memStore();
    seedDrafts(inner, 3);
    let failNext = true;
    const store: DraftStore = {
      get length() {
        return inner.length;
      },
      getItem: (k) => inner.getItem(k),
      key: (i) => inner.key(i),
      removeItem: (k) => inner.removeItem(k),
      setItem: (k, v) => {
        if (failNext) {
          failNext = false;
          throw new Error("QuotaExceededError");
        }
        inner.setItem(k, v);
      },
    };

    writeDraft("s4", "must survive", store);

    expect(readAfterReload("s4", store)).toBe("must survive");
    expect(readAfterReload("s1", store)).toBe(""); // oldest dropped to make room
    expect(readAfterReload("s2", store)).toBe("draft 2");
  });
});

describe("composer-drafts memory mirror", () => {
  it("reads back a cached draft with no storage at all", () => {
    cacheDraft("cached", "memory only");
    expect(readDraft("cached", null)).toBe("memory only");
  });

  it("prefers the cached draft over a stale stored one", () => {
    const store = memStore({
      [draftKey("cached")]: JSON.stringify({ text: "stale on disk", updatedAt: 1 }),
    });
    cacheDraft("cached", "just typed");
    expect(readDraft("cached", store)).toBe("just typed");
  });

  it("lets an empty cached draft shadow storage that has not caught up", () => {
    // The window right after a send: the composer is already empty but the
    // debounced removal hasn't run, so storage still holds the sent text.
    const store = memStore({
      [draftKey("cached")]: JSON.stringify({ text: "already sent", updatedAt: 1 }),
    });
    cacheDraft("cached", "");
    expect(readDraft("cached", store)).toBe("");
  });

  it("keeps a sent draft unreachable when removal fails but reads still work", () => {
    // A transient removeItem failure leaves the stored payload in place. Without
    // an empty tombstone, readDraft falls through to storage and hands back the
    // message that was already sent.
    const inner = memStore();
    const store: DraftStore = {
      get length() {
        return inner.length;
      },
      getItem: (k) => inner.getItem(k),
      key: (i) => inner.key(i),
      setItem: (k, v) => inner.setItem(k, v),
      removeItem: () => {
        throw new Error("transient removal failure");
      },
    };

    writeDraft("tombstone", "already sent", store);
    writeDraft("tombstone", "", store); // the send empties the composer

    expect(readDraft("tombstone", store)).toBe("");
    // The stale payload really is still on disk — the tombstone is what hides it.
    const stored = JSON.parse(inner.getItem(draftKey("tombstone")) as string) as { text: string };
    expect(stored.text).toBe("already sent");
  });

  it("writeDraft populates the cache as well as storage", () => {
    const store = memStore();
    writeDraft("cached", "both layers", store);
    expect(readDraft("cached", null)).toBe("both layers");
  });

  it("clearDraft drops the cached draft too", () => {
    const store = memStore();
    writeDraft("cached", "to be cleared", store);
    clearDraft("cached", store);
    expect(readDraft("cached", null)).toBe("");
    expect(readDraft("cached", store)).toBe("");
  });

  it("caps the cache at 50 entries, dropping the least recently cached", () => {
    for (let i = 1; i <= 50; i++) cacheDraft(`s${i}`, `cached ${i}`);
    cacheDraft("fresh", "one too many");

    expect(readDraft("s1", null)).toBe(""); // least recently cached dropped
    expect(readDraft("s2", null)).toBe("cached 2");
    expect(readDraft("fresh", null)).toBe("one too many");
  });

  it("re-caching a draft keeps it from being the next eviction", () => {
    for (let i = 1; i <= 50; i++) cacheDraft(`s${i}`, `cached ${i}`);
    cacheDraft("s1", "touched again"); // moves s1 to the newest slot
    cacheDraft("fresh", "one too many");

    expect(readDraft("s1", null)).toBe("touched again");
    expect(readDraft("s2", null)).toBe(""); // s2 is now the oldest
  });
});
