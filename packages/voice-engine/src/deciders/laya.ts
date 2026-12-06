/**
 * Laya (Convai Innovations) as a decision model, using the Compose `laya` service (`deploy/laya/`)
 * in the `laya` profile, on the internal network only. One POST with no SDK or key (R12 design,
 * slice 8a). Send `POST http://laya:8000/v1/decide` with `{ state, questions }`. Questions use
 * Jev's shape: `type`, `instructions`, and `criteria` for types that need them. The result is
 * `{ model, answers }` with Jev-compatible answers after the server drops extra Laya fields.
 * Nothing leaves the VPS. The image contains the weights, and the service runs locally with no
 * per-request charge. It costs memory and CPU, with consumption limited by the service's CPU cap.
 * Unavailable, still loading, or busy (503) maps to `unreachable`. The call proceeds without
 * waiting for the filter. The address is fixed so caller text can go only to this installation's
 * service. `baseUrl` is for testing. Bench accuracy (round 3, 15/11/2026) is close to chance on all
 * three questions. The panel still filters it out in `offeredModels` until slice 9 adds accuracy
 * information beside the option.
 */
import { z } from "zod";
import type { ClassifyFailure, DecideInput, DecideResult, DecisionAnswer, DecisionModel, DecisionQuestion, EnginePricing } from "../types";

const BASE_URL = "http://laya:8000";
const DEFAULT_TIMEOUT_MS = 10_000;

export const LAYA_PRICING: EnginePricing = {
  checkedOn: "2026-11-18",
  source: "Laya: runs locally in the `laya` Compose service. It uses memory and CPU and has no per-request charge",
};

const scheduleTimeout = (fn: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(fn, delayMs);
  return () => clearTimeout(timer);
};

const probability = z.number().min(0).max(1);
const answerSchema = z.union([
  z.object({ type: z.literal("noul"), noul: probability }),
  z.object({ type: z.literal("choice"), choice: z.string(), confidence: probability.optional(), probabilities: z.record(z.string(), probability).optional() }),
  z.object({ type: z.literal("score"), score: z.number(), confidence: probability.optional(), probabilities: z.record(z.string(), probability).optional() }),
]);
const responseSchema = z.object({ model: z.string(), answers: z.record(z.string(), answerSchema) });

/** Question in the format Laya expects. */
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
  return { kind: "score", score: answer.score, probabilities, confidence: answer.confidence ?? 0 };
}

/**
 * 503 means the service is loading the model or has no free slot. Callers treat either as
 * unavailable.
 */
function failureOf(status: number): ClassifyFailure {
  if (status >= 500) return "unreachable";
  return "unexpected_response";
}

const laya: DecisionModel = {
  id: "laya",
  label: "Laya (neste servidor)",
  provider: "convai",
  processingLocation: { kind: "this-server" },
  keyless: true,
  pricing: LAYA_PRICING,

  async decide(_apiKey: string, input: DecideInput, options = {}): Promise<DecideResult> {
    const started = performance.now();
    const controller = new AbortController();
    let late = false;
    const cancel = (options.schedule ?? scheduleTimeout)(() => {
      late = true;
      controller.abort();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const done = (rest: { ok: true; answers: Record<string, DecisionAnswer> } | { ok: false; failure: ClassifyFailure | "late"; status: number | null }, model = "laya"): DecideResult => ({
      model,
      usage: {},
      costCents: 0,
      costMicrocents: 0,
      latencyMs: Math.round(performance.now() - started),
      ...rest,
    });
    try {
      const questions = Object.fromEntries(Object.entries(input.questions).map(([id, question]) => [id, wireQuestion(question)]));
      let response: Response;
      let text: string;
      try {
        response = await (options.fetch ?? fetch)(`${options.baseUrl ?? BASE_URL}/v1/decide`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: input.state, questions }),
          signal: controller.signal,
        });
        text = await response.text();
      } catch {
        return done({ ok: false, failure: late ? "late" : "unreachable", status: null });
      }
      if (late) return done({ ok: false, failure: "late", status: response.status });
      if (!response.ok) return done({ ok: false, failure: failureOf(response.status), status: response.status });
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return done({ ok: false, failure: "unexpected_response", status: response.status });
      }
      const parsed = responseSchema.safeParse(body);
      if (!parsed.success) return done({ ok: false, failure: "unexpected_response", status: response.status });
      const answers: Record<string, DecisionAnswer> = {};
      for (const [id, question] of Object.entries(input.questions)) {
        const answer = parsed.data.answers[id];
        if (answer === undefined || answer.type !== question.kind) return done({ ok: false, failure: "unexpected_response", status: response.status }, parsed.data.model);
        answers[id] = ourAnswer(answer);
      }
      return done({ ok: true, answers }, parsed.data.model);
    } finally {
      cancel();
    }
  },
};

export default laya;
