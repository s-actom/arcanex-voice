import { costTotal } from "@deskvoice/core";
import { ApiError, handle } from "../../../../../server/context";
import { centsOf, ESTIMATED_COUNT, LEDGER_AGENT, UNMEASURED_COUNT } from "../../../../../server/costs";
import { PIECE_LINE, pieceLabels, pieceOfLedger } from "../../../../../server/piece-costs";
import { listDecisionModels, listEngines } from "../../../../../server/pieces";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_DAYS = 30;
const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

export const GET = handle({}, async ({ q, url, deps }) => {
  const now = deps.clock.now();
  const to = url.searchParams.get("to") ?? isoDay(now);
  const from = url.searchParams.get("from") ?? isoDay(new Date(now.getTime() - (DEFAULT_DAYS - 1) * 86_400_000));
  if (!DAY.test(from) || !DAY.test(to) || from > to) throw new ApiError(400, "validation_error", "from/to: use YYYY-MM-DD, with from before to");

  // Use the day in the organization's time zone (also used for the call window).
  const scope = `from usage_ledger l
    cross join (select coalesce((select timezone from outbound_policy), 'America/Sao_Paulo') as zone) z
    where (l.at at time zone z.zone)::date between $1::date and $2::date`;
  const range = [from, to];
  // Run these queries in series because they share the transaction connection.
  const byDay = await q.many<{ day: string; microcents: string; seconds: number; unmeasured: number; estimated: number }>(
    `select to_char((l.at at time zone z.zone)::date, 'YYYY-MM-DD') as day, coalesce(sum(l.cost_microcents), 0)::text as microcents, sum(l.seconds)::int as seconds,
            ${UNMEASURED_COUNT} as unmeasured, ${ESTIMATED_COUNT} as estimated
       ${scope} group by 1 order by 1`,
    range,
  );
  // Each ledger entry belongs to the agent for that segment (`LEDGER_AGENT`). When a call transfers from A
  // to B, B's segment never counts toward A. `calls` counts calls with a ledger entry for the agent, so a
  // transfer can count for multiple agents and the listed call counts can add up to more than the number of
  // calls. Cost totals still match because each entry belongs to only one agent. Join `calls` with
  // `left join` because an agent test entry (slice 7b) has no call. `join` would drop those entries and
  // prevent the agent costs from matching the monthly total.
  const byAgent = await q.many<{ agentId: string | null; name: string | null; microcents: string; calls: number; unmeasured: number; estimated: number }>(
    `select ${LEDGER_AGENT} as "agentId", a.name, coalesce(sum(l.cost_microcents), 0)::text as microcents, count(distinct l.call_id)::int as calls,
            ${UNMEASURED_COUNT} as unmeasured, ${ESTIMATED_COUNT} as estimated
       from usage_ledger l left join calls c on c.id = l.call_id left join agents a on a.id = ${LEDGER_AGENT}
       cross join (select coalesce((select timezone from outbound_policy), 'America/Sao_Paulo') as zone) z
      where (l.at at time zone z.zone)::date between $1::date and $2::date group by 1, 2 order by 3 desc`,
    range,
  );
  // Engine minutes measure the time spent handling segments, rather than ledger `seconds`, which reports the
  // engine's billable usage. OpenAI Realtime bills by token and reports zero seconds (issue #244). The first
  // segment runs from answer to the first transfer with the call's engine (`calls.engine`). For calls
  // through URA, `answered_at` is when URA answered (slice 1e). Menu time does not count toward the engine.
  // The first segment starts with event `call_answered`, when IA answered. Without `ivr_started`, or for a
  // URA call that never reached IA (without `call_answered`), it starts at `answered_at` as before. Each
  // transfer starts a segment with the engine in event `agent_handoff` and ends at the next transfer or the
  // end of the call. Without a transfer, the entire call counts. Transfers logged before slice 4c lack an
  // engine and the agent's current engine may have changed, so the full call counts for the engine that
  // answered. Count the call on the day it ends in the organization's time zone, as in the other totals.
  // This keeps a call with ledger entries on two days (such as an outcome classified after midnight) from
  // appearing in full on both. The live analyst (R6) writes entries with `source = 'analyst'` and the
  // decision model in `engine`, as the speech filter does. The analyst has its own row for `source` and no
  // minutes because it handles no segments. The agent test (slice 7b) writes entries with `source = 'test'`
  // and no call. They also get a separate row with no minutes, using `source`.
  const byEngine = await q.many<{ engine: string; source: string | null; pieceLine: boolean; microcents: string; seconds: number; unmeasured: number; estimated: number }>(
    `with scoped as (select l.engine, l.source, ${PIECE_LINE} as piece_line, l.call_id, l.cost_microcents, l.cost_measured, l.cost_estimated ${scope}),
          ended as (
            select c.id, c.engine, c.ended_at,
                   case when exists (select 1 from call_events i where i.call_id = c.id and i.kind = 'ivr_started')
                        then coalesce((select min(a.at) from call_events a where a.call_id = c.id and a.kind = 'call_answered'), c.answered_at)
                        else c.answered_at end as starts_at,
                   exists (select 1 from call_events h where h.call_id = c.id and h.kind = 'agent_handoff' and not (h.payload ? 'engine')) as untold
              from calls c
             cross join (select coalesce((select timezone from outbound_policy), 'America/Sao_Paulo') as zone) z
             where c.answered_at is not null and c.ended_at is not null
               and (c.ended_at at time zone z.zone)::date between $1::date and $2::date),
          legs as (
            select e.id as call_id, e.engine, e.starts_at, 0::bigint as seq, e.ended_at from ended e
            union all
            select h.call_id, h.payload->>'engine', h.at, h.id, e.ended_at
              from call_events h join ended e on e.id = h.call_id
             where h.kind = 'agent_handoff' and not e.untold),
          timed as (
            select engine, starts_at, coalesce(lead(starts_at) over (partition by call_id order by seq), ended_at) as ends_at from legs),
          answered as (
            select engine, coalesce(sum(extract(epoch from (ends_at - starts_at))), 0)::int as seconds from timed group by 1)
     select s.engine, s.source, s.piece_line as "pieceLine", coalesce(sum(s.cost_microcents), 0)::text as microcents, coalesce(a.seconds, 0)::int as seconds,
            count(*) filter (where not s.cost_measured)::int as unmeasured, count(*) filter (where s.cost_estimated)::int as estimated
       from scoped s left join answered a on a.engine = s.engine and s.source is null
      group by s.engine, s.source, s.piece_line, a.seconds order by coalesce(sum(s.cost_microcents), 0) desc`,
    range,
  );
  // Sum `packages/core` as in the installation overview and monthly cap.
  const total = await costTotal(q, { from, to });
  const engines = new Map((await listEngines()).map((engine) => [engine.id, engine]));
  // The speech filter and analyst write the decision model to `engine`, which supplies the name and price.
  const deciders = new Map((await listDecisionModels()).map((model) => [model.id, model]));
  const pieceOf = (id: string) => engines.get(id) ?? deciders.get(id);
  // Components write `<peça>:<id>` in `engine` with the segment's agent (`PIECE_LINE`, slice 5c). The
  // component name comes from its directory, and the ledger row identifies it. Classification by a brain
  // with no agent remains separate. Brain prices come from the organization's model list, and voice prices
  // depend on the model. Omit price date and source here. These components handle no call segments and have
  // no minutes.
  const labelOfPiece = await pieceLabels();
  return {
    from,
    to,
    // Round the overall sum once instead of rounding each engine subtotal before adding. This avoids a cent
    // of rounding error and agrees with the period ledger.
    totalCents: centsOf(total.microcents),
    // Each total includes the count of entries without measured costs. A zero there does not indicate free
    // usage. The panel shows "não medido" when the count exceeds zero.
    unmeasuredCount: total.unmeasuredCount,
    // Also count entries with estimated costs. Estimates are included and favor the high side. The panel
    // shows "inclui estimativa".
    estimatedCount: total.estimatedCount,
    // `billedSeconds` measures the usage reported by engines for billing (OpenAI Realtime reports tokens
    // rather than seconds). `callSeconds` measures call duration.
    byDay: byDay.map((row) => ({ day: row.day, costCents: centsOf(row.microcents), billedSeconds: row.seconds, unmeasuredCount: row.unmeasured, estimatedCount: row.estimated })),
    byAgent: byAgent.map((row) => ({ agentId: row.agentId, name: row.name, costCents: centsOf(row.microcents), calls: row.calls, unmeasuredCount: row.unmeasured, estimatedCount: row.estimated })),
    byEngine: byEngine.map((row) => {
      const piece = row.pieceLine ? pieceOfLedger(row.engine) : null;
      return {
      engine: row.engine,
      // `analyst` for live analyst entries and `test` for agent test entries (slice 7b). Null for voice,
      // filtering, and classification.
      source: row.source === "analyst" || row.source === "test" ? row.source : null,
      costCents: centsOf(row.microcents),
      callSeconds: row.seconds,
      unmeasuredCount: row.unmeasured,
      estimatedCount: row.estimated,
      // The pipeline component for the entry (`transcriber`, `brain`, or `synthesizer`). Null for other
      // entries.
      piece: piece?.kind ?? null,
      label: piece ? (labelOfPiece(piece.kind, piece.id) ?? piece.id) : (pieceOf(row.engine)?.label ?? row.engine),
      priceCheckedOn: piece ? null : (pieceOf(row.engine)?.pricing.checkedOn ?? null),
      priceSource: piece ? null : (pieceOf(row.engine)?.pricing.source ?? null),
      };
    }),
  };
});