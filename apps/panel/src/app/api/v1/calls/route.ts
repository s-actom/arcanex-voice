import { ApiError, handle } from "../../../../server/context";
import { ESTIMATED_COUNT, UNMEASURED_COUNT } from "../../../../server/costs";
import { CALL_COLUMNS, CALL_STATUSES } from "../../../../server/shapes";

export const GET = handle({}, ({ q, url }) => {
  const statuses = url.searchParams.get("status")?.split(",").filter(Boolean) ?? [];
  const unknown = statuses.find((status) => !(CALL_STATUSES as readonly string[]).includes(status));
  if (unknown) throw new ApiError(400, "validation_error", `status: unknown call status "${unknown}"`);
  // Like the call details, each row counts ledger entries with unmeasured or estimated costs. Otherwise a
  // call analyzed only by an unpriced model would look like it cost R$ 0,00. Run one subquery per call using
  // `usage_ledger_call_idx`, limited to the page's 200. Apply the limit before joining so the counts do not
  // run across every call in the organization before sorting.
  return q.many(
    `select ${CALL_COLUMNS}, u.unmeasured as "unmeasuredCount", u.estimated as "estimatedCount"
       from (select * from calls c where ($1::text[] is null or c.status = any($1)) order by c.started_at desc limit 200) c
       left join agents a on a.id = c.agent_id
       left join lateral (
         select ${UNMEASURED_COUNT} as unmeasured, ${ESTIMATED_COUNT} as estimated
           from usage_ledger l where l.organization_id = c.organization_id and l.call_id = c.id
       ) u on true
      order by c.started_at desc`,
    [statuses.length > 0 ? statuses : null],
  );
});
