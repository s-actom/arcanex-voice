import { describe, expect, it } from "vitest";
import { IDLE_ASK, IDLE_ASK_AGAIN, IDLE_END_MS, IDLE_FAREWELL, IDLE_FIRST_MS, IDLE_SECOND_MS, createCallerIdleGuard, type CallerIdle } from "./caller-idle";

/** The fake clock and scheduler share `advance`, which advances time and runs due timers in order. */
function fakeTime() {
  let now = 0;
  let timers: Array<{ at: number; fn: () => void }> = [];
  return {
    clock: { now: () => new Date(now) },
    schedule(fn: () => void, delayMs: number) {
      const timer = { at: now + delayMs, fn };
      timers.push(timer);
      return () => void (timers = timers.filter((candidate) => candidate !== timer));
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((timer) => timer !== next);
        now = next.at;
        next.fn();
      }
      now = end;
    },
    pending: () => timers.length,
  };
}

function scene(language = "pt-BR") {
  const time = fakeTime();
  const log: string[] = [];
  const reports: CallerIdle[] = [];
  let silenceArmed = false;
  const guard = createCallerIdleGuard({
    clock: time.clock,
    schedule: time.schedule,
    language,
    say: (text) => log.push(`say:${text}`),
    end: (farewell) => log.push(`end:${farewell}`),
    acted: (report) => reports.push(report),
    silenceArmed: () => silenceArmed,
  });
  return { time, log, reports, guard, setSilenceArmed: (armed: boolean) => (silenceArmed = armed) };
}

describe("caller idle guard", () => {
  it("os prazos do contrato: 10000, 10000 e 8000 ms", () => {
    expect({ IDLE_FIRST_MS, IDLE_SECOND_MS, IDLE_END_MS }).toEqual({ IDLE_FIRST_MS: 10_000, IDLE_SECOND_MS: 10_000, IDLE_END_MS: 8_000 });
  });

  it("I1: times all three steps from the end of the agent's speech", () => {
    const { time, log, reports, guard } = scene();
    guard.agentAudio(2000);
    time.advance(2000 + IDLE_FIRST_MS - 1);
    expect(log).toEqual([]);
    time.advance(1);
    expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`]);
    expect(reports).toEqual([{ action: "asked", silentMs: IDLE_FIRST_MS }]);

    // O lembrete toca 1,5 s: o segundo prazo conta do fim dele.
    guard.agentAudio(1500);
    time.advance(1500 + IDLE_SECOND_MS - 1);
    expect(log).toHaveLength(1);
    time.advance(1);
    expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`, `say:${IDLE_ASK_AGAIN["pt-BR"]}`]);

    guard.agentAudio(1000);
    time.advance(1000 + IDLE_END_MS - 1);
    expect(log).toHaveLength(2);
    time.advance(1);
    expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`, `say:${IDLE_ASK_AGAIN["pt-BR"]}`, `end:${IDLE_FAREWELL["pt-BR"]}`]);
    expect(reports).toEqual([
      { action: "asked", silentMs: IDLE_FIRST_MS },
      { action: "asked_again", silentMs: IDLE_FIRST_MS + 1500 + IDLE_SECOND_MS },
      { action: "ended", silentMs: IDLE_FIRST_MS + 1500 + IDLE_SECOND_MS + 1000 + IDLE_END_MS },
    ]);
    // After hang-up, no timer rearms, even while the goodbye plays.
    guard.agentAudio(3000);
    time.advance(60_000);
    expect(log).toHaveLength(3);
    expect(time.pending()).toBe(0);
  });

  it("if the engine never speaks a reminder, the deadline still starts from the request", () => {
    const { time, log, guard } = scene();
    guard.agentAudio(100);
    time.advance(100 + IDLE_FIRST_MS + IDLE_SECOND_MS + IDLE_END_MS);
    expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`, `say:${IDLE_ASK_AGAIN["pt-BR"]}`, `end:${IDLE_FAREWELL["pt-BR"]}`]);
  });

  it("I2: any caller signal between the first and second reminders resets the count whether or not it carries words", () => {
    for (const via of ["callerActivity", "agentInterrupted"] as const) {
      const { time, log, reports, guard } = scene();
      guard.agentAudio(1000);
      time.advance(1000 + IDLE_FIRST_MS);
      expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`]);
      guard.agentAudio(1000);
      time.advance(500);
      guard[via]();
      // More silence without agent speech does not count. The caller could be thinking.
      time.advance(60_000);
      expect(log, via).toEqual([`say:${IDLE_ASK["pt-BR"]}`]);
      expect(time.pending(), via).toBe(0);
      // When the agent replies, reset the timer to the first step.
      guard.agentAudio(1000);
      time.advance(1000 + IDLE_FIRST_MS);
      expect(log, via).toEqual([`say:${IDLE_ASK["pt-BR"]}`, `say:${IDLE_ASK["pt-BR"]}`]);
      expect(reports.map((report) => report.action), via).toEqual(["asked", "asked"]);
      expect(reports[1]?.silentMs, via).toBe(IDLE_FIRST_MS);
    }
  });

  it("I3: keeps the guard disarmed during tools, including a pending approval, and resets the timer when they finish", () => {
    const { time, log, guard } = scene();
    guard.agentAudio(1000);
    time.advance(5000);
    guard.toolStarted();
    // The agent announces a lookup and waits. Speech during tool execution does not arm the guard.
    guard.agentAudio(2000);
    time.advance(60_000);
    expect(log).toEqual([]);
    expect(time.pending()).toBe(0);
    guard.toolFinished();
    time.advance(IDLE_FIRST_MS - 1);
    expect(log).toEqual([]);
    time.advance(1);
    expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`]);
  });

  it("I3: when one of two active tools finishes, keeps the guard disarmed", () => {
    const { time, log, guard } = scene();
    guard.agentAudio(1000);
    guard.toolStarted();
    guard.toolStarted();
    guard.toolFinished();
    time.advance(60_000);
    expect(log).toEqual([]);
    guard.toolFinished();
    time.advance(IDLE_FIRST_MS);
    expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`]);
  });

  it("I4: stays disarmed through playback, measuring a 3 s chunk received in 100 ms from its playback end", () => {
    const { time, log, guard } = scene();
    guard.agentAudio(1500);
    time.advance(50);
    guard.agentAudio(1500);
    time.advance(50);
    // 100 ms after the utterance arrives, the agent still has 2,9 seconds of audio. The first step waits
    // until then.
    time.advance(2900 + IDLE_FIRST_MS - 1);
    expect(log).toEqual([]);
    time.advance(1);
    expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`]);
  });

  it("stays disarmed until the agent speaks, including while the greeting has yet to play", () => {
    const { time, log, guard } = scene();
    time.advance(60_000);
    guard.toolFinished();
    time.advance(60_000);
    expect(log).toEqual([]);
    expect(time.pending()).toBe(0);
  });

  it("I5: takes no action after stop", () => {
    const { time, log, reports, guard } = scene();
    guard.agentAudio(1000);
    time.advance(1000 + IDLE_FIRST_MS);
    guard.stop();
    guard.agentAudio(1000);
    guard.toolStarted();
    guard.toolFinished();
    time.advance(120_000);
    expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`]);
    expect(reports).toHaveLength(1);
    expect(time.pending()).toBe(0);
  });

  it("I6: skips idle prompts while the silence guard is armed and rearms with the next agent audio", () => {
    const { time, log, guard, setSilenceArmed } = scene();
    guard.agentAudio(1000);
    setSilenceArmed(true);
    time.advance(60_000);
    expect(log).toEqual([]);
    expect(time.pending()).toBe(0);
    setSilenceArmed(false);
    guard.agentAudio(1000);
    time.advance(1000 + IDLE_FIRST_MS);
    expect(log).toEqual([`say:${IDLE_ASK["pt-BR"]}`]);
  });
});

describe("idle prompts use the agent's language (DESA-517)", () => {
  const silentToTheEnd = (language: string): string[] => {
    const { time, log, guard } = scene(language);
    guard.agentAudio(0);
    time.advance(IDLE_FIRST_MS);
    time.advance(IDLE_SECOND_MS);
    time.advance(IDLE_END_MS);
    return log;
  };

  it("uses the agent language and falls back to English for unsupported or blank tags", () => {
    expect(silentToTheEnd("en-US")).toEqual(["say:Are you still there?", "say:If you're still on the line, just say something.", "end:Since I can't hear you, I'm going to end the call. Feel free to call back anytime."]);
    expect(silentToTheEnd("es-MX")).toEqual([`say:${IDLE_ASK.es}`, `say:${IDLE_ASK_AGAIN.es}`, `end:${IDLE_FAREWELL.es}`]);
    const today = ["say:Você ainda está aí?", "say:Se ainda estiver na linha, é só falar.", "end:Como não estou ouvindo você, vou encerrar. Pode ligar de novo quando quiser."];
    expect(silentToTheEnd("pt-BR")).toEqual(today);
    expect(silentToTheEnd("fr")).toEqual(silentToTheEnd("en"));
    expect(silentToTheEnd("")).toEqual(silentToTheEnd("en"));
  });
});
