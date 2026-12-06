import { fill } from "../../../i18n/locales";
import type { CostsDictionary } from "../../../i18n/en/costs";
import type { Costs } from "../../../ui/types";

type EngineRow = Costs["byEngine"][number];

/**
 * The "Por motor de voz" row label. Live analysts and agent tests (`source = 'test'`, slice 7c) have named
 * rows separate from calls using the same engine. Separate Pipeline components (slice 5c) identify the
 * component.
 */
export function engineRowLabel(row: EngineRow, t: CostsDictionary): string {
  if (row.source === "analyst") return fill(t.analystLine, { model: row.label });
  if (row.source === "test") return fill(t.testLine, { engine: row.label });
  if (row.piece) return fill(t.pieceLine, { piece: t.pieces[row.piece], label: row.label });
  return row.label;
}

/** Explain below the row that agent tests, analysts, and Pipeline components have no call minutes. */
export function engineRowNote(row: EngineRow, t: CostsDictionary): string {
  if (row.source === "analyst") return t.analystNote;
  if (row.source === "test") return t.testNote;
  if (row.piece) return t.pieceNote;
  return fill(t.minutes, { n: Math.round(row.callSeconds / 60) });
}
