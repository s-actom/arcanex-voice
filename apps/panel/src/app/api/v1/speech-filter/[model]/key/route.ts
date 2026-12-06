import type { DecisionModel } from "@deskvoice/voice-engine/types";
import { z } from "zod";
import { handle } from "../../../../../../server/context";
import { keyedModel, removeDecisionModelKey, saveDecisionModelKey, testDecisionModelKey } from "../../store";

interface Saved {
  model: DecisionModel;
  /** Test the encrypted key after saving it. The response never includes the key. */
  stored: string;
}

/**
 * Save the encrypted decision model key, then test it through its `checkKey` outside the transaction. The
 * test does not block saving. `check: null` means the test limit deferred it.
 */
export const PUT = handle(
  {
    support: false,
    body: z.object({ apiKey: z.string().trim().min(1).max(500) }),
    configure: true,
    after: async ({ model, stored }: Saved, { deps, session, org }) => ({ configured: true, check: await testDecisionModelKey(deps, org, session.organizationId, model, stored) }),
  },
  async ({ q, params, body, deps }): Promise<Saved> => {
    const model = await keyedModel(params.model ?? "");
    return { model, stored: await saveDecisionModelKey(q, deps, model, body.apiKey) };
  },
);

/** Remove the key and latest test. Refuse while the model is enabled. */
export const DELETE = handle({ configure: true }, async ({ q, params }) => {
  await removeDecisionModelKey(q, await keyedModel(params.model ?? ""));
  return { configured: false };
});
