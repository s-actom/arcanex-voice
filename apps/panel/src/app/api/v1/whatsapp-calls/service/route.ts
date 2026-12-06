import { z } from "zod";
import { handle } from "../../../../../server/context";
import { changeCallsService } from "../../../../../server/whatsapp-calls";

// Install or remove calling through WhatsApp. The panel stores a boolean request. The kit agent reads it and
// acts on it.
export const POST = handle(
  { support: false, body: z.object({ wanted: z.boolean() }), configure: true, after: (_: void, { deps, org, session, body }) => changeCallsService(deps, org, session, body.wanted) },
  async () => undefined,
);
