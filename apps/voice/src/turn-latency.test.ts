import { describe, expect, it } from "vitest";
import { fakeClock } from "./testing/db";
import { createTurnLatencyMeter } from "./turn-latency";

describe("turn latency calculation", () => {
  it("nearest-rank percentiles for 10 turns from 100 to 1000 ms: p50 500, p90 900, maximum 1000", () => {
    const clock = fakeClock();
    const meter = createTurnLatencyMeter(clock);
    for (const ms of [1000, 100, 900, 200, 800, 300, 700, 400, 600, 500]) {
      meter.callerTurnEnded("openai-realtime", "vad", false);
      clock.advance(ms);
      meter.agentAudioDelivered();
    }
    expect(meter.summary()).toEqual({ engine: "openai-realtime", source: "vad", turns: 10, p50Ms: 500, p90Ms: 900, maxMs: 1000, toolTurns: 0, toolP50Ms: null, guardTurns: 0 });
  });

  it("measures one engine and excludes turns from a different engine after handoff", () => {
    const clock = fakeClock();
    const meter = createTurnLatencyMeter(clock);
    meter.callerTurnEnded("openai-realtime", "vad", false);
    clock.advance(400);
    meter.agentAudioDelivered();
    meter.callerTurnEnded("gemini-live", "transcript", false);
    clock.advance(100);
    meter.agentAudioDelivered();
    expect(meter.summary()).toMatchObject({ engine: "openai-realtime", source: "vad", turns: 1, p50Ms: 400 });
  });

  it("emits no event when every turn uses a tool", () => {
    const clock = fakeClock();
    const meter = createTurnLatencyMeter(clock);
    meter.callerTurnEnded("openai-realtime", "vad", true);
    clock.advance(2000);
    meter.agentAudioDelivered();
    expect(meter.summary()).toBeNull();
  });

  it("if the guard acts before a marker, counts 1 immediately from the leg's engine and source, skips if source is missing, and ignores a later marker", () => {
    const clock = fakeClock();
    const meter = createTurnLatencyMeter(clock);
    // Noise: the provider misses end of speech and the guard closes the turn without any marker.
    meter.guardActed({ engine: "openai-realtime", source: "vad" });
    expect(meter.summary()).toMatchObject({ engine: "openai-realtime", source: "vad", turns: 0, guardTurns: 1 });
    // `speech_stopped` arrives after `commit` but before the reply, and belongs to the same turn.
    meter.callerTurnEnded("openai-realtime", "vad", false);
    clock.advance(1000);
    meter.guardActed({ engine: "openai-realtime", source: "vad" });
    meter.agentAudioDelivered();
    expect(meter.summary()).toMatchObject({ turns: 0, guardTurns: 1 });

    // Without an engine marker, as with the simulated engine, a turn closed without one does not count.
    const bare = createTurnLatencyMeter(clock);
    bare.guardActed({ engine: "simulated", source: undefined });
    bare.agentAudioDelivered();
    expect(bare.summary()).toBeNull();
  });

  it("the guard removes the measured value and counts the turn once in guardTurns; all-guard events have turns 0 and null maximums", () => {
    const clock = fakeClock();
    const meter = createTurnLatencyMeter(clock);
    const gemini = { engine: "gemini-live", source: "transcript" } as const;
    meter.callerTurnEnded("gemini-live", "transcript", false);
    clock.advance(2500);
    // Turn closure and the repeat prompt happen in one turn, with the late transcript between them.
    meter.guardActed(gemini);
    meter.callerTurnEnded("gemini-live", "transcript", false);
    clock.advance(4000);
    meter.guardActed(gemini);
    clock.advance(500);
    meter.agentAudioDelivered();
    expect(meter.summary()).toEqual({ engine: "gemini-live", source: "transcript", turns: 0, p50Ms: null, p90Ms: null, maxMs: null, toolTurns: 0, toolP50Ms: null, guardTurns: 1 });
    // After the agent speaks, the next turn is separate.
    meter.callerTurnEnded("gemini-live", "transcript", false);
    meter.guardActed(gemini);
    meter.agentAudioDelivered();
    meter.callerTurnEnded("gemini-live", "transcript", false);
    clock.advance(600);
    meter.agentAudioDelivered();
    expect(meter.summary()).toMatchObject({ turns: 1, maxMs: 600, guardTurns: 2 });
  });

  it("system speech marked notAnswer removes the turn without counting it in guardTurns", () => {
    const clock = fakeClock();
    const meter = createTurnLatencyMeter(clock);
    meter.callerTurnEnded("openai-realtime", "vad", false);
    meter.notAnswer();
    meter.agentAudioDelivered();
    expect(meter.summary()).toBeNull();
  });
});
