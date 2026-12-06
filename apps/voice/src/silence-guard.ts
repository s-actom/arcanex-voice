import { spokenLanguageOf, type Clock, type SpokenLanguage } from "@deskvoice/core";
import type { Schedule } from "./transport";

/**
 * Silence guard (antipattern 15, design in `docs/specs/2026-11-14-ambiente-barulhento.md`).
 * Background noise can hide the end of the caller's turn from provider VAD and keep the agent
 * waiting silently. On speech with no answer, act once per turn: ask the provider to close the turn
 * and respond (`closeCallerTurn`), then ask for repetition with `say` if no response follows. The
 * guard has no database or engine dependency. `call-session.ts` supplies the session events.
 */

/** No new caller text and no agent reply since the last text. */
export const AFTER_WORDS_MS = 2500;
/**
 * Speech started without text or reply, and provider VAD already saw it end. OpenAI may transcribe
 * only after turn end. Measure from the first speech signal.
 */
export const WITHOUT_WORDS_MS = 8000;
/**
 * Speech started without text and provider VAD has not detected end. Use the continuous-noise cap
 * from the first signal. Repeated speech starts do not extend it.
 */
export const WHILE_SPEAKING_MS = 20000;
/** The turn was forced closed and the agent has not answered. */
export const AFTER_CLOSE_MS = 4000;
// Initial design thresholds were unmeasured. Slice 5 measures and adjusts them.

/**
 * Short repeat prompt in the segment agent's language (`language`, selected by `spokenLanguageOf`).
 * Pipeline sends the text to voice verbatim (DESA-517).
 */
export const ASK_TO_REPEAT: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Desculpe, a linha está com bastante barulho. Pode repetir, por favor?",
  en: "Sorry, there's a lot of noise on the line. Could you repeat that, please?",
  es: "Disculpe, hay mucho ruido en la línea. ¿Puede repetir, por favor?",
};

/** O payload de `caller_unanswered`. */
export interface CallerUnanswered {
  action: "turn_closed" | "asked_to_repeat";
  /**
   * Caller wait from the latest transcript text or, if none arrived, first speech signal through
   * the guard action.
   */
  waitedMs: number;
  /** This turn included caller transcript text rather than only speech detection. */
  words: boolean;
}

export interface SilenceGuardDeps {
  clock: Clock;
  schedule: Schedule;
  /** Segment agent's stored language, such as `en-US`, used for the repeat prompt. */
  language: string;
  closeCallerTurn(): void;
  say(text: string): void;
  /** The provider is preparing a reply without emitting audio yet (`VoiceSession.answering`). */
  answering(): boolean;
  /** Guard actions for the timeline. */
  acted(report: CallerUnanswered): void;
}

export interface SilenceGuard {
  /** Caller speech signal from engine `callerActivity`. */
  callerActivity(signal: { words: boolean }): void;
  /** Provider VAD detected caller speech end (OpenAI `speech_stopped`). */
  callerSpeechStopped(): void;
  /**
   * Agent audio means an answer arrived. `durationMs` is the chunk's playout length. Ignore caller
   * signals until the last arrived chunk plays because the model can generate faster than realtime
   * and the prior utterance's transcript can arrive afterward, in parallel with the reply on
   * OpenAI. Otherwise a late transcript could arm the guard and interrupt audio already answering
   * it.
   */
  agentAudio(durationMs: number): void;
  /** Caller barge-in discarded remaining playback, so the agent has just stopped speaking. */
  agentInterrupted(): void;
  /** While any tool runs, including a pending approval, the guard stays disarmed. */
  toolStarted(): void;
  toolFinished(): void;
  /** A farewell or shutdown stops the guard for the rest of the call. */
  stop(): void;
  /**
   * Snapshot for `openTurn` in `call_ended` (dropped-call follow-up design, section 3.1).
   * `agent_speaking` means already received agent audio is playing. `caller_waiting` requires the
   * caller to outlast the deadline and the guard to force the turn into `closed`. During
   * `listening`, count a hang-up as a closed turn like an orderly goodbye (16/11 decision after the
   * first rejection of #367). This is read-only. Read before `stop`, which clears the waiting
   * state.
   */
  openTurn(): "agent_speaking" | "caller_waiting" | null;
  /**
   * The caller spoke and the guard is waiting for agent response, either before deadline or after
   * force-close. Read-only.
   */
  armed(): boolean;
}

type Phase =
  | { kind: "idle" }
  /** Caller spoke and the agent has not replied. */
  | { kind: "listening" }
  /** Turn was forced closed and is still awaiting the agent's reply. */
  | { kind: "closed" };

export function createSilenceGuard(deps: SilenceGuardDeps): SilenceGuard {
  const { clock, schedule } = deps;
  const askToRepeat = ASK_TO_REPEAT[spokenLanguageOf(deps.language)];
  let phase: Phase = { kind: "idle" };
  let stopped = false;
  let toolsRunning = 0;
  let turnWords = false;
  /** When the caller started waiting (see `waitedMs`). */
  let since = 0;
  /** When the `listening` timer expires. */
  let deadline = 0;
  /** End of playback for agent audio already received. */
  let agentSpeakingUntil = 0;
  let cancel: () => void = () => undefined;

  const now = (): number => clock.now().getTime();
  const disarm = (): void => {
    cancel();
    cancel = () => undefined;
    phase = { kind: "idle" };
  };
  const arm = (delayMs: number, fire: () => void): void => {
    cancel();
    cancel = schedule(fire, delayMs);
  };
  const report = (action: CallerUnanswered["action"]): CallerUnanswered => ({ action, waitedMs: Math.max(0, now() - since), words: turnWords });

  function listen(delayMs: number): void {
    phase = { kind: "listening" };
    deadline = now() + delayMs;
    arm(delayMs, () => {
      phase = { kind: "closed" };
      deps.closeCallerTurn();
      deps.acted(report("turn_closed"));
      let waitedForAnswer = false;
      const ask = (): void => {
        // If a response is in progress, an early repeat request would queue behind it and play
        // afterward. Audio usually starts about 700 ms after speech end. Allow one extra timeout
        // that incoming audio cancels. Ask for repetition if it expires because a provider can
        // claim to be answering without ever sending audio (for example after a rejected
        // `response.create`).
        if (!waitedForAnswer && deps.answering()) {
          waitedForAnswer = true;
          return arm(AFTER_CLOSE_MS, ask);
        }
        // After a repeat request, wait for a new caller signal before arming again.
        disarm();
        deps.say(askToRepeat);
        deps.acted(report("asked_to_repeat"));
      };
      arm(AFTER_CLOSE_MS, ask);
    });
  }

  /** Rearms for `at` no earlier than now, in the `listening` phase. */
  const listenUntil = (at: number): void => listen(Math.max(0, at - now()));
  const ignoring = (): boolean => stopped || toolsRunning > 0 || now() < agentSpeakingUntil;

  return {
    callerActivity({ words }) {
      if (ignoring()) return;
      if (phase.kind === "idle") {
        turnWords = words;
        since = now();
        listen(words ? AFTER_WORDS_MS : WHILE_SPEAKING_MS);
        return;
      }
      // A speech start without text does not extend the hard cap measured from `since`. Otherwise
      // continuous noise or alternating start/stop would postpone close indefinitely. A speech
      // start can only replace the short detected-end deadline with the hard cap (DESA-586).
      if (!words) {
        if (phase.kind === "listening" && !turnWords && deadline < since + WHILE_SPEAKING_MS) listenUntil(since + WHILE_SPEAKING_MS);
        return;
      }
      // New text shows the caller is still speaking. Reset the deadline and avoid speaking over
      // them. New text arriving after force-close starts a new turn.
      turnWords = true;
      since = now();
      listen(AFTER_WORDS_MS);
    },
    callerSpeechStopped() {
      // Once a turn has transcript text, use the text deadline.
      if (ignoring() || phase.kind !== "listening" || turnWords) return;
      // On speech end, let the provider respond on its own. Wait through the text interval after
      // speech end and at least WITHOUT_WORDS_MS from the first speech signal, without exceeding
      // the hard cap (DESA-586).
      listenUntil(Math.min(since + WHILE_SPEAKING_MS, Math.max(since + WITHOUT_WORDS_MS, now() + AFTER_WORDS_MS)));
    },
    agentAudio(durationMs) {
      disarm();
      agentSpeakingUntil = Math.max(now(), agentSpeakingUntil) + durationMs;
    },
    agentInterrupted() {
      agentSpeakingUntil = 0;
    },
    toolStarted() {
      toolsRunning++;
      disarm();
    },
    toolFinished() {
      toolsRunning = Math.max(0, toolsRunning - 1);
    },
    stop() {
      stopped = true;
      disarm();
    },
    openTurn() {
      if (now() < agentSpeakingUntil) return "agent_speaking";
      if (phase.kind === "closed") return "caller_waiting";
      return null;
    },
    armed() {
      return phase.kind !== "idle";
    },
  };
}
