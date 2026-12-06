import type { Brain } from "@deskvoice/voice-engine/brain";
import { z } from "zod";
import { handle, notFound } from "../../../../../../server/context";
import { findBrain, removeBrainKey, saveBrainKey, testBrainKey } from "../../../../../../server/brains";

interface Saved {
  brain: Brain;
  /** Test the encrypted key after saving it. The response never includes the key. */
  stored: string;
}

async function brainOf(params: Record<string, string>): Promise<Brain> {
  const brain = await findBrain(params.brain ?? "");
  if (!brain) throw notFound();
  return brain;
}

/**
 * Save the brain's key and test it by fetching the model list outside the transaction. Test failures do not
 * block saving. `check: null` means the read limit deferred the test.
 */
export const PUT = handle(
  {
    support: false,
    body: z.object({ apiKey: z.string().trim().min(1).max(500) }),
    configure: true,
    after: async ({ brain, stored }: Saved, { deps, session, org }) => {
      const test = await testBrainKey(deps, org, session.organizationId, brain, stored);
      // The key changed again during the test, so this result does not apply to the current key.
      const current = test?.saved ? test : null;
      return { configured: true, check: current?.check ?? null, modelCount: current?.models?.models.length ?? null };
    },
  },
  async ({ q, params, body, deps }): Promise<Saved> => {
    const brain = await brainOf(params);
    return { brain, stored: await saveBrainKey(q, deps, brain, body.apiKey) };
  },
);

/** Remove a chave, o último teste e a lista de modelos do cérebro. */
export const DELETE = handle({ configure: true }, async ({ q, params }) => {
  const brain = await brainOf(params);
  await removeBrainKey(q, brain);
  return { configured: false };
});
