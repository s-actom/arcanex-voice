// "Testes" row on Costs (slice 7c). Agent tests have their own cost label and are distinct from the same
// engine's call usage.
import { describe, expect, it } from "vitest";
import en from "../../../i18n/en/costs";
import es from "../../../i18n/es/costs";
import ptBR from "../../../i18n/pt-BR/costs";
import type { Costs } from "../../../ui/types";
import { engineRowLabel, engineRowNote } from "./engine-row";

type Row = Costs["byEngine"][number];
const row = (source: Row["source"], piece: Row["piece"] = null): Row => ({
  engine: "openai-realtime",
  source,
  piece,
  label: "OpenAI Realtime",
  costCents: 12,
  callSeconds: 180,
  priceCheckedOn: null,
  priceSource: null,
  unmeasuredCount: 0,
  estimatedCount: 0,
});

describe("a linha do motor na tela de Custos", () => {
  it("Labels an agent test 'Testes · motor' without call minutes in all three languages", () => {
    expect([engineRowLabel(row("test"), ptBR), engineRowNote(row("test"), ptBR)]).toEqual(["Testes · OpenAI Realtime", "Rodadas dos testes do agente, em texto"]);
    expect(engineRowLabel(row("test"), en)).toBe("Tests · OpenAI Realtime");
    expect(engineRowLabel(row("test"), es)).toBe("Pruebas · OpenAI Realtime");
  });

  it("Keeps calls and analysts unchanged", () => {
    expect([engineRowLabel(row(null), ptBR), engineRowNote(row(null), ptBR)]).toEqual(["OpenAI Realtime", "3 min"]);
    expect([engineRowLabel(row("analyst"), ptBR), engineRowNote(row("analyst"), ptBR)]).toEqual(["Analista · OpenAI Realtime", ptBR.analystNote]);
  });

  it("Identifies the separate engine component (Pipeline, slice 5c) without call minutes in all three languages", () => {
    const piece = { ...row(null, "transcriber"), label: "Deepgram" };
    expect([engineRowLabel(piece, ptBR), engineRowNote(piece, ptBR)]).toEqual(["Transcrição · Deepgram", ptBR.pieceNote]);
    expect(engineRowLabel(piece, en)).toBe("Transcription · Deepgram");
    expect(engineRowLabel({ ...piece, piece: "brain" }, es)).toBe("Cerebro · Deepgram");
  });
});
