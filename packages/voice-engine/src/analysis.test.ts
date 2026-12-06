import { describe, expect, it } from "vitest";
import {
  ANALYSIS_CRITERIA,
  ANALYSIS_SCHEMA,
  ANALYSIS_SCHEMA_GOOGLE,
  ANALYSIS_TIMEOUT_MS,
  OMITTED_TURNS_MARK,
  analysisPrompt,
  clipTranscriptForAnalysis,
  readAnalysisGuess,
} from "./analysis";
import gemini from "./engines/gemini-live";
import openai from "./engines/openai-realtime";
import { createSimulatedEngine } from "./engines/simulated";
import { FERRAMENTAS, OUTCOME_ONLY_BODY_BEFORE_ANALYSIS, TRANSCRICAO } from "./testing/outcome-bodies";
import type { ClassifyInput, VoiceEngine } from "./types";

/** A full valid response in the JSON text format returned by the provider. */
const resposta = (overrides: Record<string, unknown> = {}) => ({
  outcome: "booked",
  confidence: 0.9,
  evidence: "Pode marcar quinta.",
  criteria: Object.fromEntries(ANALYSIS_CRITERIA.map((id) => [id, { status: id === "closing" ? "partial" : "met", evidence: "" }])),
  temperature: { start: "warm", middle: "unknown", end: "hot" },
  objections: [{ objection: "Preço", quote: "achei caro demais", response: "Ofereceu parcelamento.", handled: "addressed" }],
  strengths: ["Confirmou o horário."],
  weaknesses: [],
  nextStep: "Lembrar na véspera.",
  ...overrides,
});

describe("readAnalysisGuess", () => {
  it("reads outcome and analysis with criteria in rubric order", () => {
    const lida = readAnalysisGuess(resposta());
    expect(lida?.guess).toEqual({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta." });
    expect(lida?.analysis.criteria.map((criterion) => criterion.id)).toEqual([...ANALYSIS_CRITERIA]);
    expect(lida?.analysis.criteria.at(-1)).toEqual({ id: "closing", status: "partial", evidence: "" });
    expect(lida?.analysis).toMatchObject({ temperature: { start: "warm", middle: "unknown", end: "hot" }, nextStep: "Lembrar na véspera." });
  });

  it("rejects a score from the model because the schema does not include it", () => {
    expect(readAnalysisGuess({ ...resposta(), score: 10 })?.analysis).not.toHaveProperty("score");
  });

  const objecao = { objection: "Preço", quote: "achei caro demais", response: "Ofereceu parcelamento.", handled: "addressed" };
  it.each([
    ["sem o desfecho", { outcome: undefined }],
    ["desfecho fora da lista", { outcome: "comprou" }],
    ["critério faltando", { criteria: { opening: { status: "met", evidence: "" } } }],
    ["status fora da lista", { criteria: Object.fromEntries(ANALYSIS_CRITERIA.map((id) => [id, { status: "ótimo", evidence: "" }])) }],
    ["temperatura fora da lista", { temperature: { start: "morno", middle: "unknown", end: "hot" } }],
    ["seis objeções", { objections: Array.from({ length: 6 }, () => objecao) }],
    ["objeção com 281 caracteres", { objections: [{ ...objecao, objection: "x".repeat(281) }] }],
    ["citação com 281 caracteres", { objections: [{ ...objecao, quote: "x".repeat(281) }] }],
    ["resposta com 281 caracteres", { objections: [{ ...objecao, response: "x".repeat(281) }] }],
    ["quatro pontos fortes", { strengths: ["a", "b", "c", "d"] }],
    ["próximo passo com 281 caracteres", { nextStep: "x".repeat(281) }],
  ])("%s is malformed", (_, overrides) => {
    expect(readAnalysisGuess(resposta(overrides))).toBeNull();
  });

  it("accepts the exact limit of five objections with 280 characters per field", () => {
    const cheia = { objection: "x".repeat(280), quote: "y".repeat(280), response: "z".repeat(280), handled: "partial" };
    expect(readAnalysisGuess(resposta({ objections: Array.from({ length: 5 }, () => cheia) }))?.analysis.objections).toHaveLength(5);
  });
});

describe("clipTranscriptForAnalysis", () => {
  it("keeps transcripts up to 24,000 characters intact", () => {
    const inteira = "a".repeat(24_000);
    expect(clipTranscriptForAnalysis(inteira)).toBe(inteira);
  });

  it("keeps the first 8,000 and last 16,000 characters with a marker between them", () => {
    const longa = `${"c".repeat(8_000)}${"m".repeat(10_000)}${"f".repeat(16_000)}`;
    expect(clipTranscriptForAnalysis(longa)).toBe(`${"c".repeat(8_000)}\n${OMITTED_TURNS_MARK}\n${"f".repeat(16_000)}`);
  });
});

describe("analysisPrompt", () => {
  it("includes the outcome request, complete rubric, citation rules, and transcript", () => {
    const prompt = analysisPrompt({ transcript: TRANSCRICAO, tools: FERRAMENTAS });
    expect(prompt).toContain("classify its business outcome");
    for (const id of ANALYSIS_CRITERIA) expect(prompt).toContain(`- ${id}:`);
    expect(prompt).toContain("copy the caller's exact words");
    expect(prompt).toContain("Use unknown for any section where the caller did not speak");
    expect(prompt).toContain("Use an empty list if there were no objections");
    expect(prompt).not.toMatch(/\bscore\b/i);
    expect(prompt.endsWith(`Transcript:\n${TRANSCRICAO}`)).toBe(true);
  });
});

describe("schemas for complete requests", () => {
  /** Percorre todo objeto do schema. */
  const objects = (node: unknown): Record<string, unknown>[] => {
    if (typeof node !== "object" || node === null) return [];
    const record = node as Record<string, unknown>;
    const own = record.type === "object" ? [record] : [];
    return [...own, ...Object.values(record).flatMap(objects)];
  };

  it("OpenAI schema is strict with additionalProperties false and every field required at every level", () => {
    const all = objects(ANALYSIS_SCHEMA);
    expect(all.length).toBeGreaterThan(5);
    for (const object of all) {
      expect(object.additionalProperties).toBe(false);
      expect(object.required).toEqual(Object.keys(object.properties as object));
    }
  });

  it("Google schema omits additionalProperties at every level and requires every field", () => {
    expect(JSON.stringify(ANALYSIS_SCHEMA_GOOGLE)).not.toContain("additionalProperties");
    for (const object of objects(ANALYSIS_SCHEMA_GOOGLE)) expect(object.required).toEqual(Object.keys(object.properties as object));
  });
});

/** A stub `fetch` captures the request and wraps JSON text in the provider response format. */
const fakeProvider = (engine: VoiceEngine, text: string) => {
  const sent: { body: string; url: string }[] = [];
  const envelope =
    engine.id === "gemini-live"
      ? { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 1_000_000 } }
      : { choices: [{ message: { content: text } }], usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } };
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body) });
    return new Response(JSON.stringify(envelope), { status: 200 });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
};

const classify = (engine: VoiceEngine, input: ClassifyInput, options: Parameters<NonNullable<VoiceEngine["classifyOutcome"]>>[2]) => {
  const run = engine.classifyOutcome;
  if (!run) throw new Error(`${engine.id} classifies the outcome`);
  return run.call(engine, "chave-de-teste", input, options);
};

describe.each([openai, gemini])("$id: provider request", (engine) => {
  const id = engine.id as keyof typeof OUTCOME_ONLY_BODY_BEFORE_ANALYSIS;
  const desfecho = JSON.stringify({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta." });

  it("advertises analysis support", () => {
    expect(engine.analyzes).toBe(true);
  });

  it.each([
    ["sem analyze", { transcript: TRANSCRICAO, tools: FERRAMENTAS }],
    ["com analyze false", { transcript: TRANSCRICAO, tools: FERRAMENTAS, analyze: false }],
  ])("outcome only (%s): preserves the previous request envelope and 10 s timeout", async (_, input) => {
    const provider = fakeProvider(engine, desfecho);
    const prazos: number[] = [];
    const result = await classify(engine, input, {
      fetch: provider.fetch,
      schedule: (_fn, delayMs) => {
        prazos.push(delayMs);
        return () => undefined;
      },
    });
    const previousBody = JSON.parse(OUTCOME_ONLY_BODY_BEFORE_ANALYSIS[id]);
    const currentBody = JSON.parse(provider.sent[0]?.body ?? "");
    const entry = id === "gemini-live" ? currentBody.contents[0].parts[0] : currentBody.messages[0];
    const previousEntry = id === "gemini-live" ? previousBody.contents[0].parts[0] : previousBody.messages[0];
    const field = id === "gemini-live" ? "text" : "content";
    expect(entry[field]).toContain("Read the call transcript and classify its business outcome.");
    expect(entry[field]).toContain(`Transcript:\n${TRANSCRICAO}`);
    expect(entry[field]).not.toContain("Analysis rules:");
    entry[field] = previousEntry[field];
    expect(currentBody).toEqual(previousBody);
    expect(prazos).toEqual([10_000]);
    expect(result).toMatchObject({ ok: true, guess: { outcome: "booked" } });
    expect(result).not.toHaveProperty("analysis");
  });

  it("complete sends one request with the analysis prompt, analysis schema, and 30 s deadline", async () => {
    const provider = fakeProvider(engine, JSON.stringify(resposta()));
    const prazos: number[] = [];
    const result = await classify(
      engine,
      { transcript: TRANSCRICAO, tools: FERRAMENTAS, analyze: true },
      {
        fetch: provider.fetch,
        schedule: (_fn, delayMs) => {
          prazos.push(delayMs);
          return () => undefined;
        },
      },
    );
    expect(provider.sent).toHaveLength(1);
    expect(prazos).toEqual([ANALYSIS_TIMEOUT_MS]);
    const body = JSON.parse(provider.sent[0]?.body ?? "");
    const prompt = analysisPrompt({ transcript: TRANSCRICAO, tools: FERRAMENTAS });
    if (id === "gemini-live") {
      expect(body).toEqual({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: ANALYSIS_SCHEMA_GOOGLE },
      });
    } else {
      expect(body).toEqual({
        model: "gpt-5-nano",
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_schema", json_schema: { name: "analise", strict: true, schema: ANALYSIS_SCHEMA } },
      });
    }
    expect(result).toMatchObject({ ok: true, guess: { outcome: "booked", confidence: 0.9 }, analysis: readAnalysisGuess(resposta())?.analysis });
  });

  it("complete uses the caller’s deadline instead of the default 30 s", async () => {
    const provider = fakeProvider(engine, JSON.stringify(resposta()));
    const prazos: number[] = [];
    await classify(
      engine,
      { transcript: TRANSCRICAO, tools: FERRAMENTAS, analyze: true },
      {
        fetch: provider.fetch,
        timeoutMs: 5,
        schedule: (_fn, delayMs) => {
          prazos.push(delayMs);
          return () => undefined;
        },
      },
    );
    expect(prazos).toEqual([5]);
  });

  it.each([
    ["só o desfecho, sem a análise", desfecho],
    ["seis objeções", JSON.stringify(resposta({ objections: Array.from({ length: 6 }, () => resposta().objections[0]) }))],
    ["texto que não é JSON", "não é JSON"],
  ])("complete returns unexpected_response for malformed replies (%s) and retains billed usage", async (_, text) => {
    const provider = fakeProvider(engine, text);
    const result = await classify(engine, { transcript: TRANSCRICAO, tools: FERRAMENTAS, analyze: true }, { fetch: provider.fetch });
    expect(result).toMatchObject({ ok: false, failure: "unexpected_response", status: 200 });
    expect(result.costCents).toBeGreaterThan(0);
  });

  it("complete truncates long transcripts in the request", async () => {
    const provider = fakeProvider(engine, JSON.stringify(resposta()));
    const longa = `Cliente: ${"a".repeat(30_000)}`;
    await classify(engine, { transcript: longa, tools: [], analyze: true }, { fetch: provider.fetch });
    expect(provider.sent[0]?.body).toContain(OMITTED_TURNS_MARK);
  });
});

describe("motor simulado", () => {
  it("does not advertise analysis and returns no analysis or cost when analyze is called", async () => {
    const engine = createSimulatedEngine();
    expect(engine.analyzes).toBeUndefined();
    const result = await classify(engine, { transcript: TRANSCRICAO, tools: [], analyze: true }, {});
    expect(result).toEqual({ ok: true, guess: { outcome: "unknown", confidence: 0, evidence: "" }, model: "simulated", usage: {}, costCents: 0, costMicrocents: 0 });
  });
});
