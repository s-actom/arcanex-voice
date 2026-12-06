import { handle } from "../../../../server/context";
import { readSpeechFilter, saveSpeechFilter, speechFilterInput } from "./store";

/** Return the speech filter's enabled model, who confirmed sending data and when, and whether each model has a key. Any role can read this. */
export const GET = handle({}, ({ q }) => readSpeechFilter(q));

/** Enable, switch, or disable the filter. Owners and admins only. */
export const PUT = handle({ body: speechFilterInput, configure: true }, ({ q, body, session, deps }) => saveSpeechFilter(q, session, deps.clock.now(), body));
