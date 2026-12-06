import { handle, notFound } from "../../../../../server/context";
import { ANALYST_COLUMNS, analystPatch, saveAnalyst, type AnalystRow } from "../store";

export const GET = handle({}, async ({ q, params }) => {
  const analyst = await q.one(`select ${ANALYST_COLUMNS} from analysts where id = $1`, [params.id]);
  if (!analyst) throw notFound();
  return analyst;
});

export const PATCH = handle({ body: analystPatch, configure: true }, async ({ q, params, body, session, deps }) => {
  const current = await q.one<AnalystRow>(`select ${ANALYST_COLUMNS} from analysts where id = $1 for update`, [params.id]);
  if (!current) throw notFound();
  return saveAnalyst(q, session, deps.clock.now(), body, current);
});

/**
 * Delete the analyst. Agents that used it lose their assignment (`on delete set null`). The response
 * includes their count so the panel can name the target before asking for confirmation (slice 4). The row
 * lock keeps the count accurate by blocking concurrent assignments while the analyst is being deleted.
 */
export const DELETE = handle({ configure: true }, async ({ q, params }) => {
  if (!(await q.one("select 1 from analysts where id = $1 for update", [params.id]))) throw notFound();
  const linked = await q.one<{ count: number }>("select count(*)::int as count from agents where analyst_id = $1", [params.id]);
  await q.exec("delete from analysts where id = $1", [params.id]);
  return { agentsUnlinked: linked?.count ?? 0 };
});
