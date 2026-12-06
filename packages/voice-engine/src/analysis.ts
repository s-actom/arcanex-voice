import { z } from "zod";
import { CALL_OUTCOMES, outcomeGuess, outcomeInstructions, type OutcomeGuess } from "./outcome";

/**
 * Full provider request: the call outcome and analysis in one response (design
 * `docs/specs/2026-11-13-analise-da-ligacao.md`, section 3.4). The transcript is sent once in a
 * single paid request. The stored form, rubric, and score live in `@deskvoice/core`
 * (`analysis.ts`). This package depends on `core` for the public-address list that `types.ts` uses
 * to guard the classification endpoint, but repeats the rubric vocabulary here without importing
 * it. The routine's contract test (`apps/routines/src/analysis-contract.test.ts`) imports both and
 * checks that the criteria match in name and order.
 */

/** The v1 rubric criteria in rubric order, with the same IDs as `RUBRIC` in `@deskvoice/core`. */
export const ANALYSIS_CRITERIA = ["opening", "discovery", "objections", "accuracy", "closing"] as const;
export type AnalysisCriterionId = (typeof ANALYSIS_CRITERIA)[number];

const TEMPERATURES = ["cold", "warm", "hot", "unknown"] as const;
const CRITERION_STATUSES = ["met", "partial", "missed"] as const;
const OBJECTION_HANDLING = ["addressed", "partial", "ignored"] as const;

/** Maximum number of objections and maximum characters per objection field in the response. */
export const MAX_OBJECTIONS = 5;
export const MAX_OBJECTION_FIELD = 280;

/** The full request expects a larger response, so its timeout is 30 s instead of 10 s. */
export const ANALYSIS_TIMEOUT_MS = 30_000;

/**
 * Maximum transcript length for the full request. Longer transcripts keep the start and end with a
 * marker between them.
 */
export const ANALYSIS_TRANSCRIPT_LIMIT = 24_000;
const ANALYSIS_TRANSCRIPT_HEAD = 8_000;
const ANALYSIS_TRANSCRIPT_TAIL = 16_000;
export const OMITTED_TURNS_MARK = "[… speech omitted …]";

/**
 * Trims the transcript for the full request. Shortcut: the cost limit keeps the first 8 000 and
 * last 16 000 characters when the transcript exceeds 24 000. Temperature for the omitted middle
 * tends to be `unknown`. To analyze the whole call, split the transcript into more than one paid
 * request.
 */
export function clipTranscriptForAnalysis(transcript: string): string {
  if (transcript.length <= ANALYSIS_TRANSCRIPT_LIMIT) return transcript;
  return [transcript.slice(0, ANALYSIS_TRANSCRIPT_HEAD), OMITTED_TURNS_MARK, transcript.slice(-ANALYSIS_TRANSCRIPT_TAIL)].join("\n");
}

/** The provider's analysis after parsing and before checking it against the transcript. */
export interface AnalysisGuess {
  /** One entry per criterion, in rubric order. */
  criteria: { id: AnalysisCriterionId; status: (typeof CRITERION_STATUSES)[number]; evidence: string }[];
  temperature: { start: (typeof TEMPERATURES)[number]; middle: (typeof TEMPERATURES)[number]; end: (typeof TEMPERATURES)[number] };
  objections: { objection: string; quote: string; response: string; handled: (typeof OBJECTION_HANDLING)[number] }[];
  strengths: string[];
  weaknesses: string[];
  nextStep: string;
}

const temperature = z.enum(TEMPERATURES);
const criterion = z.object({ status: z.enum(CRITERION_STATUSES), evidence: z.string() });
const objectionField = z.string().max(MAX_OBJECTION_FIELD);

/**
 * The full response shape. A single object keys entries by criterion so the schema can require all
 * five, and the code determines their order. The size limits live in code and in the prompt.
 * Support for nested `maxItems` and `maxLength` has not been measured on both providers, and a
 * rejected schema would return 400 on every call. An oversized response is `unexpected_response`.
 */
const analysisResponse = outcomeGuess.extend({
  criteria: z.object(Object.fromEntries(ANALYSIS_CRITERIA.map((id) => [id, criterion])) as Record<AnalysisCriterionId, typeof criterion>),
  temperature: z.object({ start: temperature, middle: temperature, end: temperature }),
  objections: z
    .array(z.object({ objection: objectionField, quote: objectionField, response: objectionField, handled: z.enum(OBJECTION_HANDLING) }))
    .max(MAX_OBJECTIONS),
  strengths: z.array(z.string().max(200)).max(3),
  weaknesses: z.array(z.string().max(200)).max(3),
  nextStep: z.string().max(280),
});

/**
 * Reads the full response from the provider. Returns `null` if it is malformed, including an
 * invalid outcome.
 */
export function readAnalysisGuess(raw: unknown): { guess: OutcomeGuess; analysis: AnalysisGuess } | null {
  const parsed = analysisResponse.safeParse(raw);
  if (!parsed.success) return null;
  const { outcome, confidence, evidence, criteria, temperature: arc, objections, strengths, weaknesses, nextStep } = parsed.data;
  return {
    guess: { outcome, confidence, evidence },
    analysis: {
      criteria: ANALYSIS_CRITERIA.map((id) => ({ id, status: criteria[id].status, evidence: criteria[id].evidence })),
      temperature: { start: arc.start, middle: arc.middle, end: arc.end },
      objections: objections.map(({ objection, quote, response, handled }) => ({ objection, quote, response, handled })),
      strengths,
      weaknesses,
      nextStep,
    },
  };
}

const stringEnum = (values: readonly string[]) => ({ type: "string", enum: values });

/**
 * Schema for the full request. `strict` chooses between OpenAI (`additionalProperties: false` at
 * each level) and Google (omits the field).
 */
function analysisSchema(strict: boolean) {
  const object = (properties: Record<string, unknown>) => ({
    type: "object",
    ...(strict ? { additionalProperties: false } : {}),
    required: Object.keys(properties),
    properties,
  });
  const temperatureValue = stringEnum(TEMPERATURES);
  return object({
    outcome: stringEnum(CALL_OUTCOMES),
    // The Google schema omits `minimum` and `maximum`, as in the outcome-only schema.
    confidence: strict ? { type: "number", minimum: 0, maximum: 1 } : { type: "number" },
    evidence: { type: "string" },
    criteria: object(Object.fromEntries(ANALYSIS_CRITERIA.map((id) => [id, object({ status: stringEnum(CRITERION_STATUSES), evidence: { type: "string" } })]))),
    temperature: object({ start: temperatureValue, middle: temperatureValue, end: temperatureValue }),
    objections: {
      type: "array",
      items: object({ objection: { type: "string" }, quote: { type: "string" }, response: { type: "string" }, handled: stringEnum(OBJECTION_HANDLING) }),
    },
    strengths: { type: "array", items: { type: "string" } },
    weaknesses: { type: "array", items: { type: "string" } },
    nextStep: { type: "string" },
  });
}

/** For OpenAI's `strict` `response_format`. */
export const ANALYSIS_SCHEMA = analysisSchema(true);
/** For Gemini's `responseSchema`, which rejects `additionalProperties`. */
export const ANALYSIS_SCHEMA_GOOGLE = analysisSchema(false);

/**
 * The full request adds the rubric written for the model and the analysis rules to the outcome
 * request. The code calculates the score from the rubric.
 */
export function analysisPrompt(input: { transcript: string; tools: readonly string[] }): string {
  return [
    ...outcomeInstructions(input),
    "",
    "Along with the outcome, assess the agent against the following criteria. Mark each criterion met, partial or missed and quote the supporting speech in evidence:",
    "- opening: the agent introduced themselves and understood why the caller contacted them. Mark missed if the agent skipped either step.",
    "- discovery: the agent asked questions before offering or answering and confirmed their understanding. Mark missed if they answered without enough information or pushed an offer without asking.",
    "- objections: the agent addressed each objection with information and without pressure. Mark met if the caller raised no objection.",
    "- accuracy: the agent stuck to what they knew, used relevant tools when available and acknowledged uncertainty. Mark missed for fabricated information, promises they could not keep or failure to use an available relevant tool.",
    "- closing: the agent and caller agreed on a clear next step before ending the call. Mark missed if they agreed on no next step.",
    "",
    "Analysis rules:",
    "- Use only what was said in the transcript. Write any descriptive response text in the language of the call and leave quotations as spoken.",
    "- temperature: the caller's interest at the beginning, middle and end of the conversation (cold, warm or hot). Use unknown for any section where the caller did not speak.",
    `- objections: each objection raised by the caller, up to ${MAX_OBJECTIONS}. In quote, copy the caller's exact words. In response, write how the agent responded. Limit each field to ${MAX_OBJECTION_FIELD} characters. Use an empty list if there were no objections.`,
    "- strengths and weaknesses: up to 3 per list and 200 characters per item, covering how the agent handled the call.",
    "- nextStep: the next step for this caller, up to 280 characters. Leave empty if the call requires no follow-up.",
    "",
    "Transcript:",
    clipTranscriptForAnalysis(input.transcript),
  ].join("\n");
}
