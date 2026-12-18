import { describe, expect, it } from "vitest";
import { speechFilterQuestions } from "../speech-filter";
import jev, { estimatedInputTokens, JEV_PRICING } from "./jev";

const KEY = "jev-test-key-que-nunca-aparece";
const input = { state: "Agent: Em que cidade?\nCaller: moro em meu dom", questions: speechFilterQuestions("moro em meu dom", ["Mendonça", "Betim"]) };

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Stub `fetch` records requests and returns the test’s response. `hang` settles only on abort. */
function fakeFetch(reply: { status: number; body?: unknown } | "hang" | "network") {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, method: init.method ?? "GET", headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (reply === "network") throw new TypeError("fetch failed");
    if (reply === "hang") {
      return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {}), { status: reply.status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

/** Manual scheduler whose deadline fires only when the test advances it. */
function manualDeadline() {
  const fns: Array<() => void> = [];
  return { schedule: (fn: () => void) => (fns.push(fn), () => undefined), expire: () => fns.splice(0).forEach((fn) => fn()), delays: fns };
}

const okBody = {
  model: "jev-1.14.0",
  answers: {
    background: { type: "noul", noul: 0.97 },
    finished: { type: "noul", noul: 0.4 },
    reading: { type: "choice", choice: "Mendonça", confidence: 0.91, probabilities: { Mendonça: 0.91, Betim: 0.02, nenhum: 0.07 } },
  },
  usage: { input_tokens: 512, output_tokens: 3 },
};

describe("Jev request", () => {
  it("POSTs to /v1/systemone with Bearer authentication, state, and Jev-formatted questions", async () => {
    const { fetch, sent } = fakeFetch({ status: 200, body: okBody });
    const result = await jev.decide(KEY, input, { fetch });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: "https://api.typesafe.ai/v1/systemone", method: "POST", headers: { authorization: `Bearer ${KEY}` } });
    expect(sent[0]?.body).toEqual({
      model: "jev-latest",
      state: input.state,
      questions: {
        background: { type: "noul", instructions: input.questions.background?.instruction },
        finished: { type: "noul", instructions: input.questions.finished?.instruction },
        reading: { type: "choice", instructions: input.questions.reading?.instruction, criteria: input.questions.reading?.kind === "choice" ? input.questions.reading.options : null },
      },
    });
    expect(result).toMatchObject({
      ok: true,
      model: "jev-1.14.0",
      usage: { inputTokens: 512, outputTokens: 3 },
      answers: {
        background: { kind: "noul", value: 0.97 },
        finished: { kind: "noul", value: 0.4 },
        reading: { kind: "choice", choice: "Mendonça", confidence: 0.91 },
      },
    });
  });

  it("prices 512 input tokens at US$ 0.042 per million with free output using the configured rate", async () => {
    const { fetch } = fakeFetch({ status: 200, body: okBody });
    const result = await jev.decide(KEY, input, { fetch });
    expect(JEV_PRICING).toMatchObject({ checkedOn: "2026-11-16", source: expect.stringContaining("docs.typesafe.ai/models") });
    // 512 × 4,2 centavos / 1e6 = 0,0021504 centavo = 2150 micro-centavos (arredondado).
    expect(result.costMicrocents).toBe(2150);
    expect(result.costCents).toBe(1);
  });

  it("uses the selected option’s probability if confidence is missing", async () => {
    const body = { ...okBody, answers: { ...okBody.answers, reading: { type: "choice", choice: "Mendonça", probabilities: { Mendonça: 0.83, nenhum: 0.17 } } } };
    const result = await jev.decide(KEY, input, { fetch: fakeFetch({ status: 200, body }).fetch });
    expect(result.ok && result.answers.reading).toMatchObject({ kind: "choice", confidence: 0.83 });
  });
});

describe("Jev does not throw and keeps the key out of returned data", () => {
  const cases: Array<[string, Parameters<typeof fakeFetch>[0], string, number | null]> = [
    ["chave recusada (401)", { status: 401, body: { detail: "Invalid API key" } }, "rejected", 401],
    ["limite (429)", { status: 429, body: { detail: "rate" } }, "rate_limited", 429],
    ["sobrecarga (529)", { status: 529, body: {} }, "provider_error", 529],
    ["pedido fora da regra (422)", { status: 422, body: { detail: [] } }, "unexpected_response", 422],
    ["sem rede", "network", "unreachable", null],
    ["corpo que não é JSON", { status: 200, body: "<html>" }, "unexpected_response", 200],
    ["resposta fora do esquema (noul acima de 1)", { status: 200, body: { ...okBody, answers: { ...okBody.answers, background: { type: "noul", noul: 1.2 } } } }, "unexpected_response", 200],
    ["falta a resposta de uma pergunta", { status: 200, body: { ...okBody, answers: { background: okBody.answers.background } } }, "unexpected_response", 200],
    ["resposta de outro tipo", { status: 200, body: { ...okBody, answers: { ...okBody.answers, reading: { type: "noul", noul: 0.5 } } } }, "unexpected_response", 200],
  ];
  for (const [label, reply, failure, status] of cases) {
    it(label, async () => {
      const result = await jev.decide(KEY, input, { fetch: fakeFetch(reply).fetch });
      expect(result).toMatchObject({ ok: false, failure, status });
      expect(JSON.stringify(result)).not.toContain(KEY);
    });
  }

  it("retains billed usage from a 200 response with a missing answer", async () => {
    const body = { ...okBody, answers: { background: okBody.answers.background } };
    const result = await jev.decide(KEY, input, { fetch: fakeFetch({ status: 200, body }).fetch });
    expect(result).toMatchObject({ ok: false, usage: { inputTokens: 512 }, costMicrocents: 2150 });
  });

  it("aborts a slow request after its deadline and returns late", async () => {
    const deadline = manualDeadline();
    const pending = jev.decide(KEY, input, { fetch: fakeFetch("hang").fetch, timeoutMs: 1000, schedule: deadline.schedule });
    deadline.expire();
    expect(await pending).toMatchObject({ ok: false, failure: "late", status: null });
  });
});

describe("Jev does not report unknown cost as zero", () => {
  /** Request body without `model`: Jev-formatted `state` and questions. */
  const sentTokens = (sent: Sent[]): number => {
    const body = sent[0]?.body as { state: string; questions: Record<string, unknown> };
    return new TextEncoder().encode(JSON.stringify({ state: body.state, questions: body.questions })).length;
  };
  const expectEstimate = (result: Awaited<ReturnType<typeof jev.decide>>, sent: Sent[]) => {
    const tokens = sentTokens(sent);
    expect(tokens).toBeGreaterThan(100);
    expect(estimatedInputTokens(input.state, (sent[0]?.body as { questions: Record<string, unknown> }).questions)).toBe(tokens);
    expect(result).toMatchObject({ ok: false, costEstimated: true, usage: { inputTokens: tokens, outputTokens: 0 } });
    // Configured rate: one token per byte at 4.2 cents per million input tokens.
    expect(result.costMicrocents).toBe(Math.round(tokens * 4.2));
    expect(result.costMicrocents).toBeGreaterThan(0);
  };

  it("estimates usage from sent input if the deadline cancels the request", async () => {
    const deadline = manualDeadline();
    const { fetch, sent } = fakeFetch("hang");
    const pending = jev.decide(KEY, input, { fetch, timeoutMs: 1000, schedule: deadline.schedule });
    deadline.expire();
    const result = await pending;
    expect(result).toMatchObject({ failure: "late", status: null });
    expectEstimate(result, sent);
  });

  it("estimates usage if a response arrives but the deadline expires before processing finishes", async () => {
    const deadline = manualDeadline();
    const sent: Sent[] = [];
    // A 200 contains measured usage, but the deadline expires while reading its body. Return late and
    // estimate from sent input because the reported usage was never accepted.
    const fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, method: init.method ?? "GET", headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      const response = new Response(JSON.stringify(okBody), { status: 200 });
      Object.defineProperty(response, "text", {
        value: async () => {
          deadline.expire();
          return JSON.stringify(okBody);
        },
      });
      return response;
    }) as unknown as typeof globalThis.fetch;
    const result = await jev.decide(KEY, input, { fetch, timeoutMs: 1000, schedule: deadline.schedule });
    expect(result).toMatchObject({ failure: "late", status: 200 });
    expectEstimate(result, sent);
    expect(result.costCents).toBeGreaterThan(0);
  });

  it("estimates usage from sent input on network failure", async () => {
    const { fetch, sent } = fakeFetch("network");
    const result = await jev.decide(KEY, input, { fetch });
    expect(result).toMatchObject({ failure: "unreachable", status: null });
    expectEstimate(result, sent);
  });

  for (const [label, body] of [
    ["fora da forma: corpo que não é JSON", "<html>"],
    ["fora da forma: resposta fora do esquema", { ...okBody, answers: { ...okBody.answers, background: { type: "noul", noul: 1.2 } } }],
    ["fora da forma: sem o consumo", { model: okBody.model, answers: okBody.answers }],
  ] as const) {
    it(label, async () => {
      const { fetch, sent } = fakeFetch({ status: 200, body });
      const result = await jev.decide(KEY, input, { fetch });
      expect(result).toMatchObject({ failure: "unexpected_response", status: 200 });
      expectEstimate(result, sent);
    });
  }

  it("records measured usage without the estimate marker when a request succeeds", async () => {
    const result = await jev.decide(KEY, input, { fetch: fakeFetch({ status: 200, body: okBody }).fetch });
    expect(result).toMatchObject({ ok: true, costEstimated: false, usage: { inputTokens: 512, outputTokens: 3 }, costMicrocents: 2150 });
  });

  it("uses reported measured usage on a 200 with a missing answer", async () => {
    const body = { ...okBody, answers: { background: okBody.answers.background } };
    const result = await jev.decide(KEY, input, { fetch: fakeFetch({ status: 200, body }).fetch });
    expect(result).toMatchObject({ ok: false, costEstimated: false, usage: { inputTokens: 512 }, costMicrocents: 2150 });
  });

  it("records no cost for HTTP rejection before execution", async () => {
    for (const status of [401, 429, 529, 422]) {
      const result = await jev.decide(KEY, input, { fetch: fakeFetch({ status, body: {} }).fetch });
      expect(result).toMatchObject({ ok: false, costEstimated: false, usage: {}, costMicrocents: 0 });
    }
  });
});

describe("Jev key check", () => {
  it("GET /v1/models uses no tokens and succeeds when jev-latest is listed", async () => {
    const { fetch, sent } = fakeFetch({ status: 200, body: { models: [{ name: "jev-latest", description: "x", release_date: "2026-09-15" }] } });
    expect(await jev.checkKey?.(KEY, { fetch })).toEqual({ result: "accepted", model: "jev-latest" });
    expect(sent[0]).toMatchObject({ url: "https://api.typesafe.ai/v1/models", method: "GET", headers: { authorization: `Bearer ${KEY}` } });
  });

  it("maps key rejection, missing model, and overload to the known reasons", async () => {
    expect((await jev.checkKey?.(KEY, { fetch: fakeFetch({ status: 401, body: { detail: "no" } }).fetch }))?.result).toBe("rejected");
    expect((await jev.checkKey?.(KEY, { fetch: fakeFetch({ status: 200, body: { models: [{ name: "outro" }] } }).fetch }))?.result).toBe("unexpected_response");
    expect((await jev.checkKey?.(KEY, { fetch: fakeFetch({ status: 529, body: {} }).fetch }))?.result).toBe("provider_error");
  });
});
