import { z } from "zod";

/**
 * Post-call analysis (design `docs/specs/2026-11-13-analise-da-ligacao.md`, sections 3.2 to 3.4).
 * Lives in `core` because three consumers cannot import the voice engine: cleanup
 * (`purgeTranscripts`), the panel, and later delivery to ARCANEX CRM. The model reports how the agent
 * did on each criterion, and `scoreOf` computes the score.
 */

/**
 * Version 1 of the scoring rubric. What adds and deducts points for each criterion is described in
 * the panel dictionaries.
 */
export const RUBRIC = [
  { id: "opening", points: 2 },
  { id: "discovery", points: 2 },
  { id: "objections", points: 2 },
  { id: "accuracy", points: 2 },
  { id: "closing", points: 2 },
] as const;

export const RUBRIC_VERSION = 1;

export type RubricCriterionId = (typeof RUBRIC)[number]["id"];

const RUBRIC_IDS = RUBRIC.map((criterion) => criterion.id) as [RubricCriterionId, ...RubricCriterionId[]];

/** Cold, warm, hot, or no caller speech in this segment. */
export const TEMPERATURES = ["cold", "warm", "hot", "unknown"] as const;
export type Temperature = (typeof TEMPERATURES)[number];

export const CRITERION_STATUSES = ["met", "partial", "missed"] as const;
export type CriterionStatus = (typeof CRITERION_STATUSES)[number];

export const OBJECTION_HANDLING = ["addressed", "partial", "ignored"] as const;

const criterionId = z.enum(RUBRIC_IDS);
const criterionStatus = z.enum(CRITERION_STATUSES);
const temperature = z.enum(TEMPERATURES);
const temperatureArc = z.strictObject({ start: temperature, middle: temperature, end: temperature });

/** One criterion per rubric item, in rubric order, so the score matches the rubric displayed. */
function followsRubric(criteria: readonly { id: RubricCriterionId }[]): boolean {
  return criteria.length === RUBRIC.length && criteria.every((criterion, index) => criterion.id === RUBRIC[index]?.id);
}
const RUBRIC_ORDER = { message: `criteria must list ${RUBRIC_IDS.join(", ")}, once each, in this order` };

/** Maximum stored objections per analysis and maximum characters per objection field. */
export const MAX_OBJECTIONS = 5;
export const MAX_OBJECTION_FIELD = 280;

const objection = z.strictObject({
  objection: z.string().max(MAX_OBJECTION_FIELD),
  quote: z.string().max(MAX_OBJECTION_FIELD),
  response: z.string().max(MAX_OBJECTION_FIELD),
  handled: z.enum(OBJECTION_HANDLING),
});

/** Full analysis as stored until the retention period expires. */
export const callAnalysisSchema = z.strictObject({
  rubricVersion: z.literal(RUBRIC_VERSION),
  model: z.string().min(1),
  criteria: z.array(z.strictObject({ id: criterionId, status: criterionStatus, evidence: z.string() })).refine(followsRubric, RUBRIC_ORDER),
  temperature: temperatureArc,
  objections: z.array(objection).max(MAX_OBJECTIONS),
  strengths: z.array(z.string().max(200)).max(3),
  weaknesses: z.array(z.string().max(200)).max(3),
  nextStep: z.string().max(280),
  droppedObjections: z.number().int().min(0),
});

/** After retention expires, keep the rubric, temperature, and objection count, with no free text. */
export const purgedCallAnalysisSchema = z.strictObject({
  rubricVersion: z.literal(RUBRIC_VERSION),
  model: z.string().min(1),
  criteria: z.array(z.strictObject({ id: criterionId, status: criterionStatus })).refine(followsRubric, RUBRIC_ORDER),
  temperature: temperatureArc,
  objectionCount: z.number().int().min(0),
  purged: z.literal(true),
});

/**
 * `calls.analysis` uses one of two strict shapes. A full analysis with `purged` or a purged
 * analysis with text fails validation.
 */
export const storedCallAnalysisSchema = z.union([callAnalysisSchema, purgedCallAnalysisSchema]);

export type CallAnalysis = z.infer<typeof callAnalysisSchema>;
export type PurgedCallAnalysis = z.infer<typeof purgedCallAnalysisSchema>;
export type StoredCallAnalysis = z.infer<typeof storedCallAnalysisSchema>;

/** Provider analysis after parsing and before checking it against the transcript. */
export type CallAnalysisDraft = Omit<CallAnalysis, "droppedObjections">;

/** Fraction of the criterion's points for each status. */
const STATUS_SHARE: Record<CriterionStatus, number> = { met: 1, partial: 0.5, missed: 0 };

/**
 * Score from 0 to 10. `met` earns the criterion's 2 points, `partial` earns half, and `missed`
 * earns zero. This is the only source of `calls.analysis_score`.
 */
export function scoreOf(criteria: readonly { id: RubricCriterionId; status: CriterionStatus }[]): number {
  return criteria.reduce((sum, criterion) => {
    const rule = RUBRIC.find((candidate) => candidate.id === criterion.id);
    if (!rule) throw new Error(`Unknown rubric criterion: ${JSON.stringify(criterion.id)}`);
    return sum + rule.points * STATUS_SHARE[criterion.status];
  }, 0);
}

/** A turn in the transcript sent to the provider. `user` is the caller. */
export interface TranscriptTurn {
  speaker: "user" | "agent";
  text: string;
}

/** Lowercase with accents and punctuation removed and whitespace collapsed. */
function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Checks whether a quote appears in any turn after normalizing both. Match whole words, treating
 * boundaries as spaces, so "não" does not match "nãoo". Empty quotes never match or support
 * evidence.
 */
function appearsIn(quote: string, turns: readonly string[]): boolean {
  const needle = normalize(quote);
  if (needle === "") return false;
  return turns.some((turn) => ` ${turn} `.includes(` ${needle} `));
}

/**
 * A normalized quote shorter than this limit cannot support an objection because words such as
 * "não" and "sim" occur in ordinary conversation. Three is a working estimate without measurement.
 */
export const MIN_OBJECTION_QUOTE_WORDS = 3;

const wordCount = (text: string): number => (text === "" ? 0 : text.split(" ").length);

/**
 * Checks the provider's response against the sent transcript before writing. Drop and count in
 * `droppedObjections` any objection with a quote missing from the caller's speech or shorter than
 * `MIN_OBJECTION_QUOTE_WORDS` words. Clear missing criterion evidence to `""` and keep its status.
 * This keeps the panel from showing an objection nobody made.
 */
export function verifyAgainstTranscript(draft: CallAnalysisDraft, transcript: readonly TranscriptTurn[]): CallAnalysis {
  const callerTurns = transcript.filter((turn) => turn.speaker === "user").map((turn) => normalize(turn.text));
  const allTurns = transcript.map((turn) => normalize(turn.text));
  const objections = draft.objections.filter(
    (candidate) => wordCount(normalize(candidate.quote)) >= MIN_OBJECTION_QUOTE_WORDS && appearsIn(candidate.quote, callerTurns),
  );
  return {
    ...draft,
    criteria: draft.criteria.map((criterion) => ({ ...criterion, evidence: appearsIn(criterion.evidence, allTurns) ? criterion.evidence : "" })),
    objections,
    droppedObjections: draft.objections.length - objections.length,
  };
}
