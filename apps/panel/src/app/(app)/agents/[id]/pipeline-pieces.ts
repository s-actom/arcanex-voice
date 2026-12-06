import { pipelineChoice, pricedBrainModels, type PipelineChoice } from "@deskvoice/voice-engine/pipeline-choice";
import type { Engine } from "../../../../ui/types";
import type { PipelineBrainOption, PipelineSynthesizer, PipelineTranscriber } from "./pipeline-block";

/**
 * Pipeline components in the agent draft (slice 6b). Empty means "a primeira da lista" for transcription,
 * brain, and priced model. Keep saved components that leave the list. Voice has no default, so the operator
 * chooses it after listening to the sample.
 */
export type PipelinePieces = Record<keyof PipelineChoice, string>;
export const NO_PIECES: PipelinePieces = { transcriber: "", brain: "", model: "", synthesizer: "", voiceId: "" };

/** The agent's saved choice. A null or malformed column yields no components. */
export const piecesOf = (stored: unknown): PipelinePieces => pipelineChoice.safeParse(stored).data ?? NO_PIECES;

/** As leituras do bloco: `undefined` enquanto carrega. */
export interface PipelineData {
  transcribers: readonly PipelineTranscriber[] | undefined;
  brains: readonly PipelineBrainOption[] | undefined;
  synthesizers: readonly PipelineSynthesizer[] | undefined;
}

const confirmed = (piece: { processingLocation: { kind: string }; consent: unknown }): boolean => piece.processingLocation.kind === "this-server" || piece.consent !== null;

/** Pipeline can use transcribers with an organization key and confirmed data sharing (9.1). */
export const usableTranscribers = (transcribers: readonly PipelineTranscriber[] | undefined): PipelineTranscriber[] =>
  (transcribers ?? []).filter((transcriber) => transcriber.keyConfigured && confirmed(transcriber));
/** Pipeline can use voices with a saved key and confirmed data sharing (9.1). */
export const usableSynthesizers = (synthesizers: readonly PipelineSynthesizer[] | undefined): PipelineSynthesizer[] =>
  (synthesizers ?? []).filter((synthesizer) => synthesizer.configured && confirmed(synthesizer));
/** Brains that support chat and have an accepted key. */
export const conversationalBrains = (brains: readonly PipelineBrainOption[] | undefined): PipelineBrainOption[] =>
  (brains ?? []).filter((brain) => brain.chat && brain.configured && brain.keyCheck?.result === "accepted");

/** Pipeline availability reason, either from the server or the missing component for this organization. */
export type PipelineMissing = "no_live_transcriber" | "no_transcriber_key" | "transcriber_unconfirmed" | "no_brain" | "no_voice" | "loading" | "unknown";

/**
 * Pipeline is ready (slice 6b) when the server reports no missing requirement and the organization has
 * confirmed transcription with a key, a chat brain with an accepted key, and a confirmed voice with a key.
 * Start with the earlier `requirePipeline` rules and also check each component's key. Voice pricing remains
 * with the server's 422 and its reason.
 */
export function pipelineMissing(pipeline: Engine, data: PipelineData): PipelineMissing | null {
  if (pipeline.unavailable === undefined) return "unknown";
  if (pipeline.unavailable !== null) return pipeline.unavailable.reason;
  if (data.transcribers === undefined || data.brains === undefined || data.synthesizers === undefined) return "loading";
  if (usableTranscribers(data.transcribers).length === 0) return "transcriber_unconfirmed";
  if (conversationalBrains(data.brains).length === 0) return "no_brain";
  if (usableSynthesizers(data.synthesizers).length === 0) return "no_voice";
  return null;
}

/**
 * An empty choice displays the first list item. A saved choice remains visible after it leaves the list,
 * such as after confirmation is cleared, its key is rejected, or its price is removed. Keep it marked as the
 * agent's choice, warn that it left the list, and reject it on save.
 */
const shown = (options: readonly string[], id: string): string => (id === "" ? (options[0] ?? "") : id);

/** The selected components shown in the block come from the draft, with empty choices filled by the first list item. */
export function shownPieces(pieces: PipelinePieces, data: PipelineData, brainModels: unknown): PipelinePieces {
  const brain = shown(ids(conversationalBrains(data.brains)), pieces.brain);
  return {
    transcriber: shown(ids(usableTranscribers(data.transcribers)), pieces.transcriber),
    brain,
    // Available models come from the displayed brain. When that brain is outside the list, `usePipelineData`
    // reads no models.
    model: shown(brainModels === undefined || !inList(conversationalBrains(data.brains), brain) ? [] : pricedBrainModels(brainModels), pieces.model),
    synthesizer: pieces.synthesizer,
    voiceId: pieces.voiceId,
  };
}

const ids = (options: readonly { id: string }[]): string[] => options.map((option) => option.id);
/** Whether the block offers the component in its list. */
export const inList = (options: readonly { id: string }[], id: string): boolean => options.some((option) => option.id === id);

/** The choice to save or the missing component if it is empty or outside the list. */
export function choiceToSave(pieces: PipelinePieces, data: PipelineData, brainModels: unknown): { choice: PipelineChoice } | { missing: "transcriber" | "brain" | "model" | "voice" } {
  const choice = shownPieces(pieces, data, brainModels);
  if (!inList(usableTranscribers(data.transcribers), choice.transcriber)) return { missing: "transcriber" };
  if (!inList(conversationalBrains(data.brains), choice.brain)) return { missing: "brain" };
  if (brainModels === undefined || !pricedBrainModels(brainModels).includes(choice.model)) return { missing: "model" };
  if (choice.voiceId === "" || !inList(usableSynthesizers(data.synthesizers), choice.synthesizer)) return { missing: "voice" };
  return { choice };
}

/** When the saved choice equals the draft, skip rewriting it. */
export const sameChoice = (a: PipelineChoice | null, b: PipelineChoice | null): boolean =>
  a === b || (a !== null && b !== null && (Object.keys(a) as (keyof PipelineChoice)[]).every((key) => a[key] === b[key]));

/**
 * In `pipeline` (slice 6b), omit an unchanged choice, send `null` when leaving Pipeline, or send the new
 * choice or its missing component. Compare the raw draft before `shownPieces` so saving another field leaves
 * the saved choice intact, even if its confirmation was removed or its key is no longer accepted.
 */
export function pipelineToSave(
  pipelineOn: boolean,
  pieces: PipelinePieces,
  saved: PipelineChoice | null,
  data: PipelineData,
  brainModels: unknown,
): { unchanged: true } | { choice: PipelineChoice | null } | { missing: "transcriber" | "brain" | "model" | "voice" } {
  if (!pipelineOn) return saved === null ? { unchanged: true } : { choice: null };
  if (saved !== null && sameChoice(pieces, saved)) return { unchanged: true };
  const toSave = choiceToSave(pieces, data, brainModels);
  return "choice" in toSave && sameChoice(toSave.choice, saved) ? { unchanged: true } : toSave;
}
