import { STRUCTURED_MESSAGE_BODY_MAX_CHARS } from "../shared/types.js";

export interface OperatorIngress {
  source: "slack";
  operatorId: string;
  connectorId: string;
  channel?: string;
  thread?: string;
  messageId?: string;
  verbatim: string;
  verifiedBy: "connector-allowlist";
  sessionId: string;
  attemptToken: string;
  mintedAt: number;
}

// This state is intentionally process-local. A restart terminates live engine
// attempts, so retaining their derived authority would only widen its lifetime.
const ingressBySession = new Map<string, OperatorIngress>();

export function recordOperatorIngress(ingress: OperatorIngress): void {
  ingressBySession.set(ingress.sessionId, {
    ...ingress,
    verbatim: ingress.verbatim.slice(0, STRUCTURED_MESSAGE_BODY_MAX_CHARS),
  });
}

export function getOperatorIngress(sessionId: string, attemptToken: string): OperatorIngress | undefined {
  const ingress = ingressBySession.get(sessionId);
  return ingress?.attemptToken === attemptToken ? ingress : undefined;
}

export function clearOperatorIngress(sessionId: string): void {
  ingressBySession.delete(sessionId);
}
