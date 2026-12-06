import { z } from "zod";
import { handle } from "../../../../server/context";
import { chooseCallsAgent, observeCalls } from "../../../../server/whatsapp-calls";

// `owner` and `admin` only because the response contains the QR code used to link a device to the number.
export const GET = handle({ configure: true, after: (_, { deps, org, session }) => observeCalls(deps, org, session.organizationId, { withQr: !session.support }) }, async () => null);

// Choose which agent answers calls over WhatsApp. With null, no agent answers and the phone keeps ringing.
export const PATCH = handle(
  { body: z.object({ agentId: z.uuid().nullable() }), configure: true, after: (_: void, { deps, org, session }) => observeCalls(deps, org, session.organizationId, { withQr: !session.support }) },
  ({ q, deps, session, body }) => chooseCallsAgent(q, session, body.agentId, deps.clock.now()),
);
