import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NEW_SESSION_DRAFT_KEY, clearDraft, readDraft } from "@/lib/composer-drafts"

// Unsent composer text survives leaving a chat: it is mirrored under the active
// session's key, restored on return, and removed on send. Each session's draft is
// isolated — text must never cross from one chat into another.
//
// These specs REMOUNT (changing `key`) rather than re-rendering in place, because
// that is the only thing production does: ChatPane is keyed by session id
// (routes/chat/page.tsx), so the composer is torn down on every switch.

const hoisted = vi.hoisted(() => ({
  // Captured second arg of useStt(events, onTranscript) — the transcript choke
  // point production uses. Dictated text is set programmatically and NEVER
  // passes through onChange, so persistence has to be driven off `value`.
  landTranscript: null as null | ((text: string) => void),
  // Stable references: fresh objects each render would retrigger the org/skills
  // effects and loop the component.
  orgData: { employees: [] as unknown[] },
  skillsData: [] as unknown[],
  refetchSkills: () => {},
}))

vi.mock("@/hooks/use-employees", () => ({
  useOrg: () => ({ data: hoisted.orgData }),
}))

vi.mock("@/hooks/use-skills", () => ({
  useSkills: () => ({ data: hoisted.skillsData, refetch: hoisted.refetchSkills }),
}))

vi.mock("@/hooks/use-stt", () => ({
  useStt: (_events: unknown, onTranscript: (text: string) => void) => {
    hoisted.landTranscript = onTranscript
    return {
      state: "idle",
      available: true,
      error: null,
      analyser: null,
      languages: ["en"],
      selectedLanguage: "en",
      downloadProgress: null,
      cycleLanguage: vi.fn(),
      handleMicClick: vi.fn(),
      startRecording: vi.fn(),
      stopRecording: vi.fn(async () => null),
      cancelRecording: vi.fn(),
      startDownload: vi.fn(),
      dismissDownload: vi.fn(),
      dismissError: vi.fn(),
    }
  },
}))

import { ChatInput } from "../chat-input"

/** Comfortably past the composer's debounce window. */
const PAST_DEBOUNCE_MS = 500

const SESSION_A = "session-a"
const SESSION_B = "session-b"

const onSend = vi.fn()

/**
 * The composer as ChatPane mounts it. `mountKey` mirrors ChatPane's own `key`,
 * which is the session id for a live chat and a `__new__:<employee>` token
 * before one exists — two different keys, one shared 'new' draft.
 */
function inputFor(sessionId: string | null, mountKey = sessionId ?? "__new__:") {
  return (
    <ChatInput
      key={mountKey}
      sessionId={sessionId}
      disabled={false}
      loading={false}
      onSend={onSend}
      onNewSession={vi.fn()}
      onStatusRequest={vi.fn()}
      events={[]}
    />
  )
}

function textarea(): HTMLTextAreaElement {
  return screen.getByPlaceholderText("Type a message...") as HTMLTextAreaElement
}

function type(text: string) {
  fireEvent.change(textarea(), { target: { value: text } })
}

/** Land a dictated fragment through the STT transcript choke point. */
function speak(text: string) {
  act(() => {
    hoisted.landTranscript?.(text)
  })
}

/** Let the debounced storage write fire. */
function settle() {
  act(() => {
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS)
  })
}

/**
 * Run `body` with a global `localStorage` whose getter throws — sandboxed
 * iframes and blocked third-party storage behave this way.
 */
function withThrowingLocalStorage(body: () => void): void {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError: storage is disabled")
    },
  })
  try {
    body()
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  onSend.mockClear()
  localStorage.clear()
  // The memory mirror outlives the component by design; reset the keys in play.
  for (const key of [SESSION_A, SESSION_B, NEW_SESSION_DRAFT_KEY]) clearDraft(key)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("composer draft persistence", () => {
  it("restores the draft when the composer returns to a session", () => {
    const view = render(inputFor(SESSION_A))
    type("half-written thought for A")
    settle()

    view.rerender(inputFor(SESSION_B))
    expect(textarea().value).toBe("")
    type("something else for B")
    settle()

    view.rerender(inputFor(SESSION_A))
    expect(textarea().value).toBe("half-written thought for A")

    view.rerender(inputFor(SESSION_B))
    expect(textarea().value).toBe("something else for B")
  })

  it("keeps each session's draft isolated in storage", () => {
    const view = render(inputFor(SESSION_A))
    type("only for A")
    settle()

    view.rerender(inputFor(SESSION_B))
    settle()

    expect(readDraft(SESSION_A)).toBe("only for A")
    expect(readDraft(SESSION_B)).toBe("")
  })

  it("never writes the outgoing session's text under the incoming session's key", () => {
    // The switch race: the composer is torn down while a write for the old
    // session is still in flight. It must land under the session it was typed in.
    const view = render(inputFor(SESSION_A))
    type("typed in A moments before switching")

    view.rerender(inputFor(SESSION_B))
    settle()

    expect(readDraft(SESSION_B)).toBe("")
    expect(readDraft(SESSION_A)).toBe("typed in A moments before switching")
  })

  it("restores the draft across a page reload", () => {
    const view = render(inputFor(SESSION_A))
    type("survives a refresh")
    settle()
    view.unmount()

    render(inputFor(SESSION_A))
    expect(textarea().value).toBe("survives a refresh")
  })

  it("flushes the last keystrokes when the composer unmounts mid-debounce", () => {
    const view = render(inputFor(SESSION_A))
    type("typed and immediately navigated away")
    view.unmount()

    expect(readDraft(SESSION_A)).toBe("typed and immediately navigated away")
  })

  it("restores a draft across a remount that keeps the same draft key", () => {
    // Picking an employee for a not-yet-created chat changes ChatPane's `key`
    // while sessionId stays null, so the composer remounts on the SAME 'new'
    // draft. The incoming instance reads during render — before the outgoing
    // one's cleanup can flush — so storage alone is too slow here.
    const view = render(inputFor(null, "__new__:"))
    type("typed before picking an employee")

    view.rerender(inputFor(null, "__new__:forge"))

    expect(textarea().value).toBe("typed before picking an employee")
  })

  it("mounts without crashing when the localStorage getter throws", () => {
    withThrowingLocalStorage(() => {
      expect(() => render(inputFor(SESSION_A))).not.toThrow()
      expect(textarea().value).toBe("")
      expect(() => type("typed with storage disabled")).not.toThrow()
      expect(() => settle()).not.toThrow()
    })
  })

  it("leaves nothing recoverable after a successful send", () => {
    render(inputFor(SESSION_A))
    type("this one actually gets sent")
    settle()
    expect(readDraft(SESSION_A)).toBe("this one actually gets sent")

    fireEvent.keyDown(textarea(), { key: "Enter" })
    settle()

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(textarea().value).toBe("")
    expect(readDraft(SESSION_A)).toBe("")
    expect(localStorage.getItem("jinn:draft:session-a")).toBe(null)
  })

  it("persists a dictated transcript that bypasses onChange", () => {
    render(inputFor(SESSION_A))
    speak("dictated words never touch onChange")
    settle()

    expect(textarea().value).toBe("dictated words never touch onChange")
    expect(readDraft(SESSION_A)).toBe("dictated words never touch onChange")
  })

  it("persists a transcript appended to already-typed text", () => {
    render(inputFor(SESSION_A))
    type("typed part")
    speak("dictated part")
    settle()

    expect(readDraft(SESSION_A)).toBe("typed part dictated part")
  })

  it("persists a not-yet-created chat's draft under the 'new' key", () => {
    const view = render(inputFor(null))
    type("thought before the session exists")
    settle()

    expect(readDraft(NEW_SESSION_DRAFT_KEY)).toBe("thought before the session exists")

    // Navigating away without sending must keep it recoverable.
    view.unmount()
    render(inputFor(null))
    expect(textarea().value).toBe("thought before the session exists")
  })

  it("does not carry the 'new' draft into a real session id", () => {
    const view = render(inputFor(null))
    type("thought before the session exists")
    settle()

    view.rerender(inputFor(SESSION_A))
    settle()

    expect(textarea().value).toBe("")
    expect(readDraft(SESSION_A)).toBe("")
  })

  it("leaves no 'new' draft behind once the first message is sent", () => {
    render(inputFor(null))
    type("first message of a brand new chat")
    settle()
    expect(readDraft(NEW_SESSION_DRAFT_KEY)).toBe("first message of a brand new chat")

    fireEvent.keyDown(textarea(), { key: "Enter" })
    settle()

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(readDraft(NEW_SESSION_DRAFT_KEY)).toBe("")
    expect(localStorage.getItem("jinn:draft:new")).toBe(null)
  })
})
