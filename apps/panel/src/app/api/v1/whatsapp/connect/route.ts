import { z } from "zod";
import { handle } from "../../../../../server/context";
import { connect, readStored, type Stored } from "../../../../../server/whatsapp";

// `replace` confirms replacement for an organization that already has another connector. Without it, leave
// the connector alone.
export const POST = handle(
  { support: false, body: z.object({ replace: z.boolean().default(false) }), configure: true, after: (stored: Stored, { deps, org, session, body }) => connect(deps, org, session, stored, body.replace) },
  ({ q, deps }) => readStored(q, deps.clock.now()),
);
