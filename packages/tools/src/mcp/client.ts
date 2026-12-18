import { createHash } from "node:crypto";
import { webhookTimeoutMs } from "../connectors/webhook";
import { safeFetch, SafeFetchRedirectError, SafeFetchTimeoutError, type SafeFetchOptions } from "../net/safe-fetch";
import { canonicalJson } from "../tools/call_webhook";
import {
  MCP_PROTOCOL_VERSIONS,
  initializeResultSchema,
  inputSchemaToZod,
  isSupportedToolName,
  listedToolSchema,
  rpcResponseSchema,
  toolsCallResultSchema,
  toolsListResultSchema,
} from "./schema";
import { MCP_DEFAULT_HEADER, type RegisteredMcpServer } from "./servers";

/**
 * Minimal MCP client over Streamable HTTP. Supports `initialize`, `notifications/initialized`,
 * `tools/list`, and `tools/call`. Each call opens its own session. The server's `timeoutSeconds`
 * covers the session, including connection, headers, and body reads. Each request uses `safeFetch`
 * with a size cap and without following redirects.
 */

/** Server settings used by the client. */
export type McpEndpoint = Pick<RegisteredMcpServer, "slug" | "url" | "headerName" | "secret" | "timeoutSeconds">;

/** Injected dependencies. Tests fake `fetch`, `lookup`, and the timeout. */
export type McpNet = Pick<SafeFetchOptions, "fetch" | "lookup" | "timeoutMs">;

/** Byte limit for `tools/list` across all pages. */
export const MCP_LIST_MAX_BYTES = 256 * 1024;
/** Number of tools included in the snapshot. Additional tools only count toward the total. */
export const MCP_LIST_MAX_TOOLS = 100;
/** Maximum number of `tools/list` pages to read. */
export const MCP_LIST_MAX_PAGES = 5;
/** Maximum length of a tool description in the snapshot. */
export const MCP_TOOL_DESCRIPTION_MAX = 1000;

/**
 * The server returned a protocol error: invalid or malformed JSON, a response cut off at the size
 * limit, a JSON-RPC error, or a request to use another address (`location` if present).
 */
export class McpProtocolError extends Error {
  override name = "McpProtocolError";
  constructor(
    message: string,
    readonly location?: string,
  ) {
    super(message);
  }
}

/** The server returned an HTTP error. */
export class McpHttpError extends Error {
  override name = "McpHttpError";
  constructor(readonly status: number) {
    super(`MCP server answered HTTP ${status}`);
  }
}

/** A tool as discovered, before the operator selects it. */
export interface DiscoveredTool {
  name: string;
  /** Cortada em `MCP_TOOL_DESCRIPTION_MAX`. */
  description: string;
  inputSchema: Record<string, unknown>;
  fingerprint: string;
  /**
   * `false` means the schema or name falls outside the supported subset, so the operator cannot
   * enable the tool.
   */
  supported: boolean;
  /** The server's `readOnlyHint` is for display in the panel. It never sets `writes`. */
  readOnlyHint?: boolean;
}

export interface McpToolList {
  tools: DiscoveredTool[];
  /** Listed tools omitted after reaching `MCP_LIST_MAX_TOOLS`. */
  omitted: number;
  /** More pages remained after `MCP_LIST_MAX_PAGES`. */
  incomplete: boolean;
}

export interface McpCallResult {
  isError: boolean;
  /** Os itens `text` do `content`, juntos por quebra de linha. */
  text: string;
  /** Count of discarded non-text items in `content`. */
  dropped: number;
}

/** Tool fingerprint: the sha256 of the canonical JSON for `{ name, description, inputSchema }`. */
export function mcpToolFingerprint(tool: Pick<DiscoveredTool, "name" | "description" | "inputSchema">): string {
  return createHash("sha256").update(canonicalJson({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })).digest("hex");
}

type Rpc = { id: number | string; result: Record<string, unknown> } | { id: number | string | null; error: { code: number; message: string } };

/** The JSON of an SSE message, or `undefined` if it is not JSON. */
function eventData(event: string): unknown {
  const data = event
    .split("\n")
    .filter((line) => line === "data" || line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (data === "") return undefined;
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

/**
 * Response to request `id` in an SSE stream. Process only complete events ending with a blank line.
 * When `ended` is set, the last event can omit the blank line. Ignore notifications, `ping`, and
 * server requests.
 */
function findSseResponse(body: string, id: number, ended: boolean): unknown {
  const events = body.replace(/\r\n?/g, "\n").split("\n\n");
  if (!ended) events.pop();
  for (const event of events) {
    const message = eventData(event);
    if (typeof message === "object" && message !== null && !Array.isArray(message) && !("method" in message) && (message as { id?: unknown }).id === id) return message;
  }
  return undefined;
}

/** The body is SSE if it does not start with the JSON delimiters `{` or `[`. */
const looksLikeSse = (body: string): boolean => !/^﻿?\s*[[{]/.test(body) && body.trim() !== "";

const SESSION_ID = /^[\x21-\x7E]{1,256}$/;

class Session {
  private nextId = 1;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;
  private readonly deadline: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly server: McpEndpoint,
    private readonly net: McpNet,
    private readonly extraHeaders: Readonly<Record<string, string>> = {},
  ) {
    this.timeoutMs = webhookTimeoutMs(server, net);
    this.deadline = performance.now() + this.timeoutMs;
  }

  private headers(): Record<string, string> {
    // Caller-supplied headers come first so they cannot override the secret, session, or protocol
    // headers.
    return {
      ...this.extraHeaders,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.server.secret !== undefined && { [this.server.headerName ?? MCP_DEFAULT_HEADER]: this.server.secret }),
      ...(this.sessionId !== undefined && { "Mcp-Session-Id": this.sessionId }),
      ...(this.protocolVersion !== undefined && { "MCP-Protocol-Version": this.protocolVersion }),
    };
  }

  /** Time left in the session. If none remains, signal a timeout as in `safeFetch`. */
  private remainingMs(): number {
    const remaining = Math.ceil(this.deadline - performance.now());
    if (remaining <= 0) throw new SafeFetchTimeoutError(`MCP server did not answer within the timeout (${this.timeoutMs} ms)`);
    return remaining;
  }

  private async post(message: Record<string, unknown>, maxBytes: number | undefined, id: number | undefined) {
    try {
      return await safeFetch(
        this.server.url,
        { method: "POST", headers: this.headers(), body: JSON.stringify({ jsonrpc: "2.0", ...message }) },
        {
          ...this.net,
          timeoutMs: this.remainingMs(),
          ...(maxBytes !== undefined && { maxBytes }),
          redirect: "error",
          responseHeaders: ["content-type", "mcp-session-id"],
          ...(id !== undefined && { stopWhen: (body: string) => looksLikeSse(body) && findSseResponse(body, id, false) !== undefined }),
        },
      );
    } catch (error) {
      if (error instanceof SafeFetchRedirectError) throw new McpProtocolError(`MCP server answered ${error.status} pointing to another address`, error.location);
      throw error;
    }
  }

  /** Um pedido com resposta. Devolve o `result` e quantos bytes a resposta ocupou. */
  async request(method: string, params: Record<string, unknown>, maxBytes?: number): Promise<{ result: Record<string, unknown>; bytes: number; sessionId?: string }> {
    const id = this.nextId++;
    const response = await this.post({ id, method, params }, maxBytes, id);
    if (!response.ok) throw new McpHttpError(response.status);
    // Never read partial JSON.
    if (response.truncated) throw new McpProtocolError(`MCP response to ${method} is larger than the limit`);
    const sse = (response.headers?.["content-type"] ?? "").toLowerCase().startsWith("text/event-stream");
    let raw: unknown;
    if (sse) {
      raw = findSseResponse(response.body, id, true);
      if (raw === undefined) throw new McpProtocolError(`MCP event stream for ${method} ended without the response`);
    } else {
      try {
        raw = JSON.parse(response.body);
      } catch {
        throw new McpProtocolError(`MCP response to ${method} is not JSON`);
      }
    }
    const parsed = rpcResponseSchema.safeParse(raw);
    if (!parsed.success) throw new McpProtocolError(`MCP response to ${method} is not a JSON-RPC response`);
    const rpc: Rpc = parsed.data;
    if (rpc.id !== id) throw new McpProtocolError(`MCP response to ${method} answers another request`);
    if ("error" in rpc) throw new McpProtocolError(`MCP server answered ${method} with error ${rpc.error.code}: ${rpc.error.message.slice(0, 200)}`);
    return { result: rpc.result, bytes: Buffer.byteLength(response.body), sessionId: response.headers?.["mcp-session-id"] };
  }

  /** `initialize` and `notifications/initialized` prepare the session for the request. */
  async open(): Promise<void> {
    const { result, sessionId } = await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSIONS[0],
      capabilities: {},
      clientInfo: { name: "ARCANEX Voice", version: "1" },
    });
    const init = initializeResultSchema.safeParse(result);
    if (!init.success) throw new McpProtocolError("MCP initialize result is out of the protocol (or the protocol version is not supported)");
    if (sessionId !== undefined && !SESSION_ID.test(sessionId)) throw new McpProtocolError("MCP session id has invalid characters");
    this.sessionId = sessionId;
    this.protocolVersion = init.data.protocolVersion;
    const response = await this.post({ method: "notifications/initialized" }, undefined, undefined);
    if (!response.ok) throw new McpHttpError(response.status);
  }
}

/**
 * Lists server tools within one deadline, up to `MCP_LIST_MAX_PAGES` pages and `MCP_LIST_MAX_BYTES`
 * total. Keeps up to `MCP_LIST_MAX_TOOLS`, with fingerprints and whether they fit the supported
 * subset.
 */
export async function listTools(server: McpEndpoint, net: McpNet = {}): Promise<McpToolList> {
  const session = new Session(server, net);
  await session.open();
  const tools: DiscoveredTool[] = [];
  let omitted = 0;
  let used = 0;
  let cursor: string | undefined;
  for (let page = 1; ; page++) {
    const left = MCP_LIST_MAX_BYTES - used;
    if (left <= 0) throw new McpProtocolError("MCP tools/list is larger than the limit");
    const { result, bytes } = await session.request("tools/list", cursor === undefined ? {} : { cursor }, left);
    used += bytes;
    const list = toolsListResultSchema.safeParse(result);
    if (!list.success) throw new McpProtocolError("MCP tools/list result is out of the protocol");
    for (const item of list.data.tools) {
      if (tools.length >= MCP_LIST_MAX_TOOLS) {
        omitted += 1;
        continue;
      }
      const listed = listedToolSchema.safeParse(item);
      if (!listed.success) throw new McpProtocolError("MCP tools/list has a tool out of the protocol");
      const { name, inputSchema, annotations } = listed.data;
      const description = (listed.data.description ?? "").slice(0, MCP_TOOL_DESCRIPTION_MAX);
      tools.push({
        name,
        description,
        inputSchema,
        fingerprint: mcpToolFingerprint({ name, description, inputSchema }),
        supported: isSupportedToolName(server.slug, name) && inputSchemaToZod(inputSchema) !== null,
        ...(annotations?.readOnlyHint !== undefined && { readOnlyHint: annotations.readOnlyHint }),
      });
    }
    cursor = list.data.nextCursor;
    if (cursor === undefined) return { tools, omitted, incomplete: false };
    if (page === MCP_LIST_MAX_PAGES) return { tools, omitted, incomplete: true };
  }
}

/**
 * Calls a server tool in a new session. Sends `headers` with every request in the session, for
 * example a booking's `Idempotency-Key`, without overriding client headers.
 */
export async function callTool(
  server: McpEndpoint,
  name: string,
  args: Record<string, unknown>,
  net: McpNet = {},
  headers: Readonly<Record<string, string>> = {},
): Promise<McpCallResult> {
  const session = new Session(server, net, headers);
  await session.open();
  const { result } = await session.request("tools/call", { name, arguments: args });
  const call = toolsCallResultSchema.safeParse(result);
  if (!call.success) throw new McpProtocolError("MCP tools/call result is out of the protocol");
  const texts = call.data.content.flatMap((item) => (item.type === "text" && typeof item.text === "string" ? [item.text] : []));
  return { isError: call.data.isError === true, text: texts.join("\n"), dropped: call.data.content.length - texts.length };
}
