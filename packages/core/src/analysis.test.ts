import { describe, expect, it } from "vitest";
import {
  RUBRIC,
  callAnalysisSchema,
  purgedCallAnalysisSchema,
  scoreOf,
  storedCallAnalysisSchema,
  verifyAgainstTranscript,
  type CallAnalysisDraft,
  type CriterionStatus,
  type TranscriptTurn,
} from "./analysis";

const criteria = (...statuses: CriterionStatus[]) => RUBRIC.map((criterion, index) => ({ id: criterion.id, status: statuses[index] ?? "missed", evidence: "" }));

const transcript: TranscriptTurn[] = [
  { speaker: "agent", text: "Boa tarde, aqui é a Clínica Exemplo. Em que posso ajudar?" },
  { speaker: "user", text: "Queria marcar uma consulta, mas achei o preço caro demais, sabe?" },
  { speaker: "agent", text: "Entendo. Temos parcelamento em três vezes." },
  { speaker: "user", text: "Então pode marcar para terça." },
];

const draft = (overrides: Partial<CallAnalysisDraft> = {}): CallAnalysisDraft => ({
  rubricVersion: 1,
  model: "gemini-test",
  criteria: criteria("met", "met", "met", "met", "met"),
  temperature: { start: "warm", middle: "cold", end: "hot" },
  objections: [],
  strengths: [],
  weaknesses: [],
  nextStep: "",
  ...overrides,
});

describe("scoreOf", () => {
  it("scores 2 for met, 1 for partially met, and 0 for unmet", () => {
    expect(scoreOf(criteria("met", "met", "met", "met", "met"))).toBe(10);
    expect(scoreOf(criteria("missed", "missed", "missed", "missed", "missed"))).toBe(0);
    expect(scoreOf(criteria("met", "partial", "missed", "partial", "met"))).toBe(6);
    expect(scoreOf(criteria("partial", "partial", "partial", "partial", "partial"))).toBe(5);
  });

  it("scores five criteria worth 2 points each, from 0 to 10", () => {
    expect(RUBRIC.map((criterion) => criterion.id)).toEqual(["opening", "discovery", "objections", "accuracy", "closing"]);
    expect(RUBRIC.reduce((sum, criterion) => sum + criterion.points, 0)).toBe(10);
  });
});

describe("verifyAgainstTranscript", () => {
  const objection = (quote: string) => ({ objection: "Preço", quote, response: "Ofereceu parcelamento.", handled: "addressed" as const });

  it("keeps the objection with the caller's exact quote", () => {
    const result = verifyAgainstTranscript(draft({ objections: [objection("achei o preço caro demais")] }), transcript);
    expect(result.objections).toHaveLength(1);
    expect(result.droppedObjections).toBe(0);
  });

  it("keeps a quote despite differences in accents, case, or punctuation", () => {
    const result = verifyAgainstTranscript(draft({ objections: [objection("Achei o PRECO, caro demais!"), objection("caro demais sabe")] }), transcript);
    expect(result.objections).toHaveLength(2);
    expect(result.droppedObjections).toBe(0);
  });

  it("discards an invented objection and counts it in droppedObjections", () => {
    const result = verifyAgainstTranscript(
      draft({ objections: [objection("achei o preço caro demais"), objection("não confio em clínica"), objection("")] }),
      transcript,
    );
    expect(result.objections.map((kept) => kept.quote)).toEqual(["achei o preço caro demais"]);
    expect(result.droppedObjections).toBe(2);
  });

  it("discards an objection when the quote came from the agent", () => {
    const result = verifyAgainstTranscript(draft({ objections: [objection("Temos parcelamento em três vezes")] }), transcript);
    expect(result.objections).toEqual([]);
    expect(result.droppedObjections).toBe(1);
  });

  it("rejects partial words as quotes", () => {
    expect(verifyAgainstTranscript(draft({ objections: [objection("aro dema")] }), transcript).droppedObjections).toBe(1);
  });

  it("clears criterion evidence missing from the transcript, keeps the status, and accepts speech from either side", () => {
    const base = draft();
    const result = verifyAgainstTranscript(
      draft({
        criteria: base.criteria.map((criterion) =>
          criterion.id === "opening"
            ? { ...criterion, evidence: "Boa tarde, aqui é a Clinica Exemplo" }
            : criterion.id === "closing"
              ? { ...criterion, status: "partial" as const, evidence: "Combinamos de ligar amanhã." }
              : criterion,
        ),
      }),
      transcript,
    );
    expect(result.criteria.find((criterion) => criterion.id === "opening")?.evidence).toBe("Boa tarde, aqui é a Clinica Exemplo");
    expect(result.criteria.find((criterion) => criterion.id === "closing")).toEqual({ id: "closing", status: "partial", evidence: "" });
    // Checking the note leaves its status unchanged.
    expect(scoreOf(result.criteria)).toBe(9);
  });

  it("discards an objection supported by a quote of fewer than three words, even if it appears in the transcript", () => {
    const result = verifyAgainstTranscript(draft({ objections: [objection("sabe?"), objection("caro demais"), objection("caro demais, sabe")] }), transcript);
    expect(result.objections.map((kept) => kept.quote)).toEqual(["caro demais, sabe"]);
    expect(result.droppedObjections).toBe(2);
  });

  it("caller speech consisting solely of punctuation cannot support an empty or punctuation-only quote", () => {
    const pontuacao: TranscriptTurn[] = [
      { speaker: "user", text: "..." },
      { speaker: "user", text: "?!" },
      { speaker: "agent", text: "Alô?" },
    ];
    const base = draft();
    const result = verifyAgainstTranscript(
      draft({
        criteria: base.criteria.map((criterion) => ({ ...criterion, evidence: criterion.id === "opening" ? "..." : "?!" })),
        objections: [objection(""), objection("..."), objection("?!"), objection("  ")],
      }),
      pontuacao,
    );
    expect(result.objections).toEqual([]);
    expect(result.droppedObjections).toBe(4);
    expect(result.criteria.every((criterion) => criterion.evidence === "")).toBe(true);
  });

  it("returns an analysis that conforms to the storage schema", () => {
    expect(callAnalysisSchema.safeParse(verifyAgainstTranscript(draft({ objections: [objection("inventada")] }), transcript)).success).toBe(true);
  });
});

describe("storedCallAnalysisSchema", () => {
  const full = { ...draft(), droppedObjections: 0 };
  const purged = {
    rubricVersion: 1,
    model: "gemini-test",
    criteria: full.criteria.map(({ id, status }) => ({ id, status })),
    temperature: full.temperature,
    objectionCount: 2,
    purged: true,
  };

  it("reads both formats", () => {
    expect(storedCallAnalysisSchema.parse(full)).toEqual(full);
    expect(storedCallAnalysisSchema.parse(purged)).toEqual(purged);
  });

  it("rejects a purged record with text and a complete record marked as purged", () => {
    expect(purgedCallAnalysisSchema.safeParse({ ...purged, criteria: full.criteria }).success).toBe(false);
    expect(purgedCallAnalysisSchema.safeParse({ ...purged, nextStep: "Ligar amanhã." }).success).toBe(false);
    expect(storedCallAnalysisSchema.safeParse({ ...full, purged: true }).success).toBe(false);
  });

  it("rejects criteria outside the rubric, repeated criteria, and criteria out of order", () => {
    expect(callAnalysisSchema.safeParse({ ...full, criteria: full.criteria.slice(1) }).success).toBe(false);
    expect(callAnalysisSchema.safeParse({ ...full, criteria: [...full.criteria].reverse() }).success).toBe(false);
    expect(callAnalysisSchema.safeParse({ ...full, criteria: full.criteria.map((criterion) => ({ ...criterion, id: "opening" })) }).success).toBe(false);
  });

  it("enforces the design’s size limits", () => {
    expect(callAnalysisSchema.safeParse({ ...full, strengths: ["a", "b", "c", "d"] }).success).toBe(false);
    expect(callAnalysisSchema.safeParse({ ...full, weaknesses: ["x".repeat(201)] }).success).toBe(false);
    expect(callAnalysisSchema.safeParse({ ...full, nextStep: "x".repeat(281) }).success).toBe(false);
    const objection = { objection: "Preço", quote: "achei caro demais", response: "Ofereceu parcelamento.", handled: "addressed" };
    expect(callAnalysisSchema.safeParse({ ...full, objections: Array.from({ length: 5 }, () => objection) }).success).toBe(true);
    expect(callAnalysisSchema.safeParse({ ...full, objections: Array.from({ length: 6 }, () => objection) }).success).toBe(false);
    for (const field of ["objection", "quote", "response"]) {
      expect(callAnalysisSchema.safeParse({ ...full, objections: [{ ...objection, [field]: "x".repeat(280) }] }).success, field).toBe(true);
      expect(callAnalysisSchema.safeParse({ ...full, objections: [{ ...objection, [field]: "x".repeat(281) }] }).success, field).toBe(false);
    }
  });
});
