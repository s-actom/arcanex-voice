import { ApiError, handle, notFound } from "../../../../../server/context";
import { MCP_SLUG, deleteBody, lookTools, refuseTaken, removeServer, saveBody, saveServer, storedServer, type Looked } from "../../../../../server/mcp-servers";

const slugOf = (params: Record<string, string>): string => {
  const slug = params.slug ?? "";
  if (!MCP_SLUG.test(slug)) throw notFound();
  return slug;
};

/**
 * Save the server, its snapshot, and tool selections. Discover tools outside the transaction first. The
 * fingerprint for each tool on the panel must match discovery. A new endpoint without a new secret gets no
 * secret. The old secret never goes to another destination. Reject a create request (`create`) with an
 * existing `slug` before discovery with 409 and leave the configuration alone. Support sessions cannot save
 * credentials that outlive them.
 */
const looked = new WeakMap<object, Looked>();
export const PUT = handle(
  {
    support: false,
    configure: true,
    body: saveBody,
    before: async ({ body, deps, session, params }) => {
      const slug = slugOf(params);
      const previous = await storedServer(deps, session, slug);
      refuseTaken(body.create, previous);
      const secret = body.secret ?? (previous?.url === body.url ? previous.secret : undefined);
      const list = await lookTools(deps, {
        slug,
        url: body.url,
        headerName: body.headerName,
        secret,
        timeoutSeconds: body.timeoutSeconds,
      });
      looked.set(body, { secret, list });
    },
  },
  async ({ q, deps, body, params }) => {
    const found = looked.get(body);
    if (!found) throw new Error("the MCP lookup did not run");
    return saveServer(q, deps, slugOf(params), body, found);
  },
);

/**
 * Unregister the server. If `confirm` does not match `slug`, return 400 without making changes. Remove the
 * `<slug>__*` names from every agent in the organization in the same transaction.
 */
export const DELETE = handle({ support: false, configure: true, body: deleteBody }, async ({ q, deps, body, params }) => {
  const slug = slugOf(params);
  if (body.confirm !== slug) throw new ApiError(400, "confirm_mismatch", "Type the server slug to confirm the removal.");
  return removeServer(q, deps, slug);
});
