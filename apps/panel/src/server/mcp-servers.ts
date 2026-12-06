import { encryptSecret, storableJsonText, withOrg, type OrgQuery } from "@deskvoice/core";
import { McpHttpError, McpProtocolError, listTools, type DiscoveredTool, type McpEndpoint, type McpToolList } from "@deskvoice/tools/mcp-client";
import { mcpToolName } from "@deskvoice/tools/mcp-schema";
import { MCP_DEFAULT_HEADER, MCP_SERVERS_KEY, loadMcpServers, type McpToolSnapshot, type RegisteredMcpServer } from "@deskvoice/tools/mcp-servers";
import { SafeFetchTimeoutError, UnsafeDestinationError } from "@deskvoice/tools/safe-fetch";
import { WEBHOOK_DEFAULT_TIMEOUT_SECONDS, WEBHOOK_MAX_TIMEOUT_SECONDS, WEBHOOK_MIN_TIMEOUT_SECONDS } from "@deskvoice/tools/webhook-timeout";
import { z } from "zod";
import { ApiError, type ServerDeps, type Session } from "./context";

/**
 * Organization MCP servers in the panel (slice 8b of item 8, spec 2026-11-22 section 5.6). Store the list in
 * `settings` (`mcp.servers`) outside generic settings, and write it only through these functions. Run all
 * discovery through the 8a `listTools` without following redirects and outside the transaction.
 */

export const MCP_SLUG = /^[a-z0-9]{1,16}$/;
const RESERVED_HEADER = /^(host|content-.*|mcp-.*)$/i;

const headerName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{1,64}$/)
  .refine((name) => !RESERVED_HEADER.test(name), "Host, Content-* and Mcp-* are set by the client");
const timeoutSeconds = z.number().int().min(WEBHOOK_MIN_TIMEOUT_SECONDS).max(WEBHOOK_MAX_TIMEOUT_SECONDS);
const secret = z.string().trim().min(1).max(500);
const url = z.url({ protocol: /^https?$/ }).max(500);

/** Discovery input. `slug` is optional. If missing, use the longest possible name to check whether it fits. */
export const discoverBody = z.object({
  url,
  headerName: headerName.optional(),
  secret: secret.optional(),
  timeoutSeconds: timeoutSeconds.optional(),
  slug: z.string().regex(MCP_SLUG).optional(),
});

/**
 * What the panel saves. For tools, accept only names, fingerprints, and selections. Descriptions and schemas
 * come from discovery here. `confirm` matching `slug` allows deselecting a tool used by an agent. `create`
 * identifies a create request. If `slug` already exists in the organization, reject with 409 and keep the
 * saved server.
 */
export const saveBody = z.object({
  label: z.string().trim().min(1).max(60),
  url,
  headerName: headerName.optional(),
  secret: secret.optional(),
  timeoutSeconds: timeoutSeconds.optional(),
  tools: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
        allowed: z.boolean(),
        writes: z.boolean().default(true),
        // An absent selection keeps an unchanged tool's existing selection. New or changed tools start
        // unchecked.
        needsApproval: z.boolean().optional(),
      }),
    )
    .max(200)
    .refine((tools) => new Set(tools.map((tool) => tool.name)).size === tools.length, "tool names must be unique"),
  confirm: z.string().optional(),
  create: z.boolean().optional(),
});

export const deleteBody = z.object({ confirm: z.string().optional() });

/** An agent identified by name and the server tools it uses. */
export interface McpAgentUse {
  id: string;
  name: string;
  tools: string[];
}

export interface McpServerView {
  slug: string;
  label: string;
  url: string;
  headerName: string;
  secret: { configured: boolean };
  timeoutSeconds: number;
  fetchedAt: string;
  tools: McpToolSnapshot[];
  /** Organization agents that use any tools on this server. */
  agents: McpAgentUse[];
}

const netOf = (deps: ServerDeps) => ({
  fetch: deps.fetch,
  lookup: deps.lookup,
});

/** Discovery failure mapped to a API response. Include `Location` for a redirect so the panel can display it. */
function lookupFailure(error: unknown): never {
  if (error instanceof McpProtocolError && error.location !== undefined)
    throw new ApiError(502, "mcp_redirect", "The server asked for another address; register the final address.", { location: error.location.slice(0, 500) });
  if (error instanceof McpHttpError) throw new ApiError(502, "mcp_http_error", `The MCP server answered HTTP ${error.status}.`, { status: error.status });
  if (error instanceof McpProtocolError) throw new ApiError(502, "mcp_protocol_error", error.message.slice(0, 300));
  if (error instanceof SafeFetchTimeoutError) throw new ApiError(504, "mcp_timeout", "The MCP server did not answer within the timeout.");
  if (error instanceof UnsafeDestinationError) throw new ApiError(400, "mcp_destination_blocked", "The address is not a public internet address.");
  throw new ApiError(502, "mcp_unreachable", "The MCP server could not be reached.");
}

/** Discover server tools using the same path as calls. */
export async function lookTools(deps: ServerDeps, endpoint: McpEndpoint): Promise<McpToolList> {
  try {
    return await listTools(endpoint, netOf(deps));
  } catch (error) {
    lookupFailure(error);
  }
}

/** Organization agents using any `<slug>__*` name. */
async function agentsUsing(q: OrgQuery, slug: string): Promise<McpAgentUse[]> {
  const prefix = `${slug}__`;
  const rows = await q.many<{ id: string; name: string; tools: string[] }>(
    "select id, name, array(select t from unnest(tools) t where left(t, length($1)) = $1) as tools from agents where exists (select 1 from unnest(tools) t where left(t, length($1)) = $1) order by name, id",
    [prefix],
  );
  return rows;
}

export function serverView(server: RegisteredMcpServer, agents: McpAgentUse[]): McpServerView {
  return {
    slug: server.slug,
    label: server.label,
    url: server.url,
    headerName: server.headerName ?? MCP_DEFAULT_HEADER,
    secret: { configured: server.secret !== undefined },
    timeoutSeconds: server.timeoutSeconds ?? WEBHOOK_DEFAULT_TIMEOUT_SECONDS,
    fetchedAt: server.fetchedAt,
    tools: server.tools,
    agents,
  };
}

export async function listServers(q: OrgQuery, deps: ServerDeps): Promise<McpServerView[]> {
  const servers = await loadMcpServers(q, deps.secretKey);
  return Promise.all(servers.map(async (server) => serverView(server, await agentsUsing(q, server.slug))));
}

/** Save the whole list and read it back with the same validation as calls. Roll back malformed data. */
async function writeServers(q: OrgQuery, deps: ServerDeps, servers: RegisteredMcpServer[]): Promise<void> {
  if (servers.length === 0) {
    await q.exec("delete from settings where key = $1", [MCP_SERVERS_KEY]);
    return;
  }
  const stored = servers.map(({ secret, ...server }) => ({
    ...server,
    ...(secret !== undefined && {
      secret: encryptSecret(secret, deps.secretKey),
    }),
  }));
  await q.exec(
    `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, true, $4)
     on conflict (organization_id, key) do update set value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at`,
    [q.organizationId, MCP_SERVERS_KEY, storableJsonText(stored), deps.clock.now()],
  );
  await loadMcpServers(q, deps.secretKey);
}

/** Remove the specified names from every agent in the organization. Return the affected agents by name. */
async function dropAgentTools(q: OrgQuery, deps: ServerDeps, names: string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const rows = await q.many<{ name: string }>("update agents set tools = array(select t from unnest(tools) t where t <> all($1::text[])), updated_at = $2 where tools && $1::text[] returning name", [
    names,
    deps.clock.now(),
  ]);
  return rows.map((row) => row.name).sort();
}

/** Use the new secret, or keep the saved secret only if the endpoint is unchanged. */
const secretFor = (previous: RegisteredMcpServer | undefined, input: { url: string; secret?: string }): string | undefined =>
  input.secret ?? (previous?.url === input.url ? previous.secret : undefined);

const loadOne = async (q: OrgQuery, deps: ServerDeps, slug: string) => {
  const servers = await loadMcpServers(q, deps.secretKey);
  return { servers, server: servers.find((item) => item.slug === slug) };
};

/**
 * Serialize organization MCP server writes through the end of the transaction. A `FOR UPDATE` on the read
 * would not suffice because there is no `settings` row before the first server. Two requests could both read
 * an empty list and the second could overwrite the first. The lock also works before the row exists.
 */
const lockServers = (q: OrgQuery): Promise<number> =>
  q.exec("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`deskvoice:${MCP_SERVERS_KEY}:${q.organizationId}`]);

/** Read the list and server after acquiring the lock so writes based on it preserve changes from other requests. */
const loadLocked = async (q: OrgQuery, deps: ServerDeps, slug: string) => {
  await lockServers(q);
  return loadOne(q, deps, slug);
};

/** Read the saved server outside the route transaction to prepare the discovery that runs first. */
export const storedServer = (deps: ServerDeps, session: Session, slug: string): Promise<RegisteredMcpServer | undefined> =>
  withOrg(deps.db, session.organizationId, async (q) => (await loadOne(q, deps, slug)).server);

/** Create requests never overwrite saved servers because `slug` must be unique in the organization. */
export const refuseTaken = (create: boolean | undefined, previous: RegisteredMcpServer | undefined): void => {
  if (create === true && previous !== undefined)
    throw new ApiError(409, "mcp_server_exists", "A server with this slug already exists. Choose another slug, or edit the existing server.");
};

/** Data used and returned by pre-transaction discovery. */
export interface Looked {
  secret: string | undefined;
  list: McpToolList;
}

/**
 * Save the server with the discovery snapshot and panel selections. Reject any panel tool that is missing
 * from discovery or has a different fingerprint, leaving the saved state intact.
 */
export async function saveServer(q: OrgQuery, deps: ServerDeps, slug: string, body: z.output<typeof saveBody>, looked: Looked): Promise<McpServerView & { droppedFrom: string[] }> {
  const { servers, server: previous } = await loadLocked(q, deps, slug);
  // Recheck after taking the transaction lock. Another request may have created `slug` after discovery. A
  // concurrent request waits for this one and receives 409.
  refuseTaken(body.create, previous);
  const keptSecret = secretFor(previous, body);
  // Saved settings changed between discovery and the transaction, so discovery used a different credential.
  if (keptSecret !== looked.secret) throw new ApiError(409, "mcp_server_changed", "The server changed while it was being saved. Load the page again.");

  const live = new Map(looked.list.tools.map((tool) => [tool.name, tool]));
  const stale = body.tools.filter((tool) => live.get(tool.name)?.fingerprint !== tool.fingerprint).map((tool) => tool.name);
  if (stale.length > 0)
    throw new ApiError(409, "mcp_snapshot_changed", `These tools changed on the server or no longer exist: ${stale.join(", ").slice(0, 300)}. Look the tools up again.`, {
      tools: stale.join(", ").slice(0, 300),
    });
  const unsupported = body.tools.filter((tool) => tool.allowed && live.get(tool.name)?.supported !== true).map((tool) => tool.name);
  if (unsupported.length > 0)
    throw new ApiError(400, "mcp_tool_unsupported", `These tools cannot be enabled: ${unsupported.join(", ").slice(0, 300)}.`, { tools: unsupported.join(", ").slice(0, 300) });

  const marks = new Map(body.tools.map((tool) => [tool.name, tool]));
  const before = new Map((previous?.tools ?? []).map((tool) => [tool.name, tool]));
  const tools: McpToolSnapshot[] = looked.list.tools.map((tool: DiscoveredTool) => {
    const mark = marks.get(tool.name);
    const old = before.get(tool.name);
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      fingerprint: tool.fingerprint,
      allowed: tool.supported && mark?.allowed === true,
      writes: mark?.writes ?? true,
      needsApproval: mark?.needsApproval ?? (old?.fingerprint === tool.fingerprint ? old.needsApproval : false),
      supported: tool.supported,
    };
  });

  // Removing access to a tool that an agent uses requires typing its `slug`, as when unregistering a server.
  const enabled = new Set(tools.filter((tool) => tool.allowed).map((tool) => mcpToolName(slug, tool.name)));
  const users = await agentsUsing(q, slug);
  const leaving = [...new Set(users.flatMap((agent) => agent.tools))].filter((name) => !enabled.has(name)).sort();
  if (leaving.length > 0 && body.confirm !== slug) {
    const names = users.filter((agent) => agent.tools.some((name) => leaving.includes(name))).map((agent) => agent.name);
    throw new ApiError(409, "mcp_tools_in_use", `Agents use tools that would be disabled (${leaving.join(", ")}): ${names.join(", ")}. Type the server slug to confirm.`, {
      agents: names.join(", ").slice(0, 500),
      tools: leaving.join(", ").slice(0, 500),
    });
  }

  const saved: RegisteredMcpServer = {
    slug,
    label: body.label,
    url: body.url,
    ...(body.headerName !== undefined &&
      body.headerName !== MCP_DEFAULT_HEADER && {
        headerName: body.headerName,
      }),
    ...(keptSecret !== undefined && { secret: keptSecret }),
    ...(body.timeoutSeconds !== undefined && {
      timeoutSeconds: body.timeoutSeconds,
    }),
    fetchedAt: deps.clock.now().toISOString(),
    tools,
  };
  await writeServers(q, deps, previous ? servers.map((item) => (item.slug === slug ? saved : item)) : [...servers, saved]);
  const droppedFrom = await dropAgentTools(q, deps, leaving);
  return { ...serverView(saved, await agentsUsing(q, slug)), droppedFrom };
}

export type ToolChange = "new" | "changed" | "gone" | "same";

/**
 * Compare fresh discovery with the saved snapshot without writing. New and changed tools are unchecked, and
 * unchanged tools keep their selections. `PUT` saves them with its confirmation.
 */
export function refreshView(server: RegisteredMcpServer, list: McpToolList) {
  const before = new Map(server.tools.map((tool) => [tool.name, tool]));
  const changes: Array<{ name: string; change: ToolChange }> = [];
  const tools = list.tools.map((tool) => {
    const old = before.get(tool.name);
    const change: ToolChange = old === undefined ? "new" : old.fingerprint === tool.fingerprint ? "same" : "changed";
    changes.push({ name: tool.name, change });
    const keep = change === "same" && old !== undefined;
    return {
      ...tool,
      allowed: keep && old.allowed && tool.supported,
      writes: keep ? old.writes : true,
      needsApproval: keep ? old.needsApproval : false,
    };
  });
  const live = new Set(list.tools.map((tool) => tool.name));
  for (const tool of server.tools) if (!live.has(tool.name)) changes.push({ name: tool.name, change: "gone" });
  return {
    slug: server.slug,
    changes,
    tools,
    omitted: list.omitted,
    incomplete: list.incomplete,
  };
}

/** Unregister the server and remove `<slug>__*` names from every agent in the organization in the same transaction. */
export async function removeServer(q: OrgQuery, deps: ServerDeps, slug: string): Promise<{ slug: string; droppedFrom: string[] }> {
  const { servers, server } = await loadLocked(q, deps, slug);
  if (!server) throw new ApiError(404, "not_found", "Not found.");
  const names = [...new Set((await agentsUsing(q, slug)).flatMap((agent) => agent.tools))];
  await writeServers(
    q,
    deps,
    servers.filter((item) => item.slug !== slug),
  );
  return { slug, droppedFrom: await dropAgentTools(q, deps, names) };
}
