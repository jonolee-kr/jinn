import type {
  Connector,
  ConnectorCapabilities,
  ConnectorHealth,
  CronDelivery,
  IncomingMessage,
  OutboundAttachment,
  ReplyContext,
  Target,
} from "../../shared/types.js";
import { logger } from "../../shared/logger.js";

const capabilities: ConnectorCapabilities = {
  threading: false,
  messageEdits: false,
  reactions: false,
  attachmentsIn: false,
  attachmentsOut: false,
};

export class CronConnector implements Connector {
  name = "cron";
  private handler: ((msg: IncomingMessage) => void) | null = null;

  constructor(
    private readonly connectors: Map<string, Connector>,
    private readonly delivery?: CronDelivery,
  ) {}

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  getCapabilities(): ConnectorCapabilities {
    // Cron owns no transport of its own — it forwards to the configured
    // delivery connector, so outbound file support is whatever that one has.
    return {
      ...capabilities,
      attachmentsOut: this.resolveDelivery()?.getCapabilities().attachmentsOut ?? false,
    };
  }

  getHealth(): ConnectorHealth {
    return {
      status: "running",
      capabilities: this.getCapabilities(),
    };
  }

  reconstructTarget(replyContext: ReplyContext): Target {
    return {
      channel: typeof replyContext.channel === "string" ? replyContext.channel : "",
      thread: typeof replyContext.thread === "string" ? replyContext.thread : undefined,
      messageTs: typeof replyContext.messageTs === "string" ? replyContext.messageTs : undefined,
      replyContext,
    };
  }

  async sendMessage(target: Target, text: string, attachments?: readonly OutboundAttachment[]): Promise<string | void> {
    return this.forward(target, text, false, attachments);
  }

  async replyMessage(target: Target, text: string, attachments?: readonly OutboundAttachment[]): Promise<string | void> {
    return this.forward(target, text, true, attachments);
  }

  async addReaction(): Promise<void> {}

  async removeReaction(): Promise<void> {}

  async editMessage(target: Target, text: string): Promise<void> {
    const connector = this.resolveDelivery();
    if (!connector || !connector.getCapabilities().messageEdits) return;
    await connector.editMessage(target, text);
  }

  onMessage(handler: (msg: IncomingMessage) => void): void {
    this.handler = handler;
  }

  /** The connector cron delivers through, or undefined when unset/missing/self. */
  private resolveDelivery(): Connector | undefined {
    if (!this.delivery) return undefined;
    const connector = this.connectors.get(this.delivery.connector);
    // Never resolve to self — a delivery target named "cron" would recurse.
    return connector === (this as Connector) ? undefined : connector;
  }

  private async forward(
    target: Target,
    text: string,
    asReply: boolean,
    attachments?: readonly OutboundAttachment[],
  ): Promise<string | void> {
    if (!this.delivery) return undefined;

    const connector = this.resolveDelivery();
    if (!connector) {
      logger.warn(`Cron delivery connector "${this.delivery.connector}" not found`);
      return undefined;
    }

    const resolvedTarget: Target = {
      channel: target.channel || this.delivery.channel,
      thread: target.thread,
      messageTs: target.messageTs,
      replyContext: target.replyContext,
    };

    if (asReply) {
      return connector.replyMessage(resolvedTarget, text, attachments);
    }
    return connector.sendMessage(resolvedTarget, text, attachments);
  }
}
