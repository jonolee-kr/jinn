import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readDraft } from "@/lib/composer-drafts"

// Unsent composer text survives leaving a chat: it is mirrored to localStorage
// under the active session's key, restored on return, and removed on send. Each
// session's draft is isolated — text must never cross from one chat into another.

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

const onSend = vi.fn()

function inputFor(sessionId: string | null) {
  return (
    <ChatInput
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

/** Let the debounced write fire. */
function settle() {
  act(() => {
    vi.advanceTimersByTime(PAST_DEBOUNCE_MS)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  onSend.mockClear()
  localStorage.clear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("composer draft persistence", () => {
  it("restores the draft when the composer returns to a session", () => {
    const view = render(inputFor("session-a"))
    type("half-written thought for A")
    settle()

    view.rerender(inputFor("session-b"))
    expect(textarea().value).toBe("")
    type("something else for B")
    settle()

    view.rerender(inputFor("session-a"))
    expect(textarea().value).toBe("half-written thought for A")

    view.rerender(inputFor("session-b"))
    expect(textarea().value).toBe("something else for B")
  })

  it("keeps each session's draft isolated in storage", () => {
    const view = render(inputFor("session-a"))
    type("only for A")
    settle()

    view.rerender(inputFor("session-b"))
    settle()

    expect(readDraft("session-a")).toBe("only for A")
    expect(readDraft("session-b")).toBe("")
  })

  it("never writes the outgoing session's text under the incoming session's key", () => {
    // The switch race: the key changes while a write for the old key is still
    // in flight. The pending text must land under the session it was typed in.
    const view = render(inputFor("session-a"))
    type("typed in A moments before switching")

    view.rerender(inputFor("session-b"))
    settle()

    expect(readDraft("session-b")).toBe("")
    expect(readDraft("session-a")).toBe("typed in A moments before switching")
  })

  it("restores the draft across a page reload", () => {
    const view = render(inputFor("session-a"))
    type("survives a refresh")
    settle()
    view.unmount()

    render(inputFor("session-a"))
    expect(textarea().value).toBe("survives a refresh")
  })

  it("flushes the last keystrokes when the composer unmounts mid-debounce", () => {
    const view = render(inputFor("session-a"))
    type("typed and immediately navigated away")
    view.unmount()

    expect(readDraft("session-a")).toBe("typed and immediately navigated away")
  })

  it("leaves nothing recoverable after a successful send", () => {
    render(inputFor("session-a"))
    type("this one actually gets sent")
    settle()
    expect(readDraft("session-a")).toBe("this one actually gets sent")

    fireEvent.keyDown(textarea(), { key: "Enter" })
    settle()

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(textarea().value).toBe("")
    expect(readDraft("session-a")).toBe("")
    expect(localStorage.getItem("jinn:draft:session-a")).toBe(null)
  })

  it("persists a dictated transcript that bypasses onChange", () => {
    render(inputFor("session-a"))
    speak("dictated words never touch onChange")
    settle()

    expect(textarea().value).toBe("dictated words never touch onChange")
    expect(readDraft("session-a")).toBe("dictated words never touch onChange")
  })

  it("persists a transcript appended to already-typed text", () => {
    render(inputFor("session-a"))
    type("typed part")
    speak("dictated part")
    settle()

    expect(readDraft("session-a")).toBe("typed part dictated part")
  })

  it("persists a not-yet-created chat's draft under the 'new' key", () => {
    const view = render(inputFor(null))
    type("thought before the session exists")
    settle()

    expect(readDraft("new")).toBe("thought before the session exists")

    // Navigating away without sending must keep it recoverable.
    view.unmount()
    render(inputFor(null))
    expect(textarea().value).toBe("thought before the session exists")
  })

  it("does not carry the 'new' draft into a real session id", () => {
    const view = render(inputFor(null))
    type("thought before the session exists")
    settle()

    view.rerender(inputFor("session-a"))
    settle()

    expect(textarea().value).toBe("")
    expect(readDraft("session-a")).toBe("")
  })

  it("leaves no 'new' draft behind once the first message is sent", () => {
    render(inputFor(null))
    type("first message of a brand new chat")
    settle()
    expect(readDraft("new")).toBe("first message of a brand new chat")

    fireEvent.keyDown(textarea(), { key: "Enter" })
    settle()

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(readDraft("new")).toBe("")
    expect(localStorage.getItem("jinn:draft:new")).toBe(null)
  })
})
