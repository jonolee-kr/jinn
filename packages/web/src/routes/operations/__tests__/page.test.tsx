import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { OperationsGraphWire } from "../model"

const getOperationsGraph = vi.fn()

vi.mock("@/lib/api", () => ({
  api: { getOperationsGraph: () => getOperationsGraph() },
}))

// The app shell has its own suite (components/__tests__/page-layout.test.tsx);
// this test is about the /operations route composing correctly.
vi.mock("@/components/page-layout", () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import OperationsPage from "../page"

const GRAPH: OperationsGraphWire = {
  roots: [
    {
      id: "ENG-1",
      kind: "todo",
      title: "Operations dashboard",
      status: "executing",
      assignee: "forge",
      department: "engineering",
      priority: 1,
      updatedAt: "2026-07-26T08:30:00.000Z",
      approvalState: null,
      approvalRequest: null,
      sessionCount: 2,
    },
    {
      id: "operations:unassigned-live",
      kind: "unassigned",
      title: "Unassigned live",
      status: null,
      assignee: null,
      department: null,
      priority: null,
      updatedAt: null,
      approvalState: null,
      approvalRequest: null,
      sessionCount: 1,
    },
  ],
  sessions: [
    {
      id: "sess-lead",
      rootId: "ENG-1",
      parentId: "ENG-1",
      parentSessionId: null,
      workItemId: "ENG-1",
      title: "Implement the dashboard",
      employee: "forge",
      engine: "claude",
      model: "claude-opus-5",
      status: "running",
      lastActivity: "2026-07-26T09:00:00.000Z",
      totalCost: 0.42,
      totalTurns: 7,
    },
    {
      id: "sess-review",
      rootId: "ENG-1",
      parentId: "sess-lead",
      parentSessionId: "sess-lead",
      workItemId: null,
      title: "Review the diff",
      employee: "sentinel",
      engine: "codex",
      model: "gpt-5.6-sol",
      status: "waiting",
      lastActivity: "2026-07-26T09:05:00.000Z",
      totalCost: 0,
      totalTurns: 1,
    },
    {
      id: "sess-solo",
      rootId: "operations:unassigned-live",
      parentId: "operations:unassigned-live",
      parentSessionId: null,
      workItemId: null,
      title: "Write the release note",
      employee: "scribe",
      engine: "claude",
      model: "claude-opus-5",
      status: "running",
      lastActivity: "2026-07-26T09:10:00.000Z",
      totalCost: 0,
      totalTurns: 2,
    },
  ],
  nodeCap: 500,
  truncated: false,
  omitted: 0,
}

/**
 * Query-aware matchMedia stub. The page reads the narrow breakpoint and the
 * canvas reads prefers-reduced-motion, so a blanket `matches` would silently
 * answer both with the same value.
 */
function stubViewport({ narrow = false, reducedMotion = false } = {}) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? reducedMotion : narrow,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  })
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <OperationsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  getOperationsGraph.mockReset()
  stubViewport({ narrow: true })
})

describe("/operations", () => {
  it("renders the Operations heading and a live summary", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Operations")
    expect(await screen.findByText("1 active Todo · 3 live sessions")).toBeTruthy()
  })

  it("groups sessions under their Todo root and the unassigned bucket", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    const todoGroup = await screen.findByRole("region", { name: "Operations dashboard" })
    // The Todo root header is itself a button now (it carries the lifecycle
    // actions), so the group is: root + its two sessions.
    expect(within(todoGroup).getAllByRole("button")).toHaveLength(3)
    expect(within(todoGroup).getByRole("button", { name: /Operations dashboard/ })).toBeTruthy()
    expect(within(todoGroup).getByRole("button", { name: /Implement the dashboard/ })).toBeTruthy()
    expect(within(todoGroup).getByRole("button", { name: /Review the diff/ })).toBeTruthy()

    // The synthetic root has no Todo behind it, so its header stays inert.
    const liveGroup = screen.getByRole("region", { name: "Unassigned live" })
    expect(within(liveGroup).getAllByRole("button")).toHaveLength(1)
    expect(within(liveGroup).getByRole("button", { name: /Write the release note/ })).toBeTruthy()
  })

  it("opens the inspect panel with an Open in Chat link for the selected session", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /Implement the dashboard/ }))

    const panel = screen.getByRole("complementary", {
      name: "Session details: Implement the dashboard",
    })
    expect(panel.textContent).toContain("sess-lead")
    expect(panel.textContent).toContain("claude-opus-5")
    expect(panel.textContent).toContain("$0.4200")

    const link = screen.getByRole("link", { name: /Open in Chat/ })
    expect(link.getAttribute("href")).toBe("/?session=sess-lead")
  })

  it("closes the panel again", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /Review the diff/ }))
    await userEvent.click(screen.getByRole("button", { name: "Close session details" }))

    expect(screen.queryByRole("link", { name: /Open in Chat/ })).toBeNull()
  })

  it("shows the empty state when nothing is active", async () => {
    getOperationsGraph.mockResolvedValue({
      roots: [],
      sessions: [],
      nodeCap: 500,
      truncated: false,
      omitted: 0,
    })

    renderPage()

    expect(await screen.findByText("Nothing running")).toBeTruthy()
  })

  it("reports the truncation the gateway declared", async () => {
    getOperationsGraph.mockResolvedValue({ ...GRAPH, truncated: true, omitted: 12 })

    renderPage()

    expect(await screen.findByRole("status")).toBeTruthy()
    expect(screen.getByRole("status").textContent).toBe(
      "Showing the first 500 nodes — 12 hidden.",
    )
  })

  it("surfaces a load failure with a retry", async () => {
    getOperationsGraph.mockRejectedValue(new Error("gateway offline"))

    renderPage()

    expect(await screen.findByText(/Failed to load operations: gateway offline/)).toBeTruthy()
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy()
  })

  it("renders the real xyflow canvas on a wide viewport, not the list", async () => {
    stubViewport({ narrow: false })
    getOperationsGraph.mockResolvedValue(GRAPH)

    const { container } = renderPage()

    // Assert the lazy canvas actually mounted — absence of the list proves
    // nothing on its own (a failed import would look identical).
    await waitFor(() => expect(container.querySelector(".react-flow")).toBeTruthy())
    for (const id of ["sess-lead", "sess-review", "sess-solo", "ENG-1"]) {
      expect(container.querySelector(`[data-id="${id}"]`)).toBeTruthy()
    }
    expect(screen.queryByRole("region", { name: "Operations dashboard" })).toBeNull()
  })
})

/**
 * The round-2 accessibility blocker: xyflow selection only set React state, and
 * the panel mounts after the whole canvas in DOM order — so a keyboard user had
 * to tab past every remaining node (up to the 500-node cap) to reach "Open in
 * Chat". These exercise the real path rather than asserting node metadata.
 */
describe("/operations keyboard path to Open in Chat", () => {
  async function canvasNode(container: HTMLElement, id: string): Promise<HTMLElement> {
    await waitFor(() => expect(container.querySelector(`[data-id="${id}"]`)).toBeTruthy())
    return container.querySelector(`[data-id="${id}"]`) as HTMLElement
  }

  it("moves focus into the panel when a canvas node is selected by keyboard", async () => {
    stubViewport({ narrow: false })
    getOperationsGraph.mockResolvedValue(GRAPH)

    const { container } = renderPage()
    const node = await canvasNode(container, "sess-lead")

    expect(node.tabIndex).toBe(0)
    node.focus()
    expect(document.activeElement).toBe(node)

    await userEvent.keyboard("{Enter}")

    const panel = await screen.findByRole("complementary", {
      name: "Session details: Implement the dashboard",
    })
    // The fix: focus is INSIDE the panel, so the next Tab reaches its controls
    // instead of the remaining canvas nodes.
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true))

    const link = screen.getByRole("link", { name: /Open in Chat/ })
    expect(link.getAttribute("href")).toBe("/?session=sess-lead")

    // Reachable by tabbing forward from the panel — the acceptance-critical step.
    await userEvent.tab()
    await userEvent.tab()
    expect(document.activeElement).toBe(link)
  })

  it("returns focus to the originating canvas node on Escape", async () => {
    stubViewport({ narrow: false })
    getOperationsGraph.mockResolvedValue(GRAPH)

    const { container } = renderPage()
    const node = await canvasNode(container, "sess-lead")
    node.focus()
    await userEvent.keyboard("{Enter}")
    await screen.findByRole("complementary", { name: /Session details/ })

    await userEvent.keyboard("{Escape}")

    await waitFor(() => expect(screen.queryByRole("link", { name: /Open in Chat/ })).toBeNull())
    expect(document.activeElement).toBe(node)
  })

  it("moves and returns focus the same way on the narrow list surface", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    const row = await screen.findByRole("button", { name: /Implement the dashboard/ })
    row.focus()
    await userEvent.keyboard("{Enter}")

    const panel = await screen.findByRole("complementary", { name: /Session details/ })
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true))

    await userEvent.click(screen.getByRole("button", { name: "Close session details" }))
    await waitFor(() => expect(document.activeElement).toBe(row))
  })
})

/**
 * The short id is DISPLAY TEXT ONLY. A truncated id leaking into navigation
 * produces a link that looks correct and silently opens nothing — the kind of
 * bug that survives review because the UI still reads fine. These lock the full
 * opaque id into every functional path while the label stays shortened.
 */
describe("/operations short label vs. full session id", () => {
  const FULL_ID = "82d503da-d1f4-4ebb-ac4b-479054af0598"
  const SHORT_LABEL = "forge · 82d503da"

  const UNTITLED_GRAPH: OperationsGraphWire = {
    roots: [{ ...GRAPH.roots[0], sessionCount: 1 }],
    sessions: [{
      id: FULL_ID,
      rootId: "ENG-1",
      parentId: "ENG-1",
      parentSessionId: null,
      workItemId: "ENG-1",
      title: null,
      employee: "forge",
      engine: "claude",
      model: "claude-opus-5",
      status: "running",
      lastActivity: "2026-07-26T09:00:00.000Z",
      totalCost: 0,
      totalTurns: 1,
    }],
    nodeCap: 500,
    truncated: false,
    omitted: 0,
  }

  it("shows the shortened label but links Open in Chat to the FULL id", async () => {
    getOperationsGraph.mockResolvedValue(UNTITLED_GRAPH)

    renderPage()

    const row = await screen.findByRole("button", { name: new RegExp(SHORT_LABEL) })
    // The row really is displaying the short form, not the raw UUID.
    expect(row.textContent).toContain(SHORT_LABEL)
    expect(row.textContent).not.toContain(FULL_ID)

    await userEvent.click(row)

    const link = screen.getByRole("link", { name: /Open in Chat/ })
    expect(link.getAttribute("href")).toBe(`/?session=${FULL_ID}`)
    // Belt and braces: the truncated form must never be the whole id in the href.
    expect(link.getAttribute("href")).not.toBe("/?session=82d503da")
  })

  it("keeps the full id in the detail panel's metadata", async () => {
    getOperationsGraph.mockResolvedValue(UNTITLED_GRAPH)

    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: new RegExp(SHORT_LABEL) }))

    const panel = screen.getByRole("complementary", { name: `Session details: ${SHORT_LABEL}` })
    expect(panel.textContent).toContain(FULL_ID)
  })

  it("keeps the full id as the canvas node identity", async () => {
    stubViewport({ narrow: false })
    getOperationsGraph.mockResolvedValue(UNTITLED_GRAPH)

    const { container } = renderPage()

    await waitFor(() => expect(container.querySelector(".react-flow")).toBeTruthy())
    // Node identity, edge resolution and selection all key off this attribute.
    expect(container.querySelector(`[data-id="${FULL_ID}"]`)).toBeTruthy()
    expect(container.querySelector('[data-id="82d503da"]')).toBeNull()

    const node = container.querySelector(`[data-id="${FULL_ID}"]`) as HTMLElement
    expect(node.getAttribute("aria-label")).toBe(`${SHORT_LABEL} — Running`)
  })
})

/**
 * Root/Todo nodes carry the Todo lifecycle actions, so they must be reachable.
 * They were inert by design, and that design instruction is what made clicking
 * the visually dominant Todo card do nothing.
 *
 * ⚠️ Canvas POINTER behaviour is NOT asserted here and must not be added —
 * jsdom cannot run it (d3-zoom throws on mousedown, so the pane's pointer layer
 * never executes). The list path below is real; canvas pointer is live-QA only.
 */
describe("/operations Todo root nodes", () => {
  it("opens the Todo panel from the narrow list, not the session panel", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /Operations dashboard/ }))

    const panel = screen.getByRole("complementary", { name: /Todo details/ })
    expect(panel.textContent).toContain("Operations dashboard")
    expect(screen.getByTestId("operations-open-in-todos").getAttribute("href")).toBe("/todos/ENG-1")
    expect(screen.queryByRole("link", { name: /Open in Chat/ })).toBeNull()
  })

  it("is keyboard reachable and opens on Enter", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    const rootButton = await screen.findByRole("button", { name: /Operations dashboard/ })
    rootButton.focus()
    expect(document.activeElement).toBe(rootButton)

    await userEvent.keyboard("{Enter}")

    const panel = await screen.findByRole("complementary", { name: /Todo details/ })
    await waitFor(() => expect(panel.contains(document.activeElement)).toBe(true))
  })

  it("returns focus to the root on close", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    const rootButton = await screen.findByRole("button", { name: /Operations dashboard/ })
    rootButton.focus()
    await userEvent.keyboard("{Enter}")
    await screen.findByRole("complementary", { name: /Todo details/ })

    await userEvent.click(screen.getByRole("button", { name: "Close Todo details" }))

    await waitFor(() => expect(document.activeElement).toBe(rootButton))
  })

  it("leaves the synthetic Unassigned live root inert", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    const liveGroup = await screen.findByRole("region", { name: "Unassigned live" })
    // Only its session row is a button; the header itself is not actionable.
    expect(within(liveGroup).getAllByRole("button")).toHaveLength(1)
    expect(within(liveGroup).queryByRole("button", { name: /Unassigned live/ })).toBeNull()
  })

  it("opens a Todo root AFTER a session was opened and closed", async () => {
    // ENG-1 regression: root activation used to be reachable only through a
    // selection-set CHANGE, so it was tested from a clean state and passed.
    // The failure was a sequence — a prior session interaction first. Only the
    // list path can be driven end-to-end here; the canvas equivalent is the
    // wiring test in canvas.test.tsx plus live QA.
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /Implement the dashboard/ }))
    expect(screen.getByRole("complementary", { name: /Session details/ })).toBeTruthy()

    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull())

    await userEvent.click(screen.getByRole("button", { name: /Operations dashboard/ }))

    const panel = await screen.findByRole("complementary", { name: /Todo details/ })
    expect(panel.textContent).toContain("Operations dashboard")
    expect(screen.queryByRole("complementary", { name: /Session details/ })).toBeNull()
  })

  it("survives repeating the open/close cycle on the same root", async () => {
    // The dead state is "already selected but panel closed". Re-activating the
    // same node has to work every time, not just the first.
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    const root = await screen.findByRole("button", { name: /Operations dashboard/ })

    for (let i = 0; i < 3; i++) {
      await userEvent.click(root)
      await screen.findByRole("complementary", { name: /Todo details/ })
      await userEvent.keyboard("{Escape}")
      await waitFor(() => expect(screen.queryByRole("complementary")).toBeNull())
    }
  })

  it("switches from a session panel to a Todo panel", async () => {
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /Implement the dashboard/ }))
    expect(screen.getByRole("complementary", { name: /Session details/ })).toBeTruthy()

    await userEvent.click(screen.getByRole("button", { name: /Operations dashboard/ }))

    expect(screen.getByRole("complementary", { name: /Todo details/ })).toBeTruthy()
    expect(screen.queryByRole("complementary", { name: /Session details/ })).toBeNull()
  })
})
