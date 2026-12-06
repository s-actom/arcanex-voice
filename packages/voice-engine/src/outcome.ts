import { z } from "zod";

/**
 * Commercial call outcome from a closed vocabulary. `unknown` is a valid result when the
 * conversation cannot support a claim about the caller. A report that guesses "not interested" from
 * "all right, thanks" is less accurate than reporting an unknown outcome.
 */
export const CALL_OUTCOMES = ["booked", "callback_requested", "message_taken", "not_interested", "info_only", "unknown"] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];

export interface OutcomeGuess {
  outcome: CallOutcome;
  /** 0 a 1, como o provedor declarou. */
  confidence: number;
  /** A fala que sustenta o palpite, copiada da conversa. Vazia em `unknown`. */
  evidence: string;
}

/** Below this confidence, the model's guess cannot support a claim about the caller. */
export const OUTCOME_MIN_CONFIDENCE = 0.6;

export const UNKNOWN_OUTCOME: OutcomeGuess = { outcome: "unknown", confidence: 0, evidence: "" };

/** Exact shape requested from the provider and accepted in response. */
export const outcomeGuess = z.object({
  outcome: z.enum(CALL_OUTCOMES),
  confidence: z.number().min(0).max(1),
  // The prompt states the quote length cap. The sent schema omits it so a long quote can be
  // shortened without rejecting an otherwise valid prediction.
  evidence: z.string().transform((evidence) => evidence.slice(0, 280)),
});

export const OUTCOME_GUESS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["outcome", "confidence", "evidence"],
  properties: {
    outcome: { type: "string", enum: CALL_OUTCOMES },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    evidence: { type: "string" },
  },
} as const;

/**
 * Same request for Google without `additionalProperties`. Gemini's `responseSchema` accepts an
 * OpenAPI subset and rejects that field. Sending the OpenAI schema there would return 400 on every
 * call and prevent classification.
 */
export const OUTCOME_GUESS_SCHEMA_GOOGLE = {
  type: "object",
  required: ["outcome", "confidence", "evidence"],
  properties: {
    outcome: { type: "string", enum: CALL_OUTCOMES },
    confidence: { type: "number" },
    evidence: { type: "string" },
  },
} as const;

/** Validates the provider's response and returns `null` for a malformed result. */
export function readOutcomeGuess(raw: unknown): OutcomeGuess | null {
  const parsed = outcomeGuess.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Applies the confidence floor and evidence requirement. Low confidence or the absence of
 * supporting speech lowers the result to `unknown`. Keep confidence and the submitted evidence so
 * evaluation can measure whether the classifier is accurate.
 */
export function settleOutcome(guess: OutcomeGuess): OutcomeGuess {
  if (guess.outcome === "unknown") return guess;
  if (guess.confidence < OUTCOME_MIN_CONFIDENCE || guess.evidence.trim() === "") {
    return { outcome: "unknown", confidence: guess.confidence, evidence: guess.evidence };
  }
  return guess;
}

/** Same task, choices, and response format for every provider. Only the transport varies. */
export function outcomePrompt(input: { transcript: string; tools: readonly string[] }): string {
  return [...outcomeInstructions(input), "", "Transcript:", input.transcript].join("\n");
}

/**
 * Outcome instructions without the transcript. The full request (`analysisPrompt`) starts with
 * these instructions.
 */
export function outcomeInstructions(input: { tools: readonly string[] }): string[] {
  const tools = input.tools.length > 0 ? input.tools.join(", ") : "none";
  return [
    "Read the call transcript and classify its business outcome.",
    "",
    "Choose one outcome:",
    "- booked: the caller scheduled an appointment or visit, or closed a deal.",
    "- callback_requested: the caller asked for a callback or said they would call back.",
    "- message_taken: the caller left a message so someone else could call back.",
    "- not_interested: the caller declined or asked not to be contacted again.",
    "- info_only: the caller asked for information and ended the call without booking.",
    "- unknown: the conversation does not support any of the other outcomes.",
    "",
    "Rules:",
    "- Use only what was said in the transcript. Do not invent details.",
    "- If you are unsure between two options, use unknown with low confidence.",
    `- Tools called during the call: ${tools}. A confirmed appointment supports booked. A failed tool call does not support it.`,
    "- In evidence, quote the caller's words supporting the outcome, up to 280 characters. Leave it empty for unknown.",
  ];
}
