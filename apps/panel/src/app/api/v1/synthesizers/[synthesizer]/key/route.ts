import type { SpeechSynthesizer } from "@deskvoice/voice-engine/types";
import { ApiError, handle } from "../../../../../../server/context";
import { offeredSynthesizer, removeSynthesizerKey, saveSynthesizerKey, storedSynthesizerKey, synthesizerKeyInput, testSynthesizerKey } from "../../../../../../server/synthesizers";

interface Saved {
  synthesizer: SpeechSynthesizer;
  /** Test the current encrypted key after saving it. The response never includes the key. */
  stored: string;
}

/**
 * Save the voice key with confirmation naming the provider (design R5, section 9.1), then test it outside
 * the transaction. Without confirmation, return 422 and save nothing. The test never blocks saving.
 * `check: null` means the test limit deferred it.
 */
export const PUT = handle(
  {
    support: false,
    body: synthesizerKeyInput,
    configure: true,
    after: async ({ synthesizer, stored }: Saved, { deps, session, org }) => ({ configured: true, check: await testSynthesizerKey(deps, org, session.organizationId, synthesizer, stored) }),
  },
  async ({ q, params, body, deps, session }): Promise<Saved> => {
    const synthesizer = await offeredSynthesizer(params.synthesizer ?? "");
    return { synthesizer, stored: await saveSynthesizerKey(q, deps, session, synthesizer, body) };
  },
);

/** Retest the saved key. The key is unchanged, so there is no confirmation or receipt. */
export const POST = handle(
  {
    configure: true,
    after: async ({ synthesizer, stored }: Saved, { deps, session, org }) => ({ configured: true, check: await testSynthesizerKey(deps, org, session.organizationId, synthesizer, stored) }),
  },
  async ({ q, params }): Promise<Saved> => {
    const synthesizer = await offeredSynthesizer(params.synthesizer ?? "");
    const stored = await storedSynthesizerKey(q, synthesizer);
    if (!stored) throw new ApiError(409, "synthesizer_key_missing", `${synthesizer.label} has no key saved.`);
    return { synthesizer, stored };
  },
);

/** Remove the key, most recent test, and confirmation. Keep the confirmation receipt in the Log. */
export const DELETE = handle({ configure: true }, async ({ q, params }) => {
  await removeSynthesizerKey(q, await offeredSynthesizer(params.synthesizer ?? ""));
  return { configured: false };
});
