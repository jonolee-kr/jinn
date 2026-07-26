import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { OperationsGraphWire } from "../model"

/**
 * ENG-1 — the detail panel must OPEN and STAY OPEN. The shipped bug opened it
 * and closed it inside the same interaction, so "does it open" is not enough;
 * every case here asserts it survives a settle.
 *
 * SCOPE — deliberately limited to what jsdom can honestly validate:
 *   • the narrow/list surface, which never touches xyflow at all
 *   • canvas KEYBOARD activation, which runs through xyflow's own onKeyDown
 *
 * ⚠️ There is NO canvas pointer-click test here, and none should be added.
 * jsdom cannot validate that path: d3-zoom throws on mousedown, so the pane's
 * pointer layer never runs and a synthetic click reaches the node unimpeded —
 * it passes whether the code is correct or broken. An earlier version of this
 * file had exactly that test, and it reported success without ever exercising
 * the pane layer it claimed to cover. Pointer acceptance is live-browser QA by
 * a non-producer.
 */

const getOperationsGraph = vi.fn()

vi.mock("@/lib/api", () => ({
  api: { getOperationsGraph: () => getOperationsGraph() },
}))

vi.mock("@/components/page-layout", () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import OperationsPage from "../page"

const GRAPH: OperationsGraphWire = {
  roots: [{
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
  }],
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
  ],
  nodeCap: 500,
  truncated: false,
  omitted: 0,
}

function stubViewport({ narrow = false } = {}) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? false : narrow,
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

const panel = () => screen.queryByRole("complementary", { name: /Session details/ })
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))

beforeEach(() => {
  getOperationsGraph.mockReset()
  getOperationsGraph.mockResolvedValue(GRAPH)
  stubViewport({ narrow: true })
})

describe("narrow/list surface — no xyflow involved", () => {
  it("opens the panel on click and keeps it open", async () => {
    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /Implement the dashboard/ }))

    expect(panel()).toBeTruthy()
    await settle()
    expect(panel()).toBeTruthy()
    expect(screen.getByRole("link", { name: /Open in Chat/ }).getAttribute("href"))
      .toBe("/?session=sess-lead")
  })

  it("switches the panel to a second session", async () => {
    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /Implement the dashboard/ }))
    await userEvent.click(screen.getByRole("button", { name: /Review the diff/ }))

    await waitFor(() =>
      expect(screen.getByRole("link", { name: /Open in Chat/ }).getAttribute("href"))
        .toBe("/?session=sess-review"),
    )
    await settle()
    expect(panel()).toBeTruthy()
  })

  it("survives a background refetch that replaces the payload", async () => {
    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /Implement the dashboard/ }))
    await waitFor(() => expect(panel()).toBeTruthy())

    // A refetch hands the page a new object identity for the same content.
    getOperationsGraph.mockResolvedValue({ ...GRAPH })
    await settle()

    expect(panel()).toBeTruthy()
  })

  it("closes ONLY on the explicit Close button", async () => {
    renderPage()

    await userEvent.click(await screen.findByRole("button", { name: /Implement the dashboard/ }))
    await waitFor(() => expect(panel()).toBeTruthy())

    await userEvent.click(screen.getByRole("button", { name: "Close session details" }))

    await waitFor(() => expect(panel()).toBeNull())
  })
})

describe("canvas keyboard activation — xyflow's own onKeyDown", () => {
  it("opens the panel on Enter and keeps it open", async () => {
    stubViewport({ narrow: false })
    const { container } = renderPage()

    await waitFor(() => expect(container.querySelector('[data-id="sess-lead"]')).toBeTruthy())
    const node = container.querySelector('[data-id="sess-lead"]') as HTMLElement

    node.focus()
    await userEvent.keyboard("{Enter}")

    await waitFor(() => expect(panel()).toBeTruthy())
    await settle()
    expect(panel()).toBeTruthy()
  })
})
