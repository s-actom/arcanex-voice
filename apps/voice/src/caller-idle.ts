import { spokenLanguageOf, type Clock, type SpokenLanguage } from "@deskvoice/core";
import type { Schedule } from "./transport";

/**
 * Caller idle guard (item 9 in the second Vapi batch, DESA-277 design `segunda-leva`). It covers
 * silence after agent speech, such as a caller putting down the phone, unlike the silence guard in
 * `silence-guard.ts`, which waits for the agent to respond. Independent guards need separate
 * clocks. Start from the end of playback for arrived agent audio, as with `agentSpeakingUntil`.
 * Pause during tools, including approvals, during agent playback, or while the silence guard is
 * armed. Team transfer (`transfer_to_human`) followed by shutdown stops the guard. If transfer
 * waits without shutdown, `stop` it on entry and create a fresh guard on return as after handoff.
 * This module has no database or engine dependency. `call-session.ts` wires its events.
 */

/** Send the first reminder after silence following agent speech. */
export const IDLE_FIRST_MS = 10_000;
/** Send the second reminder after silence following the first reminder. */
export const IDLE_SECOND_MS = 10_000;
/** After silence following the second reminder, say farewell and end the call. */
export const IDLE_END_MS = 8_000;
// Design starting points without user measurements. The full sequence lasts 28 s to allow time for
// thought. Make configurable if user tests show these values are too short.

/**
 * Use the segment agent's prompt language (`language`, selected by `spokenLanguageOf` as with
 * `HANDOFF_GREETINGS`). Pipeline sends the final text directly to voice (DESA-517).
 */
export const IDLE_ASK: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Você ainda está aí?",
  en: "Are you still there?",
  es: "¿Sigue ahí?",
};
export const IDLE_ASK_AGAIN: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Se ainda estiver na linha, é só falar.",
  en: "If you're still on the line, just say something.",
  es: "Si todavía está en la línea, solo hable.",
};
export const IDLE_FAREWELL: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Como não estou ouvindo você, vou encerrar. Pode ligar de novo quando quiser.",
  en: "Since I can't hear you, I'm going to end the call. Feel free to call back anytime.",
  es: "Como no lo escucho, voy a terminar la llamada. Puede volver a llamar cuando quiera.",
};

/** The `endReason` written when the guard ends the call. */
export const CALLER_SILENT = "caller_silent";

/** O payload de `caller_idle`. */
export interface CallerIdle {
  action: "asked" | "asked_again" | "ended";
  /** Silence duration from end of agent speech that armed the guard until the action. */
  silentMs: number;
}

export interface CallerIdleDeps {
  clock: Clock;
  schedule: Schedule;
  /** O idioma do agente do trecho, como gravado (`en-US`): os textos saem nele. */
  language: string;
  say(text: string): void;
  /** Say farewell and end the call with `endReason: "caller_silent"`. */
  end(farewell: string): void;
  /** Actions from this guard used in the timeline. */
  acted(report: CallerIdle): void;
  /**
   * While the silence guard is armed, the caller spoke and is waiting for a reply. This guard takes
   * no action.
   */
  silenceArmed(): boolean;
}

export interface CallerIdleGuard {
  /** Any caller speech signal resets idle counting. Only the next agent audio arms it again. */
  callerActivity(): void;
  /** Agent audio arrived. It takes `durationMs` to play. Start measuring at the end of playback. */
  agentAudio(durationMs: number): void;
  /** A caller interrupting the agent resets the idle guard. */
  agentInterrupted(): void;
  /** Pause the clock while any tool runs, including pending approval. */
  toolStarted(): void;
  /** When the last tool finishes, restart the timer relative to the end of agent speech. */
  toolFinished(): void;
  /** A farewell, shutdown, or handoff stops the guard for this session. */
  stop(): void;
}

export function createCallerIdleGuard(deps: CallerIdleDeps): CallerIdleGuard {
  const { clock, schedule } = deps;
  const spoken = spokenLanguageOf(deps.language);
  let stopped = false;
  let toolsRunning = 0;
  /** Number of reminders since the last caller signal. */
  let step: 0 | 1 | 2 = 0;
  /** The guard needs agent speech after the most recent caller signal before it can start waiting. */
  let agentSpoke = false;
  /** End of playout for agent audio now buffered. */
  let agentSpeakingUntil = 0;
  /** Start of the caller's silence (see `silentMs`). */
  let quietSince = 0;
  let cancel: () => void = () => undefined;

  const now = (): number => clock.now().getTime();
  const disarm = (): void => {
    cancel();
    cancel = () => undefined;
  };
  const report = (action: CallerIdle["action"]): CallerIdle => ({ action, silentMs: Math.max(0, now() - quietSince) });

  /** Arm the next action relative to the end of current playback if nothing pauses the clock. */
  function plan(): void {
    disarm();
    if (stopped || toolsRunning > 0 || !agentSpoke) return;
    const playing = Math.max(0, agentSpeakingUntil - now());
    if (step === 0) quietSince = now() + playing;
    cancel = schedule(fire, playing + (step === 0 ? IDLE_FIRST_MS : step === 1 ? IDLE_SECOND_MS : IDLE_END_MS));
  }

  function fire(): void {
    cancel = () => undefined;
    if (stopped || toolsRunning > 0) return;
    // The silence guard handles a speaking caller. Its eventual agent audio rearms this guard.
    if (deps.silenceArmed()) return;
    if (step === 0) {
      step = 1;
      deps.acted(report("asked"));
      deps.say(IDLE_ASK[spoken]);
      return plan();
    }
    if (step === 1) {
      step = 2;
      deps.acted(report("asked_again"));
      deps.say(IDLE_ASK_AGAIN[spoken]);
      return plan();
    }
    stopped = true;
    deps.acted(report("ended"));
    deps.end(IDLE_FAREWELL[spoken]);
  }

  /** Any caller signal clears the timer until the next agent speech. */
  function heard(): void {
    step = 0;
    agentSpoke = false;
    disarm();
  }

  return {
    callerActivity: heard,
    agentAudio(durationMs) {
      agentSpeakingUntil = Math.max(now(), agentSpeakingUntil) + durationMs;
      agentSpoke = true;
      plan();
    },
    agentInterrupted() {
      agentSpeakingUntil = 0;
      heard();
    },
    toolStarted() {
      toolsRunning++;
      step = 0;
      disarm();
    },
    toolFinished() {
      toolsRunning = Math.max(0, toolsRunning - 1);
      plan();
    },
    stop() {
      stopped = true;
      disarm();
    },
  };
}
