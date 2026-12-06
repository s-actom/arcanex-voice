import type { Clock } from "@deskvoice/core";
import type { CallerTurnSource } from "@deskvoice/voice-engine";

/**
 * Direct-engine turn latency (second Vapi batch design, DESA-277, item 6). Measure from engine
 * `callerTurnEnded` to the first agent audio delivered to transport, on the call session clock.
 * Retain turns in memory and emit one `turn_latency` per call. Exclude forced closes or repeat
 * prompts reported as `caller_unanswered`, counting each once in `guardTurns` with the segment
 * engine if no marker exists. If `closeCallerTurn` returns `false`, the provider already closed the
 * turn and is slow, so keep its normal measurement. System `say` prompts are excluded. Tool turns
 * are counted separately because they measure webhook time. The tracker needs no database or
 * engine. `call-session.ts` links session events.
 */

/** O payload de `turn_latency`. */
export interface TurnLatency {
  /** Engine used for the measured turns. */
  engine: string;
  /** Marker source. `transcript` for Gemini is an approximate lower bound. */
  source: CallerTurnSource;
  /** Measured turns without tools. */
  turns: number;
  /** `null` with `turns: 0` when only guard-closed turns occurred. */
  p50Ms: number | null;
  p90Ms: number | null;
  maxMs: number | null;
  /** Turnos em que uma ferramenta rodou entre o fim da fala e a resposta. */
  toolTurns: number;
  /** `null` when there were no tool turns. */
  toolP50Ms: number | null;
  /** Turn count without measured values because the silence guard acted. */
  guardTurns: number;
}

export interface TurnLatencyMeter {
  /** Engine identified the end of caller speech. Use the last marker before reply. */
  callerTurnEnded(engine: string, source: CallerTurnSource, toolRunning: boolean): void;
  /** A tool started, so move the open turn if any into tool turns. */
  toolStarted(): void;
  /**
   * Next agent audio is a system `say` prompt, so discard the open marker without counting it
   * anywhere.
   */
  notAnswer(): void;
  /**
   * A forced close or repeat prompt excludes the measurement like `notAnswer` and adds the turn to
   * `guardTurns` once. Only call this when the guard actually acted. `turn` supplies the segment
   * engine and expected marker type (`VoiceEngine.callerTurnSource`). Prefer an already-open
   * marker's engine and `source`. With no marker, use `turn` now if its `source` is available. A
   * late marker before agent speech still belongs to this turn and cannot count twice.
   */
  guardActed(turn: { engine: string; source: CallerTurnSource | undefined }): void;
  /** Barge-in invalidates the previous end-of-turn marker. */
  interrupted(): void;
  /** A chunk of agent audio was delivered to transport. */
  agentAudioDelivered(): void;
  /** Call event, or `null` if there is neither a measured tool-free turn nor a guard-excluded turn. */
  summary(): TurnLatency | null;
}

/**
 * One ordered caller turn, measured with or without a tool, or excluded by the guard without a
 * value.
 */
type Sample = { engine: string; source: CallerTurnSource } & ({ kind: "plain" | "tool"; ms: number } | { kind: "guard" });

/** Nearest-rank percentile gives an actual measured value rather than an interpolation. */
function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
}

export function createTurnLatencyMeter(clock: Clock): TurnLatencyMeter {
  let open: { at: number; engine: string; source: CallerTurnSource; withTool: boolean } | undefined;
  let skipNext = false;
  /**
   * Before reply, the turn after a guard action is still the same caller turn. `counted` says
   * whether it was already added to `guardTurns`, either immediately or at a late marker if no
   * engine `source` was declared.
   */
  let guarded: { counted: boolean } | undefined;
  const samples: Sample[] = [];

  const countGuarded = (turn: { engine: string; source: CallerTurnSource }): void => {
    if (!guarded || guarded.counted) return;
    guarded.counted = true;
    samples.push({ engine: turn.engine, source: turn.source, kind: "guard" });
  };

  return {
    callerTurnEnded(engine, source, toolRunning) {
      // A marker arriving after guard action before agent speech, such as a late Gemini transcript,
      // belongs to the same excluded turn.
      if (guarded) {
        countGuarded({ engine, source });
        return;
      }
      open = { at: clock.now().getTime(), engine, source, withTool: toolRunning || (open?.withTool ?? false) };
    },
    toolStarted() {
      if (open) open.withTool = true;
    },
    notAnswer() {
      open = undefined;
      skipNext = true;
    },
    guardActed(turn) {
      guarded ??= { counted: false };
      if (open) countGuarded(open);
      else if (turn.source) countGuarded({ engine: turn.engine, source: turn.source });
      open = undefined;
      skipNext = true;
    },
    interrupted() {
      open = undefined;
    },
    agentAudioDelivered() {
      // Agent speech ends the excluded turn. The next marker belongs to a new turn.
      guarded = undefined;
      if (skipNext) {
        // Playback is the system prompt. Discard a marker received before it began as well.
        skipNext = false;
        open = undefined;
        return;
      }
      if (!open) return;
      samples.push({ engine: open.engine, source: open.source, kind: open.withTool ? "tool" : "plain", ms: Math.max(0, clock.now().getTime() - open.at) });
      open = undefined;
    },
    summary() {
      const first = samples[0];
      if (!first) return null;
      // Report a single engine's measurements. After handoff to another engine, omit its turns so
      // exact and approximate provider timings are not mixed.
      const same = samples.filter((sample) => sample.engine === first.engine && sample.source === first.source);
      const msOf = (kind: "plain" | "tool"): number[] =>
        same.flatMap((sample) => (sample.kind === kind ? [sample.ms] : [])).sort((a, b) => a - b);
      const plain = msOf("plain");
      const tool = msOf("tool");
      const guardTurns = same.filter((sample) => sample.kind === "guard").length;
      // Emit no event for tool turns alone. With guard-excluded turns alone, emit `turns: 0` so a
      // call with uniformly slow or missing responses remains in the timeline.
      if (plain.length === 0 && guardTurns === 0) return null;
      const measured = plain.length > 0;
      return {
        engine: first.engine,
        source: first.source,
        turns: plain.length,
        p50Ms: measured ? Math.round(percentile(plain, 0.5)) : null,
        p90Ms: measured ? Math.round(percentile(plain, 0.9)) : null,
        maxMs: measured ? Math.round(plain[plain.length - 1] ?? 0) : null,
        toolTurns: tool.length,
        toolP50Ms: tool.length > 0 ? Math.round(percentile(tool, 0.5)) : null,
        guardTurns,
      };
    },
  };
}
