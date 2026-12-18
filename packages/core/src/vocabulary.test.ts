import { describe, expect, it } from "vitest";
import { checkVocabulary, VOCABULARY_MAX_TERMS } from "./vocabulary";

describe("checkVocabulary", () => {
  it("accepts an empty list", () => {
    expect(checkVocabulary([])).toEqual({ ok: true, terms: [] });
  });

  it("trims each term and preserves the order", () => {
    expect(checkVocabulary(["  Mendonça ", "ARCANEX Voice", "Miguel Mendonça"])).toEqual({ ok: true, terms: ["Mendonça", "ARCANEX Voice", "Miguel Mendonça"] });
  });

  it("counts characters rather than bytes, accepting 60 accented characters and rejecting 61", () => {
    expect(checkVocabulary(["ç".repeat(60)]).ok).toBe(true);
    expect(checkVocabulary(["ç".repeat(61)])).toEqual({ ok: false, reason: "term 1 has 61 characters; the limit is 60", problem: { kind: "too_long", position: 1, length: 61 } });
  });

  const forbidden = "cannot contain line breaks, control characters, '<' or '>'";
  it.each([
    [["", "x"], "term 1 is empty", { kind: "empty", position: 1 }],
    [["ok", "   "], "term 2 is empty", { kind: "empty", position: 2 }],
    [["linha\nquebrada"], `term 1 ${forbidden}`, { kind: "forbidden", position: 1 }],
    [["com\ttab"], `term 1 ${forbidden}`, { kind: "forbidden", position: 1 }],
    [["nul\u0000"], `term 1 ${forbidden}`, { kind: "forbidden", position: 1 }],
    [["c1\u0085"], `term 1 ${forbidden}`, { kind: "forbidden", position: 1 }],
    [["<b>"], `term 1 ${forbidden}`, { kind: "forbidden", position: 1 }],
    [["ok", "a > b"], `term 2 ${forbidden}`, { kind: "forbidden", position: 2 }],
    [["Mendonça", "MENDONÇA"], 'term 2 repeats "MENDONÇA"', { kind: "repeated", position: 2, term: "MENDONÇA" }],
    [["Mendonça", " mendonça "], 'term 2 repeats "mendonça"', { kind: "repeated", position: 2, term: "mendonça" }],
  ])("rejects %j: %s", (input, reason, problem) => {
    expect(checkVocabulary(input)).toEqual({ ok: false, reason, problem });
  });

  it("accepts 50 terms and rejects 51", () => {
    const terms = Array.from({ length: VOCABULARY_MAX_TERMS + 1 }, (_, index) => `termo ${index}`);
    expect(checkVocabulary(terms.slice(0, 50)).ok).toBe(true);
    expect(checkVocabulary(terms)).toEqual({ ok: false, reason: "at most 50 terms (got 51)", problem: { kind: "too_many", count: 51 } });
  });
});
