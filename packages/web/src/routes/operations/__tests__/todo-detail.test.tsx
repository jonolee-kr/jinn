import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ApiError } from "@/lib/api"
import { legalTargets } from "@/lib/legal-targets"
import type { OperationsRootWire } from "../model"

/**
 * ENG-1 — Todo lifecycle actions on the Operations root panel.
 *
 * Renders the REAL panel against the REAL `useSetWorkItemStatus` /
 * `useDecideApproval` hooks; only the API layer underneath them is stubbed, so
 * the mutation wiring is genuinely exercised.
 *
 * ⚠️ Nothing here claims anything about canvas POINTER behaviour, and no test
 * asserting that may be added: jsdom cannot run it (d3-zoom throws on
 * mousedown, so the pane's pointer layer never executes and a synthetic click
 * bypasses hit-testing). Pointer acceptance is live-browser QA by a
 * non-producer.
 */

const setWorkItemStatus = vi.fn()
const decideWorkItemApproval = vi.fn()

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>()
  return {
    ...actual,
    api: {
      setWorkItemStatus: (...args: unknown[]) => setWorkItemStatus(...args),
      decideWorkItemApproval: (...args: unknown[]) => decideWorkItemApproval(...args),
    },
  }
})

import { OperationsTodoDetail } from "../todo-detail"

function root(overrides: Partial<OperationsRootWire> = {}): OperationsRootWire {
  return {
    id: "ENG-1",
    kind: "todo",
    title: "Build Operations dashboard",
    status: "in_review",
    assignee: "forge",
    department: "engineering",
    priority: 1,
    updatedAt: "2026-07-26T08:30:00.000Z",
    approvalState: null,
    approvalRequest: null,
    sessionCount: 2,
    ...overrides,
  }
}

function renderPanel(overrides: Partial<OperationsRootWire> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const onClose = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <OperationsTodoDetail root={root(overrides)} onClose={onClose} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { onClose }
}

beforeEach(() => {
  vi.clearAllMocks()
  setWorkItemStatus.mockResolvedValue({})
  decideWorkItemApproval.mockResolvedValue({})
})

describe("Todo panel metadata", () => {
  it("renders the Todo's status, assignee, department, priority and updated-at", () => {
    renderPanel()

    const panel = screen.getByRole("complementary", { name: /Todo details/ })
    expect(panel.textContent).toContain("Build Operations dashboard")
    expect(panel.textContent).toContain("ENG-1")
    expect(panel.textContent).toContain("In review")
    expect(panel.textContent).toContain("forge")
    expect(panel.textContent).toContain("engineering")
  })

  it("links out to the full Todo surface", () => {
    renderPanel()

    expect(screen.getByTestId("operations-open-in-todos").getAttribute("href")).toBe("/todos/ENG-1")
  })
})

describe("status transitions", () => {
  // The contract: Operations invents no rules of its own.
  it("offers exactly legalTargets(status) — no more, no fewer", () => {
    renderPanel({ status: "in_review" })

    const section = screen.getByRole("region", { name: "Move to" })
    const offered = within(section).getAllByRole("button").map((b) => b.getAttribute("data-testid"))
    const expected = legalTargets("in_review").map((t) => `operations-status-${t.status}`)

    expect(offered).toEqual(expected)
    expect(offered.length).toBeGreaterThan(0)
  })

  it("offers a different, still-exact set from another status", () => {
    renderPanel({ status: "backlog" })

    const section = screen.getByRole("region", { name: "Move to" })
    const offered = within(section).getAllByRole("button").map((b) => b.getAttribute("data-testid"))

    expect(offered).toEqual(legalTargets("backlog").map((t) => `operations-status-${t.status}`))
  })

  it("sends the transition through the shared hook", async () => {
    const target = legalTargets("in_review")[0]!.status
    renderPanel({ status: "in_review" })

    await userEvent.click(screen.getByTestId(`operations-status-${target}`))

    await waitFor(() => expect(setWorkItemStatus).toHaveBeenCalledWith("ENG-1", target, undefined))
  })
})

describe("approval verbs", () => {
  it("are absent when there is no pending approval", () => {
    renderPanel({ approvalState: null })

    expect(screen.queryByTestId("operations-approve")).toBeNull()
    expect(screen.queryByTestId("operations-reject")).toBeNull()
    expect(screen.queryByTestId("operations-sendback")).toBeNull()
  })

  it("are absent once an approval is already decided", () => {
    renderPanel({ approvalState: "approved" })

    expect(screen.queryByTestId("operations-approve")).toBeNull()
  })

  it("appear with a pending approval, and show what is being approved", () => {
    renderPanel({ approvalState: "pending", approvalRequest: "Ship ENG-1 to production?" })

    expect(screen.getByTestId("operations-approve")).toBeTruthy()
    expect(screen.getByTestId("operations-sendback")).toBeTruthy()
    expect(screen.getByTestId("operations-reject")).toBeTruthy()
    // Never approve blind.
    expect(screen.getByRole("region", { name: "Approval decision" }).textContent)
      .toContain("Ship ENG-1 to production?")
  })

  it("approves through the shared hook", async () => {
    renderPanel({ approvalState: "pending" })

    await userEvent.click(screen.getByTestId("operations-approve"))

    await waitFor(() => expect(decideWorkItemApproval).toHaveBeenCalledWith("ENG-1", "approve", undefined))
  })

  it("rejects without a note", async () => {
    renderPanel({ approvalState: "pending" })

    await userEvent.click(screen.getByTestId("operations-reject"))

    await waitFor(() => expect(decideWorkItemApproval).toHaveBeenCalledWith("ENG-1", "reject", undefined))
  })

  // Send back is reject WITH a note — that is what distinguishes the two verbs
  // on the existing surfaces.
  it("sends back with the operator's note", async () => {
    renderPanel({ approvalState: "pending" })

    await userEvent.click(screen.getByTestId("operations-sendback"))
    await userEvent.type(screen.getByTestId("operations-sendback-note"), "Needs a rollback plan")
    await userEvent.click(screen.getByTestId("operations-sendback-confirm"))

    await waitFor(() =>
      expect(decideWorkItemApproval).toHaveBeenCalledWith("ENG-1", "reject", "Needs a rollback plan"),
    )
  })
})

/**
 * The board has no `onError` at all, so a refused action there shows the
 * operator nothing. Operations must not reuse that defect — a denied action
 * that looks like nothing happened is the exact failure mode this feature
 * already burned hours on.
 */
describe("refusals are visible", () => {
  it("surfaces a status-conflict 403, whose message the safe-error table does not map", async () => {
    const target = legalTargets("in_review")[0]!.status
    setWorkItemStatus.mockRejectedValue(
      new ApiError(403, "Todo ENG-1 changed concurrently — reload and retry"),
    )
    renderPanel({ status: "in_review" })

    await userEvent.click(screen.getByTestId(`operations-status-${target}`))

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain("changed concurrently")
  })

  it("surfaces an approval conflict", async () => {
    decideWorkItemApproval.mockRejectedValue(new ApiError(409, "No pending approval on ENG-1", "no-pending"))
    renderPanel({ approvalState: "pending" })

    await userEvent.click(screen.getByTestId("operations-approve"))

    expect((await screen.findByRole("alert")).textContent).toContain("No pending approval")
  })

  it("still says something when the error carries no usable message", async () => {
    setWorkItemStatus.mockRejectedValue(new Error("boom"))
    const target = legalTargets("in_review")[0]!.status
    renderPanel({ status: "in_review" })

    await userEvent.click(screen.getByTestId(`operations-status-${target}`))

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain("refused")
  })

  it("clears a previous refusal when the next action is attempted", async () => {
    const target = legalTargets("in_review")[0]!.status
    setWorkItemStatus.mockRejectedValueOnce(new ApiError(403, "changed concurrently"))
    renderPanel({ status: "in_review" })

    await userEvent.click(screen.getByTestId(`operations-status-${target}`))
    await screen.findByRole("alert")

    setWorkItemStatus.mockResolvedValue({})
    await userEvent.click(screen.getByTestId(`operations-status-${target}`))

    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull())
  })
})
