import { handle } from "../../../../server/context";
import { listServers } from "../../../../server/mcp-servers";

/** The organization's MCP servers. Return only `{ configured }` for the secret. Admin access only. */
export const GET = handle({ configure: true }, ({ q, deps }) => listServers(q, deps));
