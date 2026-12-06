import { ApiError, handle, notFound } from "../../../../../../server/context";
import { TRUNK_COLUMNS, trunkInboundFilter } from "../../../../../../server/shapes";
import { applyTrunks } from "../../store";

/**
 * Toggle the inbound filter for a registration trunk (R14, contract 11). Write only `inbound_filter` and
 * preserve the rest of the line, its state, and its allowlist. A IP trunk always filters, has no button, and
 * rejects this request. Like other trunk writes, the lookup excludes trunks from other organizations and
 * returns 404.
 */
export const PATCH = handle(
  {
    body: trunkInboundFilter,
    configure: true,
    after: async (trunk: object | null, { deps, session }) => ({ ...trunk, ...(await applyTrunks(deps, session.organizationId)) }),
  },
  async ({ q, params, body }) => {
    const current = await q.one<{ authMode: string }>(`select auth_mode as "authMode" from trunks where id = $1`, [params.id]);
    if (!current) throw notFound();
    if (current.authMode !== "register") {
      throw new ApiError(409, "filter_always_on", "A line recognized by the provider's IP always has the filter on: the filter is the same list that recognizes the line.");
    }
    return q.one(`update trunks set inbound_filter = $2 where id = $1 and auth_mode = 'register' returning ${TRUNK_COLUMNS}`, [params.id, body.enabled]);
  },
);
