import { DEFAULT_SPOKEN_LANGUAGE, agentAnalysisBrain, type AgentAnalysisBrain, callerMessageBlock, checkVocabulary, DROP_FOLLOW_UP_MESSAGE_MAX, ORGANIZATION_SUSPENDED, organizationSuspended, toE164, type OrgQuery } from "@deskvoice/core";
import { pipelineChoice } from "@deskvoice/voice-engine/pipeline-choice";
import { z } from "zod";
import { checkAnalysisBrain } from "./brains";
import { ApiError } from "./context";
import { listEngines } from "./pieces";
import { isTrunkHost } from "./trunk-host";

/**
 * For sign-in and invitations, trim and lowercase the entered email. Reject `U+0000` here (400) before
 * touching the attempt limit or database. No account contains this character, and `queryOf` would strip it
 * during lookup and merge the variant with the normalized address. Reject before route-specific rules with
 * its own reason.
 */
export const typedEmail = z
  .string()
  .trim()
  .toLowerCase()
  .max(320)
  .refine((text) => !text.includes("\u0000"), "The e-mail has a character that is not allowed.");
/** A free-form phone number becomes E.164 or fails validation. */
export const phone = z.string().transform((value, ctx) => {
  const e164 = toE164(value);
  if (e164 === null) {
    ctx.addIssue({ code: "custom", message: `"${value}" is not a valid phone number` });
    return z.NEVER;
  }
  return e164;
});
/** Names and terms the agent should expect to hear. Validate with `checkVocabulary` as the panel does. */
const vocabulary = z.array(z.string()).transform((terms, ctx) => {
  const checked = checkVocabulary(terms);
  if (!checked.ok) {
    ctx.addIssue({ code: "custom", message: checked.reason });
    return z.NEVER;
  }
  return checked.terms;
});
/** An empty or null value clears the phone number. */
export const optionalPhone = z.union([z.null(), z.literal("").transform(() => null), phone]);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((value) => (value === "" ? null : value));

export const AGENT_COLUMNS = `id, name, role_label as "roleLabel", instructions, greeting, engine, voice_id as "voiceId", language, tools,
  enabled, max_call_seconds as "maxCallSeconds", cost_ceiling_cents as "costCeilingCents", transfer_to_e164 as "transferTo", transfer_returns_to_agent as "transferReturnsToAgent", caller_idle_guard as "callerIdleGuard",
  follow_up_owner_user_id as "followUpOwnerUserId", vocabulary, listening_environment as "listeningEnvironment",
  agent_handoff_targets as "agentHandoffTargets", drop_follow_up as "dropFollowUp",
  drop_follow_up_message as "dropFollowUpMessage", analyst_id as "analystId", analysis_brain as "analysisBrain", pipeline, created_at as "createdAt", updated_at as "updatedAt"`;

const agentFields = z.object({
  name: z.string().trim().min(1).max(80),
  roleLabel: optionalText(80),
  instructions: z.string().max(20000),
  greeting: optionalText(1000),
  engine: z
    .string()
    .refine(async (id) => (await listEngines()).some((engine) => engine.id === id), "unknown voice engine")
    // The pipeline assembles components from `agents.pipeline` and is never the agent's engine (slice 5b-1).
    .refine(async (id) => !(await listEngines()).some((engine) => engine.id === id && engine.assembled === true), "the pipeline is not chosen as the agent's engine"),
  voiceId: optionalText(80),
  language: z.string().min(2).max(20),
  tools: z.array(z.string().min(1)).max(50),
  enabled: z.boolean(),
  maxCallSeconds: z.number().int().min(30).max(7200),
  costCeilingCents: z.number().int().min(0).max(100000),
  transferTo: optionalPhone,
  // If nobody answers the transfer, return the call to the agent (Vapi, slice 5a). On by default.
  transferReturnsToAgent: z.boolean(),
  // "ainda está aí?" when the caller goes quiet (Vapi, slice 9, decision B). On by default.
  callerIdleGuard: z.boolean(),
  // The person assigned follow-ups opened by the agent, or the team when null. The route checks for active
  // membership (`requireActiveOwner`) and cannot see people from other organizations.
  followUpOwnerUserId: z.uuid().nullable(),
  vocabulary,
  // Caller environment: `noisy` adjusts provider speech detection for background noise.
  listeningEnvironment: z.enum(["normal", "noisy"]),
  // Behavior when a call drops (dropped-call follow-up design, section 3.2). `whatsapp` and `call_back` go
  // through `requireDropFollowUpMode` to check the prerequisite.
  dropFollowUp: z.enum(["off", "task", "whatsapp", "call_back"]),
  // Fixed, operator-written WhatsApp text for callers. No interpolation. Empty means the default.
  dropFollowUpMessage: optionalText(DROP_FOLLOW_UP_MESSAGE_MAX),
  // Which agents this agent can hand the call to (`transfer_to_agent`). The route checks that each target is
  // another agent in the same organization (`requireHandoffTargets`). The tool stays hidden with an empty
  // list.
  agentHandoffTargets: z
    .array(z.uuid())
    .max(50)
    .transform((ids) => [...new Set(ids)]),
  // Agent's live analyst (analyst design, section 3.1), or null for none. Verify the analyst belongs to the
  // organization (`requireAnalyst`).
  analystId: z.uuid().nullable(),
  // Call analysis for this agent (R4, slice 5). Null follows the organization's choice
  // (`calls.analysis_brain`). The route validates the brain and model (`requireAnalysisBrain`) using the
  // same rule as the organization.
  analysisBrain: agentAnalysisBrain.nullable(),
  // Pipeline engine components (R5, slice 5a) in the shape read at session startup. With null, the agent
  // starts its `engine` engine as before. The route validates each component (`requirePipeline`).
  pipeline: pipelineChoice.nullable(),
});
export type AgentValues = z.output<typeof agentFields>;
// `acceptUnmeasured` applies to this request only, as in `calls.analysis_brain`, and is never stored.
export const agentPatch = agentFields.partial().extend({ acceptUnmeasured: z.boolean().optional() });
export const agentCreate = agentPatch.required({ name: true, engine: true });

export const AGENT_DEFAULTS: Omit<AgentValues, "name" | "engine"> = {
  roleLabel: null,
  instructions: "",
  greeting: null,
  voiceId: null,
  language: DEFAULT_SPOKEN_LANGUAGE,
  tools: [],
  enabled: true,
  maxCallSeconds: 600,
  costCeilingCents: 500,
  transferTo: null,
  transferReturnsToAgent: true,
  callerIdleGuard: true,
  followUpOwnerUserId: null,
  vocabulary: [],
  listeningEnvironment: "normal",
  agentHandoffTargets: [],
  dropFollowUp: "off",
  dropFollowUpMessage: null,
  analystId: null,
  analysisBrain: null,
  pipeline: null,
};

export const TRUNK_COLUMNS = `id, name, host, username, auth_mode as "authMode", caller_id_e164 as "callerId",
  match_extra as "matchExtra", outbound_host as "outboundHost", status,
  inbound_allowed as "inboundAllowed", inbound_resolved_at as "inboundResolvedAt", inbound_filter as "inboundFilter",
  inbound_seen as "inboundSeen", last_check_at as "lastCheckAt", last_error as "lastError", json_build_object('configured', secret_enc is not null) as secret`;

// Host, username, and password go into generated Asterisk configuration. Reject line breaks and characters
// that can open a section or comment.
const trunkHost = z.string().trim().refine(isTrunkHost, "must be a host name or IP (optionally with :port), an IPv6 address or a CIDR block");
const trunkFields = z.object({
  name: z.string().trim().min(1).max(80),
  host: trunkHost,
  username: z.union([z.null(), z.literal("").transform(() => null), z.string().regex(/^[^\s;[\]]{1,80}$/, "cannot contain spaces, ';' or brackets")]),
  password: z.string().regex(/^[^\r\n]{1,200}$/, "cannot be empty or contain line breaks"),
  authMode: z.enum(["register", "ip"]),
  callerId: optionalPhone,
  // One provider can deliver calls from multiple network blocks, such as a block per region. A IP trunk adds
  // them all to `identify`. On registration trunks, the blocks only allow inbound calls. With no list, use
  // `host`.
  matchExtra: z.array(trunkHost).max(16, "at most 16 extra addresses").optional(),
  // Hostname or IP for the outbound destination. Empty uses `host`.
  outboundHost: z.union([z.null(), z.literal("").transform(() => null), trunkHost]).optional(),
});
// `confirmOverlap` means the person saw the overlapping-range warning (R8, slice 10) and still wants to
// save. This request flag permits the write and is not stored.
export const trunkPatch = trunkFields.extend({ confirmOverlap: z.boolean().optional() }).partial();
export const trunkCreate = trunkPatch.required({ name: true, host: true, authMode: true });
// Toggle the inbound filter for a registration trunk (R14, contract 11). Keep it out of `trunkPatch` so
// saving the trunk form cannot change the filter.
export const trunkInboundFilter = z.object({ enabled: z.boolean() });

export const CALL_COLUMNS = `c.id, c.agent_id as "agentId", a.name as "agentName", c.direction, c.channel, c.from_e164 as "from", c.to_e164 as "to",
  c.status, c.end_reason as "endReason", c.engine, c.started_at as "startedAt", c.answered_at as "answeredAt", c.ended_at as "endedAt",
  c.cost_cents as "costCents", c.summary,
  c.outcome, c.outcome_confidence as "outcomeConfidence", c.outcome_evidence as "outcomeEvidence",
  c.analysis_score as "analysisScore", c.voicemail`;
export const CALL_STATUSES = ["ringing", "in_progress", "transferred", "completed", "failed", "refused"] as const;

/** An agent's follow-up owner must be an active team member, excluding support memberships. Reject other values with a reason. */
export async function requireActiveOwner(q: OrgQuery, userId: string | null | undefined): Promise<void> {
  if (userId === null || userId === undefined) return;
  if (!(await q.one("select 1 from users where id = $1 and kind = 'member' and disabled_at is null for share", [userId]))) {
    throw new ApiError(400, "owner_unavailable", "The follow-up owner must be an active person of this team.");
  }
}

/**
 * Mode `whatsapp` of "Quando a ligação cai" requires a WhatsApp connector and `whatsapp.trust_caller_id`
 * enabled (design section 3.5) because otherwise the message could never be sent. Mode `call_back` requires
 * outbound calling (`outbound_policy.enabled`, section 3.6). The route enforces this even if the option is
 * disabled in the panel. Recheck when acting in case the setting has changed. A callback goes through the
 * full outbound policy at dial time.
 */
export async function requireDropFollowUpMode(q: OrgQuery, mode: string | undefined): Promise<void> {
  if (mode === "call_back") {
    // Lock the policy row until the write completes. Reject the choice if it was disabled beforehand.
    const policy = await q.one<{ enabled: boolean }>("select enabled from outbound_policy for share");
    if (policy?.enabled !== true)
      throw new ApiError(400, "drop_follow_up_outbound_disabled", "Turn outbound calls on in Outbound calls, stating the purpose and the legal basis, before choosing to call the caller back.");
    return;
  }
  if (mode !== "whatsapp") return;
  const block = await callerMessageBlock(q);
  if (block === "whatsapp_not_connected") throw new ApiError(400, "drop_follow_up_whatsapp_not_connected", "Connect WhatsApp in Settings → WhatsApp before choosing to message the caller.");
  if (block === "caller_id_not_trusted")
    throw new ApiError(400, "drop_follow_up_caller_id_not_trusted", "Turn on trusting the caller's number in Settings → WhatsApp before choosing to message the caller.");
}

/**
 * Handoff targets must be other agents in this organization. `withOrg` hides agents from other
 * organizations, so return the same error as for a missing agent. Reject a handoff to the same agent. Lock
 * targets through the write so deleting one during the operation cannot cause a raw `check_violation` error.
 */
export async function requireHandoffTargets(q: OrgQuery, selfId: string | null, targets: readonly string[] | undefined): Promise<void> {
  if (!targets || targets.length === 0) return;
  if (selfId !== null && targets.includes(selfId)) {
    throw new ApiError(400, "handoff_target_invalid", "An agent cannot hand the call off to itself.");
  }
  const found = await q.many<{ id: string }>("select id from agents where id = any($1::uuid[]) for share", [targets]);
  if (found.length !== targets.length) {
    throw new ApiError(400, "handoff_target_invalid", "Every handoff target must be another agent of this organization.");
  }
}

/**
 * The agent's analyst must belong to this organization. `withOrg` hides analysts from other organizations,
 * so return the same error as for a missing analyst. Lock it through the write so deletion during the
 * operation cannot cause a raw foreign key error.
 */
export async function requireAnalyst(q: OrgQuery, analystId: string | null | undefined): Promise<void> {
  if (analystId === null || analystId === undefined) return;
  if (!(await q.one("select 1 from analysts where id = $1 for share", [analystId]))) {
    throw new ApiError(400, "analyst_invalid", "The analyst must be one of this organization.");
  }
}

/**
 * The brain selected for this agent's call analysis uses the same validation as the organization's choice
 * (`checkAnalysisBrain`). Null follows the organization, and the agent's engine needs no validation.
 */
export async function requireAnalysisBrain(q: OrgQuery, choice: AgentAnalysisBrain | null | undefined, acceptUnmeasured: boolean | undefined): Promise<void> {
  if (choice?.kind !== "brain") return;
  await checkAnalysisBrain(q, { brain: choice.brain, model: choice.model, acceptUnmeasured });
}

/**
 * The session's organization must be active. A suspended organization cannot receive browser or simulated
 * calls (section 3.3 of the R8 design). Slice 4b provides the suspended organization screen.
 */
export async function requireActiveOrganization(q: OrgQuery): Promise<void> {
  if (await organizationSuspended(q)) throw new ApiError(409, ORGANIZATION_SUSPENDED, "This organization is suspended: it does not take calls.");
}

export async function requireAgent(q: OrgQuery, agentId: string): Promise<void> {
  if (!(await q.one("select 1 from agents where id = $1", [agentId]))) throw new ApiError(404, "not_found", "Agent not found.");
}

/** Same rule as the command that creates the first owner (`create-owner`), with at least 10 characters. */
export const newPassword = z.string().min(10).max(1000);
export const roleName = z.enum(["owner", "admin", "operator"]);
