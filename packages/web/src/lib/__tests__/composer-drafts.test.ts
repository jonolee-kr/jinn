import { describe, it, expect } from "vitest";
import { clearDraft, draftKey, readDraft, writeDraft, type DraftStore } from "../composer-drafts";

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

/** Fill `store` with `count` drafts whose `updatedAt` ascends from 1 (oldest first). */
function seedDrafts(store: DraftStore, count: number): void {
  for (let i = 1; i <= count; i++) {
    store.setItem(draftKey(`s${i}`), JSON.stringify({ text: `draft ${i}`, updatedAt: i }));
  }
}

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

  it("round-trips a draft per session", () => {
    const store = memStore();
    writeDraft("s1", "hello from A", store);
    writeDraft("s2", "hello from B", store);
    expect(readDraft("s1", store)).toBe("hello from A");
    expect(readDraft("s2", store)).toBe("hello from B");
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
    expect(readDraft("s2", store)).toBe("for B");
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

  it("caps the table at 50 drafts, evicting the oldest by updatedAt", () => {
    const store = memStore();
    seedDrafts(store, 50);

    writeDraft("fresh", "brand new", store);

    expect(store.length).toBe(50);
    expect(readDraft("s1", store)).toBe(""); // oldest evicted
    expect(readDraft("s2", store)).toBe("draft 2"); // next-oldest kept
    expect(readDraft("s50", store)).toBe("draft 50");
    expect(readDraft("fresh", store)).toBe("brand new");
  });

  it("evicts nothing when updating a draft that already exists at cap", () => {
    const store = memStore();
    seedDrafts(store, 50);

    writeDraft("s1", "edited in place", store);

    expect(store.length).toBe(50);
    expect(readDraft("s1", store)).toBe("edited in place");
    expect(readDraft("s2", store)).toBe("draft 2");
  });

  it("never evicts keys outside the draft namespace", () => {
    const store = memStore({ "jinn-view-mode-s1": "cli" });
    seedDrafts(store, 50);

    writeDraft("fresh", "brand new", store);

    expect(store.getItem("jinn-view-mode-s1")).toBe("cli");
    expect(readDraft("fresh", store)).toBe("brand new");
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

    expect(readDraft("s4", store)).toBe("must survive");
    expect(readDraft("s1", store)).toBe(""); // oldest dropped to make room
    expect(readDraft("s2", store)).toBe("draft 2");
  });
});
