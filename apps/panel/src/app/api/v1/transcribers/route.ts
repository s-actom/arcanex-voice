import { handle } from "../../../../server/context";
import { readTranscribers } from "../../../../server/transcribers";

/** List real transcription components and show whether their keys exist and whether 9.1 has been confirmed. */
export const GET = handle({ configure: true }, async ({ q }) => readTranscribers(q));
