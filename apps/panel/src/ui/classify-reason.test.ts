import { describe, expect, it } from "vitest";
import en from "../i18n/en/timeline";
import es from "../i18n/es/timeline";
import ptBR from "../i18n/pt-BR/timeline";
import { classifyReasonCode } from "./classify-reason";

describe("Classification reason in the timeline", () => {
  it("A rejected key refers to the endpoint key if configured and otherwise to the engine key", () => {
    expect(classifyReasonCode({ reason: "rejected", endpoint: true })).toBe("rejected_endpoint");
    expect(classifyReasonCode({ reason: "rejected" })).toBe("rejected");
    // Other reasons do not identify a key. The message stays the same with or without a custom endpoint.
    expect(classifyReasonCode({ reason: "no_credit", endpoint: true })).toBe("no_credit");
    expect(classifyReasonCode({})).toBe("");
  });

  it("With a selected brain, identifies its key as rejected and passes its reasons through", () => {
    expect(classifyReasonCode({ reason: "rejected", brain: "openai" })).toBe("rejected_brain");
    expect(classifyReasonCode({ reason: "brain_no_key", brain: "openai" })).toBe("brain_no_key");
  });

  it.each([["pt-BR", ptBR], ["en", en], ["es", es]])("%s has copy for each brain reason in both events", (_locale, dict) => {
    for (const phrases of [dict.events.outcome_not_classified_body, dict.events.analysis_not_done_reasons]) {
      for (const reason of ["rejected_brain", "brain_unavailable", "brain_no_key", "brain_unmeasured_without_ceiling"]) expect(phrases[reason]).toBeTruthy();
      expect(phrases.rejected_brain).not.toBe(phrases.rejected);
    }
  });

  it.each([["pt-BR", ptBR], ["en", en], ["es", es]])("%s has distinct messages for endpoint and engine keys", (_locale, dict) => {
    for (const phrases of [dict.events.outcome_not_classified_body, dict.events.analysis_not_done_reasons]) {
      expect(phrases.rejected_endpoint).toBeTruthy();
      expect(phrases.rejected_endpoint).not.toBe(phrases.rejected);
    }
  });
});
