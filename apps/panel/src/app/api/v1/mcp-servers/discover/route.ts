import { handle } from "../../../../../server/context";
import { discoverBody, lookTools } from "../../../../../server/mcp-servers";

/**
 * List a MCP server's tools without saving so the panel can display them before confirmation. Use the same
 * discovery as the call (`listTools`, without following redirects) outside the transaction. Support sessions
 * cannot use this route because it sends an entered secret to an external destination.
 */
const looked = new WeakMap<object, Awaited<ReturnType<typeof lookTools>>>();
export const POST = handle(
  {
    support: false,
    configure: true,
    body: discoverBody,
    before: async ({ body, deps }) => {
      looked.set(
        body,
        await lookTools(deps, {
          slug: body.slug ?? "x".repeat(16),
          url: body.url,
          headerName: body.headerName,
          secret: body.secret,
          timeoutSeconds: body.timeoutSeconds,
        }),
      );
    },
  },
  async ({ body }) => {
    const list = looked.get(body);
    if (!list) throw new Error("the MCP lookup did not run");
    return list;
  },
);
