import { withOrg } from "@deskvoice/core";
import { SIMULATED_PREFIX, type SimulatedScript } from "@deskvoice/voice-engine";
import { startCallSession, type CallSession, type CallSessionDeps } from "./call-session";
import { DEMO_NOTE_TOOL, DEMO_TOOLS, demoScript } from "./demo-script";
import { createSimulatedTransport, type SimulatedTransport } from "./simulated-transport";
import type { Schedule } from "./transport";

export type SimulatedCall = { callId: string; session: CallSession; transport: SimulatedTransport } | { code: string; message: string };

/**
 * Creates a call without telephony using a simulated transport and `simulated` engine with the
 * supplied or default demo script. Returns once the call is created and continues asynchronously
 * through `session.done`.
 */
export async function startSimulatedCall(
  deps: CallSessionDeps,
  input: { organizationId: string; agentId: string; fromE164?: string | null },
  options: { script?: SimulatedScript; tools?: string[]; transportSchedule?: Schedule } = {},
): Promise<SimulatedCall> {
  const { organizationId, agentId } = input;
  const created = await withOrg(deps.db, organizationId, async (q) => {
    const agent = await q.one<{ greeting: string | null; transfer_to_e164: string | null; tools: string[] }>("select greeting, transfer_to_e164, tools from agents where id = $1", [agentId]);
    if (!agent) return null;
    const call = await q.one<{ id: string }>(
      // An optional caller number makes the simulation appear in number history, marked simulated
      // by `channel`, without counting toward transfer or voicemail notification rules.
      "insert into calls (organization_id, agent_id, direction, channel, status, engine, from_e164, started_at) values ($1, $2, 'inbound', 'simulated', 'ringing', 'simulated', $3, $4) returning id",
      [organizationId, agentId, input.fromE164 ?? null, deps.clock.now()],
    );
    if (!call) throw new Error("Simulated call was not created");
    return { callId: call.id, agent };
  });
  if (!created) return { code: "agent_not_found", message: "This agent does not exist in this organization." };

  // Offer and execute the note tool only when the agent has enabled it.
  const note = created.agent.tools.includes(DEMO_NOTE_TOOL);
  const script = options.script ?? demoScript({ greet: !created.agent.greeting, canTransfer: created.agent.transfer_to_e164 !== null, note });
  const transport = createSimulatedTransport({ schedule: options.transportSchedule });
  const session = startCallSession(deps, {
    organizationId,
    callId: created.callId,
    agentId,
    transport,
    started: { channel: "simulated" },
    overrides: { engineId: "simulated", instructions: SIMULATED_PREFIX + JSON.stringify(script), tools: options.tools ?? (note ? [...DEMO_TOOLS, DEMO_NOTE_TOOL] : DEMO_TOOLS) },
  });
  return { callId: created.callId, session, transport };
}
