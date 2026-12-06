import { describe, expect, it } from "vitest";
import en from "../i18n/en/privacy";
import ptBR from "../i18n/pt-BR/privacy";
import { notesRetentionNeedsConfirm, notesRetentionProblem } from "./notes-retention";

/** The two memory retention rules in the panel (slice 3a, verifier caveats for #295). */
const LIMITS = { minDays: 30, maxDays: 365 };

describe("notesRetentionProblem", () => {
  it("Rejects caller memory retention beyond transcription retention and reports the latter", () => {
    expect(notesRetentionProblem("61", { ...LIMITS, transcriptDays: 60 }, ptBR)).toBe("O prazo da memória não pode passar do prazo de guarda das conversas, que é de 60 dias.");
    expect(notesRetentionProblem("61", { ...LIMITS, transcriptDays: 60 }, en)).toContain("60");
  });

  it("Accepts the transcription retention period and anything below it", () => {
    expect(notesRetentionProblem("60", { ...LIMITS, transcriptDays: 60 }, ptBR)).toBeNull();
    expect(notesRetentionProblem("30", { ...LIMITS, transcriptDays: 60 }, ptBR)).toBeNull();
  });

  it("With no transcription retention period, accepts only the range from 30 to 365", () => {
    expect(notesRetentionProblem("365", { ...LIMITS, transcriptDays: null }, ptBR)).toBeNull();
    for (const bad of ["29", "366", "", " ", "45.5", "abc"]) {
      expect(notesRetentionProblem(bad, { ...LIMITS, transcriptDays: null }, ptBR)).toBe("Escolha um prazo de 30 a 365 dias.");
    }
  });

  it("The range wins over transcription retention. 400 with transcription retention 60 reports the range", () => {
    expect(notesRetentionProblem("400", { ...LIMITS, transcriptDays: 60 }, ptBR)).toBe("Escolha um prazo de 30 a 365 dias.");
  });
});

describe("notesRetentionNeedsConfirm", () => {
  it("Shortening retention requires confirmation because it erases notes. Keeping or extending it needs none", () => {
    expect(notesRetentionNeedsConfirm(60, 90)).toBe(true);
    expect(notesRetentionNeedsConfirm(90, 90)).toBe(false);
    expect(notesRetentionNeedsConfirm(120, 90)).toBe(false);
  });
});
