import { describe, expect, it } from "vitest";
import { AFTER_CLOSE_MS, AFTER_WORDS_MS, ASK_TO_REPEAT, WHILE_SPEAKING_MS, WITHOUT_WORDS_MS, createSilenceGuard, type CallerUnanswered } from "./silence-guard";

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
  const reports: CallerUnanswered[] = [];
  const provider = { answering: false };
  const guard = createSilenceGuard({
    clock: time.clock,
    schedule: time.schedule,
    language,
    closeCallerTurn: () => log.push("close"),
    say: (text) => log.push(`say:${text}`),
    answering: () => provider.answering,
    acted: (report) => reports.push(report),
  });
  return { time, log, reports, guard, provider };
}

describe("silence guard", () => {
  it("os prazos do contrato: 2500, 8000, 20000 e 4000 ms", () => {
    expect({ AFTER_WORDS_MS, WITHOUT_WORDS_MS, WHILE_SPEAKING_MS, AFTER_CLOSE_MS }).toEqual({ AFTER_WORDS_MS: 2500, WITHOUT_WORDS_MS: 8000, WHILE_SPEAKING_MS: 20000, AFTER_CLOSE_MS: 4000 });
  });

  it("on a quiet line, a late transcript for speech already answered does not arm while the reply plays (#192 review, item 1)", () => {
    const { time, log, guard } = scene();
    guard.callerActivity({ words: true });
    // The model generates faster than real time and sends the full 3-second response at once.
    guard.agentAudio(1500);
    guard.agentAudio(1500);
    time.advance(200);
    guard.callerActivity({ words: true }); // late transcript chunk from the previous utterance
    time.advance(20_000);
    expect(log).toEqual([]);
    expect(time.pending()).toBe(0);
  });

  it("re-arms when the caller speaks after the reply finishes playing", () => {
    const { time, log, guard } = scene();
    guard.agentAudio(3000);
    time.advance(3000);
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS);
    expect(log).toEqual(["close"]);
  });

  it("re-arms at once when the caller interrupts and the remaining reply is discarded", () => {
    const { time, log, guard } = scene();
    guard.agentAudio(10_000);
    time.advance(500);
    guard.agentInterrupted();
    guard.callerActivity({ words: false });
    time.advance(WHILE_SPEAKING_MS);
    expect(log).toEqual(["close"]);
  });

  it("for caller speech without an agent response, closes the turn on timeout and asks the caller to repeat if silence continues", () => {
    const { time, log, reports, guard } = scene();
    // Transcribed speech lasts 3 seconds. Noise continues afterward as speech onset without text, with no
    // reply.
    for (let second = 0; second < 3; second++) {
      guard.callerActivity({ words: true });
      time.advance(1000);
    }
    guard.callerActivity({ words: false });
    // The final text arrived at t = 2 seconds. The turn closes at exactly 2 seconds + AFTER_WORDS_MS.
    time.advance(2000 + AFTER_WORDS_MS - 3000 - 1);
    expect(log).toEqual([]);
    time.advance(1);
    expect(log).toEqual(["close"]);
    expect(reports).toEqual([{ action: "turn_closed", waitedMs: AFTER_WORDS_MS, words: true }]);

    time.advance(AFTER_CLOSE_MS - 1);
    expect(log).toEqual(["close"]);
    time.advance(1);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`]);
    expect(reports[1]).toEqual({ action: "asked_to_repeat", waitedMs: AFTER_WORDS_MS + AFTER_CLOSE_MS, words: true });
    expect(time.pending()).toBe(0);
  });

  // DESA-586: OpenAI Realtime provides text only after turn end. End of speech from VAD
  // (`callerSpeechStopped`) distinguishes long speech from continuous noise that never ends.
  for (const repeated of [true, false]) {
    it(`T1: speech lasts 9,6 seconds and the server responds (call 975b006c), with speech onset ${repeated ? "repeated every second" : "once"}: the guard stays idle`, () => {
      const { time, log, reports, guard } = scene();
      guard.callerActivity({ words: false });
      for (let at = 1000; at <= 9000; at += 1000) {
        time.advance(1000);
        if (repeated) guard.callerActivity({ words: false });
      }
      time.advance(600); // 9,6 s
      if (repeated) guard.callerActivity({ words: false });
      time.advance(500); // 10,1 s
      guard.callerSpeechStopped();
      time.advance(700); // 10,8 s
      guard.agentAudio(3000);
      time.advance(30_000 - 10_800);
      expect(log).toEqual([]);
      expect(reports).toEqual([]);
    });
  }

  it("T2: for long speech without a response, closes AFTER_WORDS_MS after speech end (12,6 s)", () => {
    const { time, log, reports, guard } = scene();
    guard.callerActivity({ words: false });
    for (let at = 1000; at <= 9000; at += 1000) {
      time.advance(1000);
      guard.callerActivity({ words: false });
    }
    time.advance(1100); // 10,1 s
    guard.callerSpeechStopped();
    time.advance(AFTER_WORDS_MS - 1);
    expect(log).toEqual([]);
    time.advance(1);
    expect(log).toEqual(["close"]);
    expect(reports).toEqual([{ action: "turn_closed", waitedMs: 12_600, words: false }]);
  });

  it("T3: continuous noise (speech start every 500 ms without end) closes once at WHILE_SPEAKING_MS and then asks for repetition", () => {
    const { time, log, reports, guard } = scene();
    guard.callerActivity({ words: false });
    let at = 0;
    const until = (end: number): void => {
      while (at + 500 <= end) {
        time.advance(500);
        at += 500;
        guard.callerActivity({ words: false });
      }
    };
    until(WHILE_SPEAKING_MS - 500);
    time.advance(499);
    at += 499;
    expect(log).toEqual([]);
    time.advance(1);
    at += 1;
    expect(log).toEqual(["close"]);
    expect(reports).toEqual([{ action: "turn_closed", waitedMs: WHILE_SPEAKING_MS, words: false }]);
    // Noise continues after forced closure, but the next signal does not end the turn again and the repeat
    // prompt plays.
    until(WHILE_SPEAKING_MS + AFTER_CLOSE_MS);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`]);
    expect(reports[1]).toEqual({ action: "asked_to_repeat", waitedMs: WHILE_SPEAKING_MS + AFTER_CLOSE_MS, words: false });
  });

  it("T4: alternating speech start and end every 1 s for 30 s does not move the cap and closes by WHILE_SPEAKING_MS", () => {
    const { time, log, reports, guard } = scene();
    let closedAt: number | null = null;
    guard.callerActivity({ words: false });
    for (let second = 1; second <= 30; second++) {
      time.advance(1000);
      if (closedAt === null && log.includes("close")) closedAt = reports[0]?.waitedMs ?? null;
      if (second % 2 === 1) guard.callerSpeechStopped();
      else guard.callerActivity({ words: false });
    }
    expect(log.filter((entry) => entry === "close")).toHaveLength(1);
    expect(closedAt).not.toBeNull();
    expect(closedAt).toBeLessThanOrEqual(WHILE_SPEAKING_MS);
  });

  it("T5: brief speech (end at 1,5 s) without a response closes at WITHOUT_WORDS_MS as before", () => {
    const { time, log, reports, guard } = scene();
    guard.callerActivity({ words: false });
    time.advance(1500);
    guard.callerSpeechStopped();
    time.advance(WITHOUT_WORDS_MS - 1500 - 1);
    expect(log).toEqual([]);
    time.advance(1);
    expect(log).toEqual(["close"]);
    expect(reports).toEqual([{ action: "turn_closed", waitedMs: WITHOUT_WORDS_MS, words: false }]);
  });

  it("T6: for a text-bearing turn on other providers, VAD speech end does not move the text deadline", () => {
    const { time, log, reports, guard } = scene();
    guard.callerActivity({ words: true });
    time.advance(1000);
    guard.callerSpeechStopped();
    time.advance(AFTER_WORDS_MS - 1000 - 1);
    expect(log).toEqual([]);
    time.advance(1);
    expect(log).toEqual(["close"]);
    expect(reports).toEqual([{ action: "turn_closed", waitedMs: AFTER_WORDS_MS, words: true }]);
  });

  // Rule 2 (review DESA-597). `server_vad` reports end of speech after about 500 ms of silence, so a short
  // pause mid-sentence is common. A new onset restores the longer deadline.
  it("T8: a short pause (end at 3,5 s, resume at 4 s) restores the hard cap and closes at WHILE_SPEAKING_MS if speech continues", () => {
    const { time, log, reports, guard } = scene();
    guard.callerActivity({ words: false });
    time.advance(3500);
    guard.callerSpeechStopped(); // prazo curto: since + WITHOUT_WORDS_MS = 8 s
    time.advance(500);
    guard.callerActivity({ words: false }); // 4 s: voltou a falar
    time.advance(WHILE_SPEAKING_MS - 4000 - 1);
    expect(log).toEqual([]);
    time.advance(1);
    expect(log).toEqual(["close"]);
    expect(reports).toEqual([{ action: "turn_closed", waitedMs: WHILE_SPEAKING_MS, words: false }]);
  });

  it("T8: after a short pause followed by speech to 12 s and end at 12,5 s, a server reply at 13,2 s means the guard does nothing", () => {
    const { time, log, reports, guard } = scene();
    guard.callerActivity({ words: false });
    time.advance(3500);
    guard.callerSpeechStopped();
    time.advance(500);
    guard.callerActivity({ words: false });
    time.advance(8500); // 12,5 s
    guard.callerSpeechStopped();
    time.advance(700); // 13,2 s
    guard.agentAudio(3000);
    time.advance(20_000);
    expect(log).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("ignores speech end outside listening, including stopped, idle, and already closed turns", () => {
    const { time, log, guard } = scene();
    guard.callerSpeechStopped();
    expect(time.pending()).toBe(0);
    guard.callerActivity({ words: false });
    time.advance(WHILE_SPEAKING_MS);
    expect(log).toEqual(["close"]);
    guard.callerSpeechStopped(); // closed: keep the normal repeat-prompt deadline
    time.advance(AFTER_CLOSE_MS);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`]);
    guard.stop();
    guard.callerSpeechStopped();
    expect(time.pending()).toBe(0);
  });

  it("a reply after closing the turn prevents the repeat prompt", () => {
    const { time, log, guard } = scene();
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS);
    expect(log).toEqual(["close"]);
    guard.agentAudio(20);
    time.advance(60_000);
    expect(log).toEqual(["close"]);
  });

  it("leaves the turn open while the caller continues producing text every second for 20 s", () => {
    const { time, log, guard } = scene();
    for (let second = 0; second < 20; second++) {
      guard.callerActivity({ words: true });
      time.advance(1000);
    }
    expect(log).toEqual([]);
  });

  it("agent audio disarms the guard", () => {
    const { time, log, guard } = scene();
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS - 1);
    guard.agentAudio(20);
    time.advance(60_000);
    expect(log).toEqual([]);
    expect(time.pending()).toBe(0);
  });

  it("an active tool disarms the guard and caller speech during the wait does not rearm it", () => {
    const { time, log, guard } = scene();
    guard.callerActivity({ words: true });
    guard.toolStarted();
    time.advance(60_000);
    // An approval is pending. The caller asks "alô?" and the agent waits for the person's decision.
    guard.callerActivity({ words: true });
    guard.callerActivity({ words: false });
    time.advance(60_000);
    expect(log).toEqual([]);
    expect(time.pending()).toBe(0);

    guard.toolFinished();
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS);
    expect(log).toEqual(["close"]);
  });

  it("a tool starting after the turn closes cancels the repeat prompt", () => {
    const { time, log, guard } = scene();
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS);
    guard.toolStarted();
    time.advance(60_000);
    expect(log).toEqual(["close"]);
  });

  it("disarms permanently on call end", () => {
    const { time, log, guard } = scene();
    guard.callerActivity({ words: true });
    guard.stop();
    time.advance(60_000);
    guard.callerActivity({ words: true });
    time.advance(60_000);
    expect(log).toEqual([]);
    expect(time.pending()).toBe(0);
  });

  it("acts once per turn and never asks twice without caller speech in between", () => {
    const { time, log, guard } = scene();
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS + AFTER_CLOSE_MS);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`]);
    // Without caller speech, the guard does not prompt again regardless of silence duration.
    time.advance(10 * 60_000);
    expect(log).toHaveLength(2);
    expect(time.pending()).toBe(0);

    // Only a new caller signal arms it again.
    guard.callerActivity({ words: false });
    time.advance(WHILE_SPEAKING_MS + AFTER_CLOSE_MS);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`, "close", `say:${ASK_TO_REPEAT["pt-BR"]}`]);
  });

  it("speech start without text after closing does not prevent the repeat prompt", () => {
    const { time, log, guard } = scene();
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS);
    guard.callerActivity({ words: false });
    time.advance(AFTER_CLOSE_MS);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`]);
  });

  it("skips the repeat prompt if the provider is already replying when the post-close timeout expires (real call on 26/11)", () => {
    // In WhatsApp, "e aí, tudo bem?", the guard forced turn closure and the caller kept talking. The server
    // detected the second utterance ending and was preparing the correct response when the deadline fired,
    // so the repeat prompt played after the reply.
    const { time, log, guard, provider } = scene();
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS);
    provider.answering = true;
    time.advance(AFTER_CLOSE_MS);
    expect(log).toEqual(["close"]);
    guard.agentAudio(4000);
    time.advance(60_000);
    expect(log).toEqual(["close"]);
    expect(time.pending()).toBe(0);
  });

  it("when the provider says it is replying but sends no audio, asks for repetition after one additional timeout", () => {
    // Rejecting `response.create` when an item is already closed leaves the engine reporting that it is
    // responding.
    const { time, log, reports, guard, provider } = scene();
    provider.answering = true;
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS + AFTER_CLOSE_MS);
    expect(log).toEqual(["close"]);
    time.advance(AFTER_CLOSE_MS);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`]);
    expect(reports.at(-1)).toEqual({ action: "asked_to_repeat", waitedMs: AFTER_WORDS_MS + AFTER_CLOSE_MS * 2, words: true });
    time.advance(10 * 60_000);
    expect(log).toHaveLength(2);
    expect(time.pending()).toBe(0);
  });

  it("adds that timeout only once per close and grants the next turn its own time", () => {
    const { time, log, guard, provider } = scene();
    provider.answering = true;
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS + AFTER_CLOSE_MS * 2);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`]);
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS + AFTER_CLOSE_MS);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`, "close"]);
    time.advance(AFTER_CLOSE_MS);
    expect(log).toEqual(["close", `say:${ASK_TO_REPEAT["pt-BR"]}`, "close", `say:${ASK_TO_REPEAT["pt-BR"]}`]);
  });

  it("new transcript text after closing indicates resumed caller speech, so the guard stays quiet", () => {
    const { time, log, guard } = scene();
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS);
    expect(log).toEqual(["close"]);
    for (let second = 0; second < 10; second++) {
      time.advance(1000);
      guard.callerActivity({ words: true });
    }
    expect(log).toEqual(["close"]);
    // Speech stops. The same rules apply to the next turn.
    time.advance(AFTER_WORDS_MS);
    expect(log).toEqual(["close", "close"]);
  });

  it("openTurn during agent playback, waiting past the caller deadline, and after the full reply played", () => {
    const { time, guard } = scene();
    expect(guard.openTurn()).toBeNull();
    guard.callerActivity({ words: true });
    // Enquanto o prazo corre, a vez conta como fechada: é o "tchau" seguido do desligar.
    expect(guard.openTurn()).toBeNull();
    time.advance(AFTER_WORDS_MS - 1);
    expect(guard.openTurn()).toBeNull();
    time.advance(1);
    expect(guard.openTurn()).toBe("caller_waiting");
    guard.agentAudio(1000);
    expect(guard.openTurn()).toBe("agent_speaking");
    time.advance(999);
    expect(guard.openTurn()).toBe("agent_speaking");
    time.advance(1);
    expect(guard.openTurn()).toBeNull();
    // After forced turn closure, the caller keeps waiting.
    guard.callerActivity({ words: false });
    time.advance(WHILE_SPEAKING_MS);
    expect(guard.openTurn()).toBe("caller_waiting");
    // Speech interrupted by the caller is no longer playing.
    guard.agentAudio(1000);
    guard.agentInterrupted();
    expect(guard.openTurn()).toBeNull();
  });
});

describe("repeat prompt uses the agent's language (DESA-517)", () => {
  const askedIn = (language: string): string[] => {
    const { time, log, guard } = scene(language);
    guard.callerActivity({ words: true });
    time.advance(AFTER_WORDS_MS);
    time.advance(AFTER_CLOSE_MS);
    return log;
  };

  it("uses the agent language and falls back to English for unsupported tags", () => {
    expect(askedIn("en-US")).toEqual(["close", "say:Sorry, there's a lot of noise on the line. Could you repeat that, please?"]);
    expect(askedIn("es-MX")).toEqual(["close", `say:${ASK_TO_REPEAT.es}`]);
    const today = ["close", "say:Desculpe, a linha está com bastante barulho. Pode repetir, por favor?"];
    expect(askedIn("pt-BR")).toEqual(today);
    expect(askedIn("fr")).toEqual(askedIn("en"));
  });
});
