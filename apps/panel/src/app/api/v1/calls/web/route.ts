import { z } from "zod";
import { handle } from "../../../../../server/context";
import { requireActiveOrganization, requireAgent } from "../../../../../server/shapes";
import { VOICE_SOCKET_PATH, voiceRequest, webCallSchema } from "../../../../../server/voice";

// For a browser call, the panel just requests an invitation. The voice process checks whether the agent can
// answer: the agent must be enabled and its engine must support conversation and have any required key. The
// panel receives the refusal code. The invitation is bound to the session's organization and user.
export const POST = handle(
  {
    body: z.object({ agentId: z.uuid() }),
    after: async (_agent, { deps, session, body }) => {
      const call = await voiceRequest(deps, "POST", "/calls/web", webCallSchema, { organizationId: session.organizationId, agentId: body.agentId, userId: session.userId });
      return { callId: call.callId, token: call.token, ws: { path: VOICE_SOCKET_PATH } };
    },
  },
  async ({ q, body }) => {
    await requireActiveOrganization(q);
    await requireAgent(q, body.agentId);
  },
);
