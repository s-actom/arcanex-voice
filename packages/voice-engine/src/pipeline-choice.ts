import { z } from "zod";
import type { BrainPrice } from "./brain";
import type { SpeechSynthesizer, StreamingTranscriber } from "./types";

/**
 * Selection stored in `agents.pipeline` (pipeline design, section 3.3 and slice 3). The session
 * reads the shape on startup and the agent route writes it (slice 5a). A malformed value, for
 * example written by hand, blocks opening the pipeline and refuses the call with a reason.
 */
export const pipelineChoice = z.object({
  transcriber: z.string().min(1),
  brain: z.string().min(1),
  model: z.string().min(1),
  synthesizer: z.string().min(1),
  voiceId: z.string().min(1),
});
export type PipelineChoice = z.infer<typeof pipelineChoice>;

/**
 * Model price as stored by the panel in `brain.<id>.models`, using the same shape as
 * `apps/panel/src/server/brains.ts`.
 */
const cents = z.number().finite().nonnegative();
const storedBrainPrices = z.object({
  models: z.array(
    z.object({
      id: z.string(),
      price: z
        .object({
          centsPerMillionInputTokens: cents,
          centsPerMillionOutputTokens: cents,
          centsPerMillionCachedInputTokens: cents.optional(),
          source: z.string(),
          checkedOn: z.string(),
        })
        .optional(),
    }),
  ),
});

/**
 * Model price from the brain list (`brain.<id>.models`, as saved by the panel and returned by the
 * models route), or `undefined`. `pricePipeline` uses this rule, and the agent screen uses it to
 * offer only priced models (slice 5b-1).
 */
export const brainPriceOf = (brainModels: unknown, modelId: string): BrainPrice | undefined => storedBrainPrices.safeParse(brainModels).data?.models.find((model) => model.id === modelId)?.price;

/** Models in the list with known prices, in list order. */
export const pricedBrainModels = (brainModels: unknown): string[] =>
  (storedBrainPrices.safeParse(brainModels).data?.models ?? []).filter((model) => model.price !== undefined).map((model) => model.id);

/** Unpriced component and its model. */
export type UnpricedPiece = { kind: "brain" | "synthesizer"; id: string; model: string };

/**
 * Shared `pipeline_piece_unpriced` rule (3b-2) for call startup and saving an agent (slice 5a). The
 * brain price comes only from the panel's stored list (`brainModels`, the value of
 * `brain.<id>.models`). Missing or unpriced models have no known price. The synthesizer's default
 * model supplies the voice price because the selection has no synthesis model. Transcription
 * requires `pricing` and always has a price.
 */
export function pricePipeline(
  choice: Pick<PipelineChoice, "brain" | "model">,
  brainModels: unknown,
  synthesizer: Pick<SpeechSynthesizer, "id" | "defaultModel" | "pricingOf">,
): { brainPrice: BrainPrice } | { unpriced: UnpricedPiece } {
  const brainPrice = brainPriceOf(brainModels, choice.model);
  if (brainPrice === undefined) return { unpriced: { kind: "brain", id: choice.brain, model: choice.model } };
  if (synthesizer.pricingOf(synthesizer.defaultModel) === undefined) return { unpriced: { kind: "synthesizer", id: synthesizer.id, model: synthesizer.defaultModel } };
  return { brainPrice };
}

/**
 * Confirmation naming the provider (section 9.1, slice 1b) as saved by the panel in
 * `synthesizer.<id>.consent`: who confirmed and when. One shape for the panel, agent save (slice
 * 5a), and call startup (slice 5b-1). A malformed value counts as no confirmation.
 */
const storedConsent = z.object({ userId: z.string(), confirmedAt: z.string() });
export type PieceConsent = z.infer<typeof storedConsent>;
export const readConsent = (value: unknown): PieceConsent | null => storedConsent.safeParse(value).data ?? null;
/** Where the panel stores voice confirmation. Removed with the key. */
export const synthesizerConsentSetting = (id: string): string => `synthesizer.${id}.consent`;
/**
 * Where the panel stores confirmation for transcription outside the server (section 9.1, slice 6),
 * identifying the provider that receives the caller's audio. Uses the same shape as voice consent.
 * The OpenAI transcriber uses the engine's key, so its confirmation has a dedicated route and is
 * not removed with the key.
 */
export const transcriberConsentSetting = (id: string): string => `transcriber.${id}.consent`;
/**
 * Organization key used by transcription: the component's `keySetting`, or
 * `transcriber.<id>.api_key`.
 */
export const transcriberKeySettingOf = (piece: Pick<StreamingTranscriber, "id" | "keySetting">): string => piece.keySetting ?? `transcriber.${piece.id}.api_key`;
