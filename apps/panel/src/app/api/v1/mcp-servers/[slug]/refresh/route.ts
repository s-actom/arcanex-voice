import { handle, notFound } from "../../../../../../server/context";
import { MCP_SLUG, lookTools, refreshView, storedServer } from "../../../../../../server/mcp-servers";

/**
 * Rediscover a saved server's tools without saving and report each as added, changed, or removed. Changed
 * tools come back unchecked until `PUT` saves them. Discovery uses the stored secret with the server, so
 * support sessions cannot request it.
 */
const looked = new WeakMap<object, ReturnType<typeof refreshView>>();
const key = (params: Record<string, string>): object => params;
export const POST = handle(
  {
    support: false,
    configure: true,
    before: async ({ deps, session, params }) => {
      const slug = params.slug ?? "";
      const server = MCP_SLUG.test(slug) ? await storedServer(deps, session, slug) : undefined;
      if (!server) throw notFound();
      looked.set(key(params), refreshView(server, await lookTools(deps, server)));
    },
  },
  async ({ params }) => {
    const view = looked.get(key(params));
    if (!view) throw new Error("the MCP lookup did not run");
    return view;
  },
);
