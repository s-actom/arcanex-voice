import { z } from "zod";
import { handle } from "../../../../../server/context";
import { changeService } from "../../../../../server/whatsapp";

// Install or remove the server's WhatsApp service. The panel stores a boolean request. The kit agent reads
// it and acts on it.
export const POST = handle(
  { support: false, body: z.object({ wanted: z.boolean() }), configure: true, after: (_: void, { deps, org, session, body }) => changeService(deps, org, session, body.wanted) },
  async () => undefined,
);
