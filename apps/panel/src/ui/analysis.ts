import type { CriterionStatus, RubricCriterionId, StoredCallAnalysis } from "@deskvoice/core";

/**
 * Call analysis presentation (design `docs/specs/2026-11-13-analise-da-ligacao.md`, section 3.7). Import
 * only `@deskvoice/core` types because the package includes `pg`, which cannot run in the browser. The
 * adjacent test verifies these points match the score from `scoreOf`.
 */

/** Maximum points per criterion: `points` from `RUBRIC`, version 1. */
export const CRITERION_MAX = 2;
const POINTS: Record<CriterionStatus, number> = { met: CRITERION_MAX, partial: CRITERION_MAX / 2, missed: 0 };

export interface RubricRow {
  id: RubricCriterionId;
  status: CriterionStatus;
  points: number;
  /** Dictionary text explaining the points. Use "soma" when the criterion was met and "tira" when any points were lost. */
  side: "adds" | "takes";
  /** The utterance in quotes. Use `null` when it is empty, the analysis was purged, or it was erased on request. */
  evidence: string | null;
}

export interface AnalysisView {
  rows: RubricRow[];
  /** Sum the points in `rows`. The panel reads no other score. */
  score: number;
}

export function analysisView(analysis: StoredCallAnalysis): AnalysisView {
  const rows = analysis.criteria.map((criterion): RubricRow => {
    const evidence = "evidence" in criterion && criterion.evidence.trim() !== "" ? criterion.evidence : null;
    return { id: criterion.id, status: criterion.status, points: POINTS[criterion.status], side: criterion.status === "met" ? "adds" : "takes", evidence };
  });
  return { rows, score: rows.reduce((sum, row) => sum + row.points, 0) };
}
