import { assertBoundCaller, gatewayRequest, JinnMcpToolError, type JinnMcpTool } from "./toolkit.js";

const CONNECTOR_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Mirrors the gateway's OUTBOUND_ATTACHMENT_MAX_FILES — the route is the authority. */
const MAX_FILES = 20;
const MAX_PATH_LENGTH = 4096;

function requiredString(args: Record<string, unknown>, name: string, max: number): string {
  const value = args[name];
  if (typeof value !== "string" || !value.trim()) {
    throw new JinnMcpToolError(`${name} is required and must be a non-empty string`);
  }
  if (value.length > max) throw new JinnMcpToolError(`${name} exceeds ${max} characters`);
  return name === "text" ? value : value.trim();
}

function optionalString(args: Record<string, unknown>, name: string, max: number): string | undefined {
  if (args[name] === undefined || args[name] === null) return undefined;
  return requiredString(args, name, max);
}

/**
 * Local file paths to attach. Passed through verbatim — the gateway expands,
 * policy-checks, size-caps and reads them; this surface never touches the disk.
 */
function optionalPathList(args: Record<string, unknown>, name: string): string[] | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new JinnMcpToolError(`${name} must be an array of local file paths`);
  if (value.length === 0) throw new JinnMcpToolError(`${name} must contain at least one local file path`);
  if (value.length > MAX_FILES) {
    throw new JinnMcpToolError(`${name} must contain at most ${MAX_FILES} local file paths`);
  }
  return value.map((entry) => {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new JinnMcpToolError(`${name} must contain only non-empty local file paths`);
    }
    if (entry.length > MAX_PATH_LENGTH) {
      throw new JinnMcpToolError(`${name} entries must be at most ${MAX_PATH_LENGTH} characters`);
    }
    return entry.trim();
  });
}

function failure(status: number, body: unknown): JinnMcpToolError {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const detail = typeof record.error === "string" ? record.error : JSON.stringify(body);
  if (status === 404) return new JinnMcpToolError("configured connector not found");
  if (status === 400) return new JinnMcpToolError(`connector message rejected: ${detail}`);
  return new JinnMcpToolError(`connector message failed (HTTP ${status}): ${detail}`);
}

export function buildConnectorTools(): JinnMcpTool[] {
  return [{
    name: "send_connector_message",
    description: "Send a message through a configured connector.",
    inputSchema: {
      type: "object",
      properties: {
        connector: { type: "string" },
        channel: { type: "string" },
        text: { type: "string" },
        thread: { type: "string" },
        // Terse by necessity: the tool manifest is under a hard token budget
        // (see mcp/__tests__/tool-manifest-budget.test.ts). The gateway reads
        // and uploads these; connectors that cannot carry files reject the send.
        files: { type: "array", items: { type: "string" }, description: "Local file paths to attach." },
      },
      required: ["connector", "channel", "text"],
    },
    handler: async (args, ctx) => {
      assertBoundCaller(ctx);
      const connector = requiredString(args, "connector", 64);
      if (!CONNECTOR_NAME.test(connector)) {
        throw new JinnMcpToolError("connector must use lowercase letters, numbers, hyphens, or underscores");
      }
      const channel = requiredString(args, "channel", 256);
      const text = requiredString(args, "text", 40_000);
      const thread = optionalString(args, "thread", 256);
      const files = optionalPathList(args, "files");
      const { status, body } = await gatewayRequest(
        ctx,
        "POST",
        `/api/connectors/${encodeURIComponent(connector)}/send`,
        { channel, text, ...(thread ? { thread } : {}), ...(files ? { files } : {}) },
      );
      if (status >= 400) throw failure(status, body);
      return { status: "sent", connector, channel, ...(files ? { files: files.length } : {}) };
    },
  }];
}
