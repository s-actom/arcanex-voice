/**
 * Jev (TypeSafe AI) as a decision model: one POST with no provider SDK.
 *
 * Sources verified on 16/11/2026, following the bench check on 15/11:
 * - docs.typesafe.ai/api/system-one.md and docs.typesafe.ai/primitives.md: send
 *   `POST https://api.typesafe.ai/v1/systemone` with `Authorization: Bearer` and body
 *   `{ model, state, questions }`. Each question has `type` (`noul`, `choice`, or `score`),
 *   `instructions`, and `criteria` for the options, the yes/no values, or the rubric levels.
 *   Response is `{ model, answers, usage }` with `usage.input_tokens` and `usage.output_tokens`.
 * - docs.typesafe.ai/api/errors.md: 401 missing or invalid key, 429 rate limit, 529 overload,
 *   and 400 or 422 for invalid requests.
 * - docs.typesafe.ai/api/list-models.md: `GET /v1/models` lists the account's models without a token charge.
 * - docs.typesafe.ai/models.md: US$0.042 per million input tokens, free output. The page says the
 *   `state` and all questions count toward the request cap. It does not specify tokenization or
 *   billing on rejected requests.
 *
 * Unknown cost never means zero (R12 design, slice 7a). When a sent request has no reported usage
 * because of timeout, connection loss, or a malformed 2xx, return an estimate with `costEstimated`.
 * Count one token per byte of sent `state` and questions in the Jev format. This is the bench's
 * worst-case rule (`scripts/bancada-de-voz/filtro-na-chamada.ts`). On 16/11, actual usage was about
 * 0.6 tokens per byte, so this estimate errs high. Estimated output is zero because output is free.
 * Treat HTTP refusals outside 2xx (401, 429, 529, 400, 422) as unbilled as before. Provider billing
 * for this case was not measured.
 *
 * The privacy policy, https://typesafe.ai/legal/privacy-policy ("Last updated Nov 19, 2025", read on
 * 16/11/2026 and 17/11/2026), says under "International Visitors" that "The Services are hosted in
 * the United States". Record `US` with that page and date as the source (R12 design, slice 7b).
 * Before the policy check the value was `undeclared` because product documentation names no country.
 *
 * Never return the key in an error or result or write it to logs. Report only the result code and status.
 */
import { z } from "zod";
import { byStatus, checkKeyOverHttp } from "../key-check";
import { estimateCostCents, estimateCostMicrocents } from "../pricing";
import type { ClassifyFailure, DecideInput, DecideResult, DecisionAnswer, DecisionModel, DecisionQuestion, EnginePricing, KeyCheckResult, Usage } from "../types";

const BASE_URL = "https://api.typesafe.ai";
const MODEL = "jev-latest";
const DEFAULT_TIMEOUT_MS = 10_000;

export const JEV_PRICING: EnginePricing = {
  // US$0.042 per million input tokens, or 4.2 cents.
  centsPerMillionInputTokens: 4.2,
  centsPerMillionOutputTokens: 0,
  checkedOn: "2026-11-16",
  source: "https://docs.typesafe.ai/models.md (US$0.042 per million input tokens, free output)",
};

const scheduleTimeout = (fn: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(fn, delayMs);
  return () => clearTimeout(timer);
};

const probability = z.number().min(0).max(1);
const answerSchema = z.union([
  z.object({ type: z.literal("noul"), noul: probability }),
  z.object({ type: z.literal("choice"), choice: z.string(), confidence: probability.nullable().optional(), probabilities: z.record(z.string(), probability).optional() }),
  z.object({ type: z.literal("score"), score: z.number(), confidence: probability.nullable().optional(), probabilities: z.record(z.string(), probability).optional() }),
]);
const responseSchema = z.object({
  model: z.string(),
  answers: z.record(z.string(), answerSchema),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
});
/** UTF-8 byte length for the estimate, at one token per byte. */
const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

/** Estimate request input from the serialized `state` and questions at one token per byte. */
export function estimatedInputTokens(state: DecideInput["state"], questions: Record<string, unknown>): number {
  return utf8Bytes(JSON.stringify({ state, questions }));
}

const modelsSchema = z.object({ models: z.array(z.object({ name: z.string() })) });

/** A pergunta no formato do Jev. */
function wireQuestion(question: DecisionQuestion): Record<string, unknown> {
  if (question.kind === "noul") return { type: "noul", instructions: question.instruction, ...(question.criteria && { criteria: question.criteria }) };
  if (question.kind === "choice") return { type: "choice", instructions: question.instruction, criteria: question.options };
  return { type: "score", instructions: question.instruction, criteria: question.levels };
}

/** Confidence for the choice: `confidence`, then the selected choice's probability, then zero. */
function ourAnswer(answer: z.infer<typeof answerSchema>): DecisionAnswer {
  if (answer.type === "noul") return { kind: "noul", value: answer.noul };
  const probabilities = answer.probabilities ?? {};
  if (answer.type === "choice") return { kind: "choice", choice: answer.choice, probabilities, confidence: answer.confidence ?? probabilities[answer.choice] ?? 0 };
  return { kind: "score", score: answer.score, probabilities, confidence: answer.confidence ?? probabilities[String(answer.score)] ?? 0 };
}

function failureOf(status: number): ClassifyFailure {
  // Jev overload returns 529. The provider replied and reported an error on its side.
  if (status === 529) return "provider_error";
  const result = byStatus(status);
  return result === "accepted" || result === "not_needed" ? "unexpected_response" : result;
}

const jev: DecisionModel = {
  id: "jev",
  label: "Jev (TypeSafe)",
  provider: "typesafe",
  // Source: the policy's "International Visitors" section, read on 16/11/2026 (see the file
  // header).
  processingLocation: { kind: "country", country: "US", source: { url: "https://typesafe.ai/legal/privacy-policy", checkedOn: "2026-11-16" } },
  pricing: JEV_PRICING,

  async decide(apiKey: string, input: DecideInput, options = {}): Promise<DecideResult> {
    const model = options.model ?? MODEL;
    const started = performance.now();
    const controller = new AbortController();
    let late = false;
    const cancel = (options.schedule ?? scheduleTimeout)(() => {
      late = true;
      controller.abort();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const questions = Object.fromEntries(Object.entries(input.questions).map(([id, question]) => [id, wireQuestion(question)]));
    const done = (usage: Usage, rest: { ok: true; answers: Record<string, DecisionAnswer> } | { ok: false; failure: ClassifyFailure | "late"; status: number | null }, answeredModel = model, costEstimated = false): DecideResult => ({
      model: answeredModel,
      usage,
      costCents: estimateCostCents(JEV_PRICING, usage),
      costMicrocents: estimateCostMicrocents(JEV_PRICING, usage),
      costEstimated,
      latencyMs: Math.round(performance.now() - started),
      ...rest,
    });
    // A request went out without reported usage. Estimate input from what was sent and use zero
    // output.
    const estimated = (rest: { ok: false; failure: ClassifyFailure | "late"; status: number | null }): DecideResult =>
      done({ inputTokens: estimatedInputTokens(input.state, questions), outputTokens: 0 }, rest, model, true);
    try {
      let response: Response;
      let text: string;
      try {
        response = await (options.fetch ?? fetch)(`${options.baseUrl ?? BASE_URL}/v1/systemone`, {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model, state: input.state, questions }),
          signal: controller.signal,
        });
        text = await response.text();
      } catch {
        // No response because of timeout or network failure. Nothing was read, but the request may
        // have incurred a charge.
        return estimated({ ok: false, failure: late ? "late" : "unreachable", status: null });
      }
      if (late) return estimated({ ok: false, failure: "late", status: response.status });
      if (!response.ok) return done({}, { ok: false, failure: failureOf(response.status), status: response.status });
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return estimated({ ok: false, failure: "unexpected_response", status: response.status });
      }
      const parsed = responseSchema.safeParse(body);
      if (!parsed.success) return estimated({ ok: false, failure: "unexpected_response", status: response.status });
      // A 200 costs usage even if an answer is missing. Count usage in both cases.
      const usage: Usage = { inputTokens: parsed.data.usage.input_tokens, outputTokens: parsed.data.usage.output_tokens };
      const answers: Record<string, DecisionAnswer> = {};
      for (const [id, question] of Object.entries(input.questions)) {
        const answer = parsed.data.answers[id];
        if (answer === undefined || answer.type !== question.kind) return done(usage, { ok: false, failure: "unexpected_response", status: response.status }, parsed.data.model);
        answers[id] = ourAnswer(answer);
      }
      return done(usage, { ok: true, answers }, parsed.data.model);
    } finally {
      cancel();
    }
  },

  checkKey(apiKey, options = {}) {
    return checkKeyOverHttp(
      {
        url: `${options.baseUrl ?? BASE_URL}/v1/models`,
        headers: { authorization: `Bearer ${apiKey}` },
        model: options.model ?? MODEL,
        // Accept only if the requested model appears in the account's list. A list without it is
        // unexpected.
        accepted: modelsSchema.refine((body) => body.models.some((each) => each.name === (options.model ?? MODEL))),
        classify: (status): KeyCheckResult | undefined => (status === 529 ? "provider_error" : undefined),
      },
      options,
    );
  },
};

export default jev;
