import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { WorkItemCompactWire, WorkItemListWire, WorkItemStatusWire } from "@/lib/api"
import TodoBoardPage from "../board/board-page"
import { boardScopeParams } from "../board/use-board"
import { clearBoardScrollCache } from "../board/board-route"

/**
 * The "My requests" board filters literally on `createdBy: "operator"`. Every
 * Todo in a normal Jinn ledger is authored by a session or by delegation, so
 * this board is legitimately empty — and when it was the default landing board
 * an empty Kanban read as "Todos is broken".
 *
 * These render the REAL board page (only the API and the app shell are stubbed)
 * so the empty state, its wording and its link are exercised as shipped.
 */

vi.mock("@/components/page-layout", () => ({
  PageLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock("@/routes/settings-provider", () => ({
  useSettings: () => ({ settings: { employeeOverrides: {} } }),
}))

const listWorkItems = vi.fn()
const getWorkItemTree = vi.fn()
const getWorkItem = vi.fn()
const getDepartments = vi.fn()
const getOrg = vi.fn()

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      listWorkItems: (...args: unknown[]) => listWorkItems(...args),
      getWorkItemTree: (...args: unknown[]) => getWorkItemTree(...args),
      getWorkItem: (...args: unknown[]) => getWorkItem(...args),
      getDepartments: (...args: unknown[]) => getDepartments(...args),
      getOrg: (...args: unknown[]) => getOrg(...args),
      setWorkItemStatus: vi.fn(),
      updateWorkItem: vi.fn(),
      createWorkItem: vi.fn(),
      assignWorkItem: vi.fn(),
      decideWorkItemApproval: vi.fn(),
      escalateWorkItemApproval: vi.fn(),
    },
  }
})

function compact(id: string, status: WorkItemStatusWire): WorkItemCompactWire {
  return {
    id,
    status,
    version: 3,
    title: `Item ${id}`,
    assignee: null,
    department: "engineering",
    source: "session",
    sourceRef: null,
    approvalState: null,
    approvalRequest: null,
    approvalRef: null,
    approvalTarget: null,
    approvalEscalatedAt: null,
    createdBy: "system",
    parentId: null,
    rootId: id,
    depth: 0,
    dueAt: null,
    labels: [],
    blocked: false,
    updatedAt: "2026-07-26T08:00:00.000Z",
    rank: null,
  }
}

/** Mirrors the live ledger: nothing was created directly by the operator. */
let everythingRows: Partial<Record<WorkItemStatusWire, WorkItemCompactWire[]>> = {}

function listResponse(params: { status?: WorkItemStatusWire; createdBy?: string }): WorkItemListWire {
  const status = params.status!
  // The `my` board sends createdBy=operator and the real ledger has no matches.
  const items = params.createdBy === "operator" ? [] : everythingRows[status] ?? []
  return { workItems: items, total: items.length, totals: { [status]: items.length }, nextOffset: null }
}

function LocationProbe() {
  const location = useLocation()
  return <span data-testid="location">{location.pathname}</span>
}

function renderBoard(path: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/todos/b/:board" element={<TodoBoardPage />} />
        </Routes>
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  clearBoardScrollCache()
  everythingRows = {
    backlog: [compact("JSL-12", "backlog")],
    executing: [compact("ENG-4", "executing")],
    in_review: [compact("ENG-1", "in_review")],
    done: [compact("JSL-22", "done")],
  }
  listWorkItems.mockImplementation((params: Record<string, unknown>) =>
    Promise.resolve(listResponse(params as { status?: WorkItemStatusWire; createdBy?: string })),
  )
  // Enrichment lookups are not what these tests are about; mirror the existing
  // board-page harness and let them 404 harmlessly.
  getWorkItem.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }))
  getWorkItemTree.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }))
  getDepartments.mockResolvedValue([])
  getOrg.mockResolvedValue({ employees: [], departments: [], hierarchy: { root: null, sorted: [], warnings: [] } })
})

describe("My requests board scope", () => {
  it("still filters literally on createdBy=operator — semantics unchanged", () => {
    expect(boardScopeParams({ kind: "my" })).toEqual({ createdBy: "operator", rootsOnly: true })
  })

  it("does not scope Everything by creator", () => {
    expect(boardScopeParams({ kind: "everything" })).toEqual({ rootsOnly: true })
  })
})

describe("My requests empty state", () => {
  it("names the operator-created scope instead of showing a silent empty board", async () => {
    renderBoard("/todos/b/my")

    const card = await screen.findByTestId("board-my-empty")
    expect(card.textContent).toContain("No direct requests yet.")
    // It must explain WHOSE Todos this board holds, and where the rest are.
    expect(card.textContent).toContain("only Todos you created yourself")
    expect(card.textContent).toContain("Everything")
  })

  it("offers a one-action link to Everything that actually navigates", async () => {
    renderBoard("/todos/b/my")

    const link = await screen.findByTestId("board-my-empty-everything")
    expect(link.getAttribute("href")).toBe("/todos/b/everything")

    await userEvent.click(link)

    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/todos/b/everything"),
    )
  })

  it("renders the real ledger cards once on Everything", async () => {
    renderBoard("/todos/b/everything")

    await waitFor(() => expect(screen.queryByTestId("board-my-empty")).toBeNull())
    for (const id of ["JSL-12", "ENG-4", "ENG-1"]) {
      expect(await screen.findByText(`Item ${id}`)).toBeTruthy()
    }
  })

  it("does not show the my-empty card on a board that has cards", async () => {
    renderBoard("/todos/b/everything")

    await screen.findByText("Item ENG-1")
    expect(screen.queryByTestId("board-my-empty")).toBeNull()
  })

  it("does not hijack the filtered-empty state", async () => {
    // A filter is set, so the operator needs "clear filters", not the scope
    // explainer — otherwise the empty state would mislead about the cause.
    renderBoard("/todos/b/my?q=nothing-matches")

    await waitFor(() => expect(screen.queryByTestId("board-skeleton")).toBeNull())
    expect(screen.queryByTestId("board-my-empty")).toBeNull()
    expect(screen.getByTestId("board-filtered-empty")).toBeTruthy()
  })
})
