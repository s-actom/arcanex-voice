import { recordEvent, toE164, withOrg, type Clock, type Db } from "@deskvoice/core";
import { dialString, type AriClient } from "./ari";
import type { AsteriskCalls } from "./asterisk-transport";
import { messageOf, type Logger } from "./log";
import { checkOutboundAllowed } from "./outbound-policy";

export interface OutboundDeps {
  db: Db;
  ari: AriClient;
  clock: Clock;
  calls: AsteriskCalls;
  log: Logger;
}

export type OutboundResult = { callId: string } | { code: string; message: string };

/**
 * Originates an agent call to `toE164` through the single gate guarded by `checkOutboundAllowed`.
 * Record policy refusal as `refused` with `call_refused` for audit. `callBackOf` identifies the
 * original dropped call (2026-11-16-follow-up-da-ligacao-que-caiu, section 3.6). Write
 * `calls.call_back_of` on insert and check policy at dial time like any outbound call. Only
 * `call-backs.ts` can set it, and the internal API does not accept it.
 */
export async function startOutboundCall(deps: OutboundDeps, input: { organizationId: string; agentId: string; toE164: string; callBackOf?: string }): Promise<OutboundResult> {
  const { db, ari, clock, log } = deps;
  const to = toE164(input.toE164);
  if (!to) return { code: "invalid_number", message: "The destination is not a valid phone number." };

  type Line = { id: string; caller_id_e164: string | null; outbound_host: string | null };
  const prepared = await withOrg(db, input.organizationId, async (q): Promise<{ callId: string; trunk: Line } | { code: string; message: string }> => {
    const agent = await q.one<{ enabled: boolean }>("select enabled from agents where id = $1", [input.agentId]);
    if (!agent) return { code: "agent_not_found", message: "This agent does not exist in this organization." };
    if (!agent.enabled) return { code: "agent_disabled", message: "This agent is turned off." };
    // Use the line for the agent's number, or the organization's only line if the agent has no
    // number.
    const trunks = await q.many<Line>(
      `select t.id, t.caller_id_e164, t.outbound_host from trunks t
        where exists (select 1 from phone_numbers p where p.trunk_id = t.id and p.agent_id = $1)
           or not exists (select 1 from phone_numbers p where p.agent_id = $1)
        order by t.id limit 2`,
      [input.agentId],
    );
    const trunk = trunks.length === 1 ? trunks[0] : undefined;
    if (!trunk) return { code: "no_line", message: "There is no single phone line for this agent to call from. Give the agent a number in the phone line settings." };

    const decision = await checkOutboundAllowed(q, to, clock, { id: trunk.id, e164: trunk.caller_id_e164 });
    const call = await q.one<{ id: string }>(
      `insert into calls (organization_id, agent_id, direction, channel, trunk_id, from_e164, to_e164, status, end_reason, started_at, ended_at, call_back_of)
       values ($1, $2, 'outbound', 'phone', $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [input.organizationId, input.agentId, trunk.id, trunk.caller_id_e164, to, decision.allowed ? "ringing" : "refused", decision.allowed ? null : decision.code, clock.now(), decision.allowed ? null : clock.now(), input.callBackOf ?? null],
    );
    if (!call) throw new Error("Outbound call was not created");
    if (!decision.allowed) {
      await recordEvent(q, call.id, "call_refused", { reason: decision.code, message: decision.message, to }, clock.now());
      return { code: decision.code, message: decision.message };
    }
    return { callId: call.id, trunk };
  });
  if (!("callId" in prepared)) return prepared;

  const { callId, trunk } = prepared;
  // Set channel ID to call ID before originating so the voice process expects its AudioSocket.
  deps.calls.expect({ callId, channelId: callId, organizationId: input.organizationId, agentId: input.agentId, trunkId: trunk.id });
  try {
    await ari.originate({
      // An outbound address line such as Twilio dials full E.164 with `+` (#675).
      endpoint: dialString(to, trunk.id, { keepPlus: Boolean(trunk.outbound_host?.trim()) }),
      context: "deskvoice-audio",
      extension: "s",
      channelId: callId,
      callerId: trunk.caller_id_e164 ?? undefined,
      variables: { AUDIOSOCKET_UUID: callId },
    });
  } catch (error) {
    log("error", "could not originate the outbound call", { callId, error: messageOf(error) });
    // Marks the call failed because the channel never opened.
    await deps.calls.channelDestroyed(callId, messageOf(error));
    return { code: "originate_failed", message: `The telephony server could not place the call: ${messageOf(error)}` };
  }
  return { callId };
}
