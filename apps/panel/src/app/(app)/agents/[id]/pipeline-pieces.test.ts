// Pipeline selection in the panel (slice 6b), including when the engine field enables it and what save
// sends. Use the already read `requirePipeline` for panel validation before the server 422 makes the final
// decision.
import { describe, expect, it } from "vitest";
import enCommon from "../../../../i18n/en/common";
import esCommon from "../../../../i18n/es/common";
import ptBRCommon from "../../../../i18n/pt-BR/common";
import { ApiFailure } from "../../../../ui/api";
import { withPiece } from "../../../../ui/errors";
import type { Engine } from "../../../../ui/types";
import type { PipelineBrainOption, PipelineSynthesizer, PipelineTranscriber } from "./pipeline-block";
import { choiceToSave, NO_PIECES, pipelineMissing, piecesOf, pipelineToSave, sameChoice, shownPieces, type PipelineData } from "./pipeline-pieces";

const PIPELINE = { id: "pipeline", assembled: true, unavailable: null } as Engine;
const AT = "2026-11-26T12:00:00.000Z";
const EAR: PipelineTranscriber = { id: "openai", label: "OpenAI", provider: "openai", processingLocation: { kind: "undeclared" }, keyConfigured: true, consent: { name: "Ana", at: AT } };
const BRAIN: PipelineBrainOption = { id: "openai", label: "OpenAI", chat: true, configured: true, keyCheck: { result: "accepted" } };
const VOICE: PipelineSynthesizer = { id: "elevenlabs", label: "ElevenLabs", provider: "elevenlabs", processingLocation: { kind: "undeclared" }, configured: true, consent: { name: "Ana", at: AT } };
const READY: PipelineData = { transcribers: [EAR], brains: [BRAIN], synthesizers: [VOICE] };
const PRICE = { centsPerMillionInputTokens: 5, centsPerMillionOutputTokens: 40, source: "teste", checkedOn: "2026-11-26" };
const MODELS = { models: [{ id: "sem-preco" }, { id: "modelo-a", price: PRICE }, { id: "modelo-b", price: PRICE }] };
const CHOICE = { transcriber: "openai", brain: "openai", model: "modelo-b", synthesizer: "elevenlabs", voiceId: "v-bia" };

describe("pipelineMissing: when the Engine field enables Pipeline", () => {
  it("Pipeline is available when the server reports no reason to disable it and transcription, brain, and voice are ready for the organization", () => {
    expect(pipelineMissing(PIPELINE, READY)).toBeNull();
  });

  it("The server reason takes precedence and an unrecognized reason uses the general message", () => {
    expect(pipelineMissing({ ...PIPELINE, unavailable: { reason: "no_transcriber_key" } }, READY)).toBe("no_transcriber_key");
    expect(pipelineMissing({ ...PIPELINE, unavailable: { reason: "no_live_transcriber" } }, READY)).toBe("no_live_transcriber");
    const { unavailable: _, ...unmarked } = PIPELINE;
    expect(pipelineMissing(unmarked as Engine, READY)).toBe("unknown");
  });

  it("Keeps Pipeline disabled while any request is loading", () => {
    expect(pipelineMissing(PIPELINE, { ...READY, transcribers: undefined })).toBe("loading");
    expect(pipelineMissing(PIPELINE, { ...READY, brains: undefined })).toBe("loading");
    expect(pipelineMissing(PIPELINE, { ...READY, synthesizers: undefined })).toBe("loading");
  });

  it("A component without a key or 9.1 confirmation is unavailable. The server-local component needs no confirmation", () => {
    expect(pipelineMissing(PIPELINE, { ...READY, transcribers: [{ ...EAR, consent: null }] })).toBe("transcriber_unconfirmed");
    expect(pipelineMissing(PIPELINE, { ...READY, transcribers: [{ ...EAR, keyConfigured: false }] })).toBe("transcriber_unconfirmed");
    expect(pipelineMissing(PIPELINE, { ...READY, transcribers: [{ ...EAR, consent: null, processingLocation: { kind: "this-server" } }] })).toBeNull();
    expect(pipelineMissing(PIPELINE, { ...READY, brains: [{ ...BRAIN, chat: false }] })).toBe("no_brain");
    expect(pipelineMissing(PIPELINE, { ...READY, brains: [{ ...BRAIN, keyCheck: { result: "rejected" } }] })).toBe("no_brain");
    expect(pipelineMissing(PIPELINE, { ...READY, synthesizers: [{ ...VOICE, consent: null }] })).toBe("no_voice");
    expect(pipelineMissing(PIPELINE, { ...READY, synthesizers: [{ ...VOICE, configured: false }] })).toBe("no_voice");
  });
});

describe("choiceToSave: saved fields", () => {
  it("Uses the draft components in `agents.pipeline` format", () => {
    expect(choiceToSave(CHOICE, READY, MODELS)).toEqual({ choice: CHOICE });
  });

  it("An empty choice uses the first transcription, brain, and priced model in the list. Voice needs an explicit choice", () => {
    expect(choiceToSave({ ...NO_PIECES, synthesizer: "elevenlabs", voiceId: "v-bia" }, READY, MODELS)).toEqual({ choice: { ...CHOICE, model: "modelo-a" } });
    expect(choiceToSave({ ...CHOICE, voiceId: "" }, READY, MODELS)).toEqual({ missing: "voice" });
  });

  it("A component that left the list is omitted and requires a new selection", () => {
    expect(choiceToSave({ ...CHOICE, model: "sem-preco" }, READY, MODELS)).toEqual({ missing: "model" });
    expect(choiceToSave(CHOICE, { ...READY, synthesizers: [{ ...VOICE, consent: null }] }, MODELS)).toEqual({ missing: "voice" });
    expect(choiceToSave(CHOICE, { ...READY, transcribers: [{ ...EAR, consent: null }] }, MODELS)).toEqual({ missing: "transcriber" });
    expect(choiceToSave(CHOICE, { ...READY, brains: [] }, MODELS)).toEqual({ missing: "brain" });
    expect(choiceToSave(CHOICE, READY, { models: [{ id: "sem-preco" }] })).toEqual({ missing: "model" });
    expect(choiceToSave(CHOICE, READY, undefined)).toEqual({ missing: "model" });
  });

  it("The block and the save request use the same components", () => {
    expect(shownPieces({ ...NO_PIECES, synthesizer: "elevenlabs", voiceId: "v-bia" }, READY, MODELS)).toEqual({ ...CHOICE, model: "modelo-a" });
  });

  it("Keeps a saved component that left the list and avoids showing another as the agent's choice", () => {
    const twoBrains = { ...READY, brains: [{ ...BRAIN, id: "outro" }, { ...BRAIN, keyCheck: { result: "rejected" } }] };
    expect(shownPieces(CHOICE, twoBrains, MODELS)).toEqual(CHOICE);
    expect(shownPieces(CHOICE, { ...READY, transcribers: [{ ...EAR, id: "outra" }, { ...EAR, consent: null }] }, MODELS)).toEqual(CHOICE);
    expect(shownPieces({ ...CHOICE, model: "sem-preco" }, READY, MODELS)).toEqual({ ...CHOICE, model: "sem-preco" });
    // Selecting the first item changes the draft and is included when saved.
    expect(pipelineToSave(true, { ...CHOICE, brain: "outro", model: "" }, CHOICE, twoBrains, MODELS)).toEqual({ choice: { ...CHOICE, brain: "outro", model: "modelo-a" } });
    // If one stored component is no longer listed, editing another identifies what is missing and does not
    // save the replacement.
    expect(pipelineToSave(true, { ...CHOICE, voiceId: "v-ze" }, CHOICE, twoBrains, MODELS)).toEqual({ missing: "brain" });
  });

  it("A saved selection uses `pipelineChoice` format or has no components. Saving rewrites only an edited choice", () => {
    expect(piecesOf(CHOICE)).toEqual(CHOICE);
    expect(piecesOf(null)).toEqual(NO_PIECES);
    expect(piecesOf({ transcriber: "openai" })).toEqual(NO_PIECES);
    expect(sameChoice(CHOICE, { ...CHOICE })).toBe(true);
    expect(sameChoice(null, null)).toBe(true);
    expect(sameChoice(CHOICE, null)).toBe(false);
    expect(sameChoice(null, CHOICE)).toBe(false);
    for (const key of Object.keys(CHOICE) as (keyof typeof CHOICE)[]) expect(sameChoice(CHOICE, { ...CHOICE, [key]: "outra" })).toBe(false);
  });
});

describe("pipelineToSave: sends the choice only when it changes", () => {
  const TWO_EARS = { ...READY, transcribers: [{ ...EAR, id: "outra" }, { ...EAR, consent: null }] };

  it("Saving another field omits `pipeline` and ignores a saved component that left the list", () => {
    expect(pipelineToSave(true, CHOICE, CHOICE, READY, MODELS)).toEqual({ unchanged: true });
    expect(pipelineToSave(true, CHOICE, CHOICE, { ...READY, transcribers: [{ ...EAR, consent: null }] }, MODELS)).toEqual({ unchanged: true });
    expect(pipelineToSave(true, CHOICE, CHOICE, { ...READY, synthesizers: [{ ...VOICE, consent: null }] }, MODELS)).toEqual({ unchanged: true });
    expect(pipelineToSave(true, CHOICE, CHOICE, { ...READY, brains: [{ ...BRAIN, keyCheck: { result: "rejected" } }] }, MODELS)).toEqual({ unchanged: true });
    expect(pipelineToSave(true, CHOICE, CHOICE, READY, undefined)).toEqual({ unchanged: true });
  });

  it("Saving another field leaves the saved choice intact when its replacement is first on the list", () => {
    expect(pipelineToSave(true, CHOICE, CHOICE, TWO_EARS, MODELS)).toEqual({ unchanged: true });
  });

  it("Validates and sends the changed choice. A missing component blocks saving", () => {
    expect(pipelineToSave(true, { ...CHOICE, model: "modelo-a" }, CHOICE, READY, MODELS)).toEqual({ choice: { ...CHOICE, model: "modelo-a" } });
    expect(pipelineToSave(true, { ...CHOICE, voiceId: "" }, CHOICE, READY, MODELS)).toEqual({ missing: "voice" });
    expect(pipelineToSave(true, CHOICE, null, READY, MODELS)).toEqual({ choice: CHOICE });
    expect(pipelineToSave(true, CHOICE, null, { ...READY, transcribers: [{ ...EAR, consent: null }] }, MODELS)).toEqual({ missing: "transcriber" });
  });

  it("Leaving Pipeline sends `null` only if the agent previously used Pipeline", () => {
    expect(pipelineToSave(false, CHOICE, CHOICE, READY, MODELS)).toEqual({ choice: null });
    expect(pipelineToSave(false, NO_PIECES, null, READY, MODELS)).toEqual({ unchanged: true });
  });
});

describe("Pipeline validation errors from the server appear in all three languages", () => {
  const CODES = ["pipeline_piece_unknown", "pipeline_piece_test_only", "pipeline_brain_cannot_chat", "pipeline_piece_unpriced", "pipeline_piece_unconfirmed"] as const;

  it.each([
    ["pt-BR", ptBRCommon, "o cérebro", "a voz"],
    ["en", enCommon, "the brain", "the voice"],
    ["es", esCommon, "el cerebro", "la voz"],
  ] as const)("In %s, each code has its own message with the `detail` component in place of {piece}", (_, common, brain, voice) => {
    for (const code of CODES) {
      expect(common.errors[code]).toBeTruthy();
      expect(common.errors[code]).not.toBe(common.errors.fallback);
    }
    const unpriced = withPiece(common.errors.pipeline_piece_unpriced, new ApiFailure("pipeline_piece_unpriced", "x", 422, { piece: "brain", pieceId: "openai", model: "m" }), common.pipelinePieces);
    expect(unpriced).toContain(brain);
    expect(unpriced).not.toContain("{piece}");
    const unconfirmed = withPiece(common.errors.pipeline_piece_unconfirmed, new ApiFailure("pipeline_piece_unconfirmed", "x", 422, { piece: "synthesizer", pieceId: "elevenlabs" }), common.pipelinePieces);
    expect(unconfirmed).toContain(voice);
    // With no component in `detail` or one missing from the dictionary, use "a peça" without exposing the
    // code.
    const bare = withPiece(common.errors.pipeline_piece_unknown, new ApiFailure("pipeline_piece_unknown", "x", 422, { piece: "peca-xyz" }), common.pipelinePieces);
    expect(bare).toContain(common.pipelinePieces.piece);
    expect(bare).not.toContain("peca-xyz");
  });
});
