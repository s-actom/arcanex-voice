import { handle } from "../../../../../../server/context";
import { confirmTranscriber, offeredTranscriber, removeTranscriberConsent, transcriberConsentInput } from "../../../../../../server/transcribers";

/**
 * Record consent that caller audio goes to the transcription provider (section 9.1, slice 6) using
 * `confirmedProvider`. Without it, return 422 and save nothing. The component has no key of its own to save,
 * since OpenAI uses the engine's key, so confirmation has its own route.
 */
export const PUT = handle({ support: false, body: transcriberConsentInput, configure: true }, async ({ q, params, body, deps, session }) => {
  await confirmTranscriber(q, deps, session, await offeredTranscriber(params.transcriber ?? ""), body);
  return { confirmed: true };
});

/** Remove confirmation so the pipeline can no longer start with this transcription component. The receipt stays in the Log. */
export const DELETE = handle({ configure: true }, async ({ q, params }) => {
  await removeTranscriberConsent(q, await offeredTranscriber(params.transcriber ?? ""));
  return { confirmed: false };
});
