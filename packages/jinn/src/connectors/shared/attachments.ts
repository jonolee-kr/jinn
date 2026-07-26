import type { OutboundAttachment } from "../../shared/types.js";

/** A connector was handed files it has no way to transport. */
export class OutboundAttachmentsUnsupportedError extends Error {
  constructor(connectorName: string) {
    super(`connector ${connectorName} does not support outbound attachments`);
    this.name = "OutboundAttachmentsUnsupportedError";
  }
}

/**
 * Guard for connectors whose capabilities declare `attachmentsOut: false`.
 *
 * Deliberately throws rather than ignoring the files: dropping them and posting
 * the text alone would report a send that never carried what the caller asked
 * for. Callers should check the capability first; this is the backstop.
 */
export function rejectOutboundAttachments(
  connectorName: string,
  attachments?: readonly OutboundAttachment[],
): void {
  if (attachments && attachments.length > 0) {
    throw new OutboundAttachmentsUnsupportedError(connectorName);
  }
}
