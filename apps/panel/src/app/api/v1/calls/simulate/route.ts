import { z } from "zod";
import { handle } from "../../../../../server/context";
import { phone, requireActiveOrganization, requireAgent } from "../../../../../server/shapes";
import { callIdSchema, voiceRequest } from "../../../../../server/voice";

export const POST = handle(
  {
    // `from` allows an optional number for the person who called in the simulation. The simulation then
    // appears in "Este número" with the "Simulada" marker. Notices do not count it as a call.
    body: z.object({ agentId: z.uuid(), from: phone.optional() }),
    after: (_agent, { deps, session, body }) =>
      voiceRequest(deps, "POST", "/calls/simulate", callIdSchema, { organizationId: session.organizationId, agentId: body.agentId, ...(body.from && { fromE164: body.from }) }),
  },
  async ({ q, body }) => {
    await requireActiveOrganization(q);
    await requireAgent(q, body.agentId);
  },
);
