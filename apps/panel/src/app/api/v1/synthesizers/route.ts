import { handle } from "../../../../server/context";
import { readSynthesizers } from "../../../../server/synthesizers";

/** Voices that require a key, with key availability and confirmation status for each. Never return the key value. */
export const GET = handle({ configure: true }, async ({ q }) => readSynthesizers(q));
