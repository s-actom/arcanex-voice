import { MICROCENTS_PER_CENT } from "@deskvoice/voice-engine/pricing";

/**
 * Round to cents once. Sum in the ledger's exact unit (microcents) because classifying a call costs less
 * than a cent. Rounding each row before summing cost thirty times the listed price per read.
 */
export const centsOf = (microcents: string | number): number => Math.round(Number(microcents) / MICROCENTS_PER_CENT);

/**
 * Agent for each ledger entry (`usage_ledger l` with the entry call's `calls c`, always through
 * `left join`). Agent tests have no call and keep their `agent_id`. Since transfers between agents (slice
 * 4a), each measurement belongs to the agent for the segment it came from. Entries without a segment fall
 * back to the answering agent. That includes pre-4a entries with null `agent_id` and post-call recording
 * transcription and classification. Deleting an agent clears `agent_id` (`on delete set null`). The entry
 * falls back to the answering agent, or "Agente apagado" if that agent is also deleted. For a deleted
 * transfer recipient, its segment cost appears under the answering agent rather than "Agente apagado". After
 * deletion, its entry looks like an entry without a segment because both have null `agent_id`. Timestamps
 * would be guesswork. Showing "Agente apagado" for it requires a schema change.
 */
export const LEDGER_AGENT = "coalesce(l.agent_id, c.agent_id)";

/**
 * Count entries in a ledger group (`usage_ledger l`) without measured cost (`cost_measured = false`), such
 * as unpriced models or usage that could not be measured. The database cost is zero and does not imply free
 * usage. Include the count in each `/costs` and call total through the same `group by`. The panel shows
 * "não medido" when the count exceeds zero.
 */
export const UNMEASURED_COUNT = `count(*) filter (where not l.cost_measured)::int`;

/**
 * Count entries in a ledger group (`usage_ledger l`) with estimated cost (`cost_estimated = true`, since
 * slice 7a), meaning the model request was sent but usage could not be read. An estimate counts toward the
 * total and cap and is higher than the actual cost. Return the count beside the total using the same
 * `group by`. The panel shows "inclui estimativa" when it exceeds zero.
 */
export const ESTIMATED_COUNT = `count(*) filter (where l.cost_estimated)::int`;
