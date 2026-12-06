// Import types by path because the package index loads directory discovery that the Next bundle does not
// provide.
import type { PipelinePieceKind } from "@deskvoice/voice-engine/types";
import { listBrains } from "./brains";
import { listAllSynthesizers } from "./synthesizers";
import { listTranscribers } from "./transcribers";

/** Pipeline components in speech processing order: transcription, brain, and voice. */
export const PIECE_KINDS: readonly PipelinePieceKind[] = ["transcriber", "brain", "synthesizer"];

/**
 * The component behind a ledger entry. A session writes each pipeline component with
 * `engine = '<peça>:<id>'` (`chargePiece`, section 3.3 of the pipeline design), the same `transcriber:<id>`
 * label as #245. Return `null` for entries from a direct engine, filter, analyst, or classification.
 */
export function pieceOfLedger(engine: string): { kind: PipelinePieceKind; id: string } | null {
  const at = engine.indexOf(":");
  if (at <= 0) return null;
  const kind = engine.slice(0, at);
  const id = engine.slice(at + 1);
  return id !== "" && (PIECE_KINDS as readonly string[]).includes(kind) ? { kind: kind as PipelinePieceKind, id } : null;
}

/**
 * Query only component entries in `usage_ledger l`. The session records each with the segment's agent
 * (`agent_id`). Brain outcome classification (R4) also writes `brain:<id>`, but does so after any call,
 * including calls with a direct engine, and has no agent. It stays out of the component list and is
 * displayed as before.
 */
export const PIECE_LINE = `(l.agent_id is not null and split_part(l.engine, ':', 1) in ('transcriber', 'brain', 'synthesizer') and split_part(l.engine, ':', 2) <> '')`;

/** Look up each installed component by directory. If its directory was removed, show the ID in place of its name. */
export async function pieceLabels(): Promise<(kind: PipelinePieceKind, id: string) => string | undefined> {
  const [transcribers, brains, synthesizers] = await Promise.all([listTranscribers(), listBrains(), listAllSynthesizers()]);
  const labels: Record<PipelinePieceKind, Map<string, string>> = {
    transcriber: new Map(transcribers.map((piece) => [piece.id, piece.label])),
    brain: new Map(brains.map((piece) => [piece.id, piece.label])),
    synthesizer: new Map(synthesizers.map((piece) => [piece.id, piece.label])),
  };
  return (kind, id) => labels[kind].get(id);
}
