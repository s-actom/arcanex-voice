import { countCallerData } from "@deskvoice/core";
import { z } from "zod";
import { handle } from "../../../../../../server/context";
import { phone } from "../../../../../../server/shapes";

/**
 * Preview how much data an erasure request would remove. Deletion is irreversible, so the person confirming
 * needs the counts and must know whether erasure has to wait for an active call from this number to end.
 */
export const POST = handle({ body: z.object({ phone }), configure: true }, async ({ q, body, deps }) => ({
  phone: body.phone,
  ...(await countCallerData(q, { dir: deps.recordingsDir, phoneE164: body.phone })),
}));
