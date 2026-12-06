import { storableJsonText, type OrgQuery } from "@deskvoice/core";
import { requireBelowLimit } from "../../../../server/limits";
import { AGENT_COLUMNS, type AgentValues } from "../../../../server/shapes";

const values = (agent: AgentValues): unknown[] => [
  agent.name,
  agent.roleLabel,
  agent.instructions,
  agent.greeting,
  agent.engine,
  agent.voiceId,
  agent.language,
  agent.tools,
  agent.enabled,
  agent.maxCallSeconds,
  agent.costCeilingCents,
  agent.transferTo,
  agent.followUpOwnerUserId,
  agent.vocabulary,
  agent.listeningEnvironment,
  agent.agentHandoffTargets,
  agent.dropFollowUp,
  agent.dropFollowUpMessage,
  agent.analystId,
  agent.analysisBrain === null ? null : storableJsonText(agent.analysisBrain),
  agent.transferReturnsToAgent,
  agent.callerIdleGuard,
  agent.pipeline === null ? null : storableJsonText(agent.pipeline),
];

/** All new agents go through this path, which always checks the organization's limit (section 3.4 of R8). */
export async function insertAgent(q: OrgQuery, agent: AgentValues) {
  await requireBelowLimit(q, "agents");
  return q.one(
    `insert into agents (organization_id, name, role_label, instructions, greeting, engine, voice_id, language, tools, enabled,
                         max_call_seconds, cost_ceiling_cents, transfer_to_e164, follow_up_owner_user_id, vocabulary,
                         listening_environment, agent_handoff_targets, drop_follow_up, drop_follow_up_message, analyst_id, analysis_brain,
                         transfer_returns_to_agent, caller_idle_guard, pipeline)
     values ($24, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20::jsonb, $21, $22, $23::jsonb) returning ${AGENT_COLUMNS}`,
    [...values(agent), q.organizationId],
  );
}

/**
 * A false `pipelineGiven` leaves `pipeline` as stored. Saving another field does not rewrite the selection,
 * including an invalid selection that the session rejects at startup with a reason.
 *
 * A false `analysisBrainGiven` leaves `analysis_brain` as stored. Saving another field does not rewrite the
 * selection, including an invalid one. The `null` of a manually stored JSON would come back as null from the
 * column, which is "segue a organização", and make the routine fall back to the organization setting.
 */
export function updateAgent(q: OrgQuery, id: string, agent: AgentValues, now: Date, given: { analysisBrain: boolean; pipeline: boolean }) {
  return q.one(
    `update agents set name = $1, role_label = $2, instructions = $3, greeting = $4, engine = $5, voice_id = $6, language = $7,
            tools = $8, enabled = $9, max_call_seconds = $10, cost_ceiling_cents = $11, transfer_to_e164 = $12,
            follow_up_owner_user_id = $13, vocabulary = $14, listening_environment = $15, agent_handoff_targets = $16,
            drop_follow_up = $17, drop_follow_up_message = $18, analyst_id = $19, analysis_brain = case when $26::boolean then $20::jsonb else analysis_brain end,
            transfer_returns_to_agent = $21, caller_idle_guard = $22, pipeline = case when $27::boolean then $23::jsonb else pipeline end, updated_at = $25
      where id = $24 returning ${AGENT_COLUMNS}`,
    [...values(agent), id, now, given.analysisBrain, given.pipeline],
  );
}
