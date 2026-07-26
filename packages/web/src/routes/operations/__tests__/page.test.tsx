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
      promptExcerpt: "Implement the Operations dashboard",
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
      promptExcerpt: null,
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
      promptExcerpt: null,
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

/** Force the narrow surface so the list (not the xyflow canvas) renders. */
function stubNarrowViewport(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches,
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
  stubNarrowViewport(true)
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
    expect(within(todoGroup).getAllByRole("button")).toHaveLength(2)
    expect(within(todoGroup).getByRole("button", { name: /Implement the dashboard/ })).toBeTruthy()
    expect(within(todoGroup).getByRole("button", { name: /Review the diff/ })).toBeTruthy()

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

  it("loads the canvas instead of the list on a wide viewport", async () => {
    stubNarrowViewport(false)
    getOperationsGraph.mockResolvedValue(GRAPH)

    renderPage()

    await waitFor(() => expect(screen.queryByText("Loading operations…")).toBeNull())
    expect(screen.queryByRole("region", { name: "Operations dashboard" })).toBeNull()
  })
})
