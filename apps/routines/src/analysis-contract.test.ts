import { MAX_OBJECTION_FIELD, MAX_OBJECTIONS, RUBRIC } from "@deskvoice/core";
import { ANALYSIS_CRITERIA, MAX_OBJECTION_FIELD as ENGINE_MAX_OBJECTION_FIELD, MAX_OBJECTIONS as ENGINE_MAX_OBJECTIONS } from "@deskvoice/voice-engine";
import { describe, expect, it } from "vitest";

// The voice engine defines its analysis vocabulary independently of `core`. The routine imports
// both. If the rubric changes in only one package, persistence rejects every analysis with
// `unexpected_response`.
describe("voice engine and stored analysis contract", () => {
  it("requests the rubric criteria from the provider in the same order", () => {
    expect([...ANALYSIS_CRITERIA]).toEqual(RUBRIC.map((criterion) => criterion.id));
  });

  it("uses the same objection limits in both packages", () => {
    expect([ENGINE_MAX_OBJECTIONS, ENGINE_MAX_OBJECTION_FIELD]).toEqual([MAX_OBJECTIONS, MAX_OBJECTION_FIELD]);
  });
});
