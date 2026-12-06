import type { OrgQuery } from "@deskvoice/core";
import type { HandoffTarget } from "./types";

/**
 * Maximum number of times a call can pass between agents. On the fourth attempt,
 * `transfer_to_agent` refuses and points the agent to `transfer_to_human`. This constant is not
 * configurable because nobody requested a different value (13/11 design, section 4.2).
 */
export const MAX_AGENT_HANDOFFS_PER_CALL = 3;

/** Current agent name and available destinations for agent handoff. */
export interface HandoffTargets {
  self: { id: string; name: string } | null;
  targets: HandoffTarget[];
}

/**
 * Finds valid handoff destinations in the organization scoped by `q`. Include only existing agents
 * in the same organization, excluding the current agent. The database trigger rejects
 * cross-organization writes; this read checks again through `withOrg` and the organization name so
 * even a manually edited database cannot introduce an agent from outside the organization. Sort by
 * name for consistent instructions across calls.
 */
export async function handoffTargetsOf(q: OrgQuery, agentId: string): Promise<HandoffTargets> {
  const self = await q.one<{ id: string; name: string; agent_handoff_targets: string[] }>("select id, name, agent_handoff_targets from agents where id = $1", [agentId]);
  if (!self) return { self: null, targets: [] };
  if (self.agent_handoff_targets.length === 0) return { self: { id: self.id, name: self.name }, targets: [] };
  const rows = await q.many<{ id: string; name: string; role_label: string | null }>(
    "select id, name, role_label from agents where id = any($1::uuid[]) and organization_id = $2 and id <> $3 order by name, id",
    [self.agent_handoff_targets, q.organizationId, agentId],
  );
  return { self: { id: self.id, name: self.name }, targets: rows.map((row) => ({ id: row.id, name: row.name, roleLabel: row.role_label })) };
}

/**
 * Name of the handoff tool. The session offers it automatically when the agent has at least one
 * destination.
 */
export const TRANSFER_TO_AGENT = "transfer_to_agent";
