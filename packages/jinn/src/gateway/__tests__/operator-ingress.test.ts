import { describe, expect, it, vi } from "vitest";
import {
  clearOperatorIngress,
  getOperatorIngress,
  recordOperatorIngress,
} from "../operator-ingress.js";

const ingress = (overrides: Partial<Parameters<typeof recordOperatorIngress>[0]> = {}) => ({
  source: "slack" as const,
  operatorId: "Uoperator",
  connectorId: "slack",
  channel: "C123",
  thread: "1710000000.000100",
  messageId: "1710000000.000200",
  verbatim: "Ship the verified relay.",
  verifiedBy: "connector-allowlist" as const,
  sessionId: "session-a",
  attemptToken: "attempt-one",
  mintedAt: 1234,
  ...overrides,
});

describe("operator ingress — live attempt-scoped provenance", () => {
  it("mints, resolves only for the exact attempt, and clears", () => {
    recordOperatorIngress(ingress());

    expect(getOperatorIngress("session-a", "attempt-one")).toMatchObject(ingress());
    expect(getOperatorIngress("session-a", "attempt-two")).toBeUndefined();

    clearOperatorIngress("session-a");
    expect(getOperatorIngress("session-a", "attempt-one")).toBeUndefined();
  });

  it("re-mint replaces the prior live attempt for a session", () => {
    recordOperatorIngress(ingress());
    recordOperatorIngress(ingress({ attemptToken: "attempt-two", verbatim: "Second turn." }));

    expect(getOperatorIngress("session-a", "attempt-one")).toBeUndefined();
    expect(getOperatorIngress("session-a", "attempt-two")?.verbatim).toBe("Second turn.");
  });

  it("is process-local: a fresh module instance starts empty", async () => {
    recordOperatorIngress(ingress());
    vi.resetModules();
    const fresh = await import("../operator-ingress.js");

    expect(fresh.getOperatorIngress("session-a", "attempt-one")).toBeUndefined();
  });
});
