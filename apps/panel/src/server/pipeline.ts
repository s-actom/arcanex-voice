import type { OrgQuery } from "@deskvoice/core";
import { pricePipeline, transcriberConsentSetting, transcriberKeySettingOf, type PipelineChoice } from "@deskvoice/voice-engine/pipeline-choice";
// Import types by path because the package index loads directory discovery that the Next bundle does not
// provide.
import type { PipelinePieceKind, ProcessingLocation } from "@deskvoice/voice-engine/types";
import { brainModelsSetting, listBrains } from "./brains";
import { ApiError, type ServerDeps } from "./context";
import { listAllSynthesizers, readConsent, synthesizerConsentSetting } from "./synthesizers";
import { listOfferedTranscribers, listTranscribers } from "./transcribers";

/** The simulated component needs no key or provider and runs only in tests and first-use verification. Real agents cannot use it. */
const SIMULATED = "simulated";

/** Reason the pipeline is disabled in this organization. */
export type PipelineUnavailable = { reason: "no_live_transcriber" | "no_transcriber_key" };

/**
 * Keep the pipeline disabled until the directory contains a real transcription component beyond the
 * test-only simulated one (slice 5b-1), and the organization has the key one uses (slice 6, with OpenAI
 * using the OpenAI Realtime engine key). When enabled, refusals `engine` and `pipeline_piece_test_only`
 * still apply.
 */
export async function pipelineUnavailable(q: OrgQuery): Promise<PipelineUnavailable | null> {
  const live = await listOfferedTranscribers();
  if (live.length === 0) return { reason: "no_live_transcriber" };
  const keyed = await q.one<{ found: boolean }>("select true as found from settings where key = any($1) limit 1", [live.map(transcriberKeySettingOf)]);
  return keyed ? null : { reason: "no_transcriber_key" };
}

const PIECE_NAMES: Record<PipelinePieceKind, string> = { transcriber: "transcriber", brain: "brain", synthesizer: "voice" };

const refuse = (code: string, piece: PipelinePieceKind, id: string, message: string, extra: Record<string, string> = {}): ApiError =>
  new ApiError(422, code, message, { piece, pieceId: id, ...extra });

const leavesServer = (location: ProcessingLocation): boolean => location.kind !== "this-server";

/**
 * Validate the pipeline selection before writing `agents.pipeline` (pipeline design, slice 5 and section
 * 9.1). A null choice for a direct engine or an absent choice needs no validation. Each refusal returns 422
 * and identifies the component in `detail` and the message.
 *
 * 1. The component is missing from the directory (`pipeline_piece_unknown`). 2. A simulated component is
 * selected outside tests (`pipeline_piece_test_only`). Only `deps.simulatedPieces` accepts it, and the
 * installation never enables that option. 3. The brain lacks `chat` (`pipeline_brain_cannot_chat`). 4. The
 * brain or voice model has no known price (`pipeline_piece_unpriced`), using the same rule as call startup
 * (`pricePipeline`, 3b-2). 5. The component sends caller data off-server without stored confirmation
 * (`pipeline_piece_unconfirmed`, section 9.1). Voice uses confirmation from slice 1b
 * (`synthesizer.<id>.consent`) and transcription uses slice 6 (`transcriber.<id>.consent`).
 *
 * Keep confirmation and prices locked until the write completes. Reject the selection if either was removed
 * during the operation.
 */
export async function requirePipeline(q: OrgQuery, deps: Pick<ServerDeps, "simulatedPieces">, choice: PipelineChoice | null | undefined): Promise<void> {
  if (choice === null || choice === undefined) return;
  const transcriber = (await listTranscribers()).find((piece) => piece.id === choice.transcriber);
  if (!transcriber) throw refuse("pipeline_piece_unknown", "transcriber", choice.transcriber, `"${choice.transcriber}" is not a known transcriber.`);
  const brain = (await listBrains()).find((piece) => piece.id === choice.brain);
  if (!brain) throw refuse("pipeline_piece_unknown", "brain", choice.brain, `"${choice.brain}" is not a known brain.`);
  const synthesizer = (await listAllSynthesizers()).find((piece) => piece.id === choice.synthesizer);
  if (!synthesizer) throw refuse("pipeline_piece_unknown", "synthesizer", choice.synthesizer, `"${choice.synthesizer}" is not a known voice.`);

  for (const [kind, id] of [
    ["transcriber", transcriber.id],
    ["synthesizer", synthesizer.id],
  ] as const) {
    if (id === SIMULATED && deps.simulatedPieces !== true)
      throw refuse("pipeline_piece_test_only", kind, id, `The simulated ${PIECE_NAMES[kind]} only serves tests: choose a real ${PIECE_NAMES[kind]} for this agent.`);
  }

  if (!brain.chat) throw refuse("pipeline_brain_cannot_chat", "brain", brain.id, `The brain "${brain.id}" cannot hold a conversation: choose another brain for the pipeline.`);

  const models = await q.one<{ value: unknown }>("select value from settings where key = $1 for share", [brainModelsSetting(brain.id)]);
  const priced = pricePipeline(choice, models?.value, synthesizer);
  if ("unpriced" in priced) {
    const { kind, id, model } = priced.unpriced;
    throw refuse(
      "pipeline_piece_unpriced",
      kind,
      id,
      kind === "brain"
        ? `The model "${model}" of the brain "${id}" has no known price: without a price, the cost of the call cannot be measured. Choose a model with a price in Settings → Brains.`
        : `The model "${model}" of the voice "${id}" has no known price: without a price, the cost of the call cannot be measured.`,
      { model },
    );
  }

  if (leavesServer(transcriber.processingLocation)) {
    const consent = readConsent((await q.one<{ value: unknown }>("select value from settings where key = $1 for share", [transcriberConsentSetting(transcriber.id)]))?.value);
    if (consent === null)
      throw refuse(
        "pipeline_piece_unconfirmed",
        "transcriber",
        transcriber.id,
        `${transcriber.label} receives the caller's audio, outside this server, and nobody has confirmed it: confirm it in the Pipeline block of the agent before choosing this transcriber.`,
      );
  }
  if (leavesServer(synthesizer.processingLocation)) {
    const consent = readConsent((await q.one<{ value: unknown }>("select value from settings where key = $1 for share", [synthesizerConsentSetting(synthesizer.id)]))?.value);
    if (consent === null)
      throw refuse(
        "pipeline_piece_unconfirmed",
        "synthesizer",
        synthesizer.id,
        `${synthesizer.label} receives the text the agent speaks on the call, outside this server, and nobody has confirmed it: confirm it in Settings → Voice before choosing this voice.`,
      );
  }
}
