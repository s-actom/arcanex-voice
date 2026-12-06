import { describe, expect, it } from "vitest";
import { FixedSpeechCache, countCharacters, prepareFixedSpeech, speechCostMicrocents } from "./synthesis";
import { createSimulatedSynthesizer } from "./synthesizers/simulated";
import { expireAtOnce } from "./testing/fake-http";
import { SynthesizerOpenError, type Speech, type SpeechEvents, type SpeechSynthesizer, type SynthesizerPricing } from "./types";

const PRICE: SynthesizerPricing = { centsPerThousandCharacters: 4, source: "https://exemplo.test/preco", checkedOn: "2026-11-17" };
const FAREWELL = ["Estou com um problema técnico.", "O limite de custo chegou. Até logo."];

/** A stub synthesizer counts `speak` calls and can fail or remain open indefinitely. */
function counting(behavior: "ok" | "fail-open" | "fail-mid" | "silent" | "hang" = "ok", id = "contador") {
  const calls: Array<{ voiceId: string; model?: string }> = [];
  /** As chaves conferidas por `checkKey`; `refuse` diz quais o provedor recusa. */
  const keyChecks: string[] = [];
  const refuse = new Set<string>();
  const synth: SpeechSynthesizer = {
    ...createSimulatedSynthesizer(),
    id,
    async checkKey(apiKey) {
      keyChecks.push(apiKey);
      return { result: refuse.has(apiKey) ? "rejected" : "accepted", model: "m1" };
    },
    defaultModel: "m1",
    pricing: PRICE,
    pricingOf: (model) => (model === "m1" ? PRICE : undefined),
    async speak(config) {
      calls.push({ voiceId: config.voiceId, ...(config.model ? { model: config.model } : {}) });
      if (behavior === "fail-open") throw new SynthesizerOpenError("no_credit", "sem crédito");
      const handlers: { [K in keyof SpeechEvents]?: Array<(...args: never[]) => void> } = {};
      const emit = (event: keyof SpeechEvents, ...args: unknown[]) => (handlers[event] ?? []).forEach((h) => (h as (...a: unknown[]) => void)(...args));
      let text = "";
      const speech: Speech = {
        on: (event, handler) => void (handlers[event] ??= []).push(handler as never),
        push: (chunk) => {
          text += chunk;
          emit("usage", { characters: countCharacters(chunk), costMicrocents: speechCostMicrocents(PRICE, countCharacters(chunk)), estimated: true });
        },
        end: () =>
          setImmediate(() => {
            if (behavior === "hang") return;
            if (behavior === "fail-mid") return emit("error", new Error("caiu"));
            if (behavior !== "silent") emit("audio", Buffer.alloc(text.length * 2, 1));
            emit("done");
          }),
        cancel: () => undefined,
      };
      return speech;
    },
  };
  return { synth, calls, keyChecks, refuse };
}

describe("custo da voz", () => {
  it("prices characters per thousand in microcents and returns undefined rather than zero without a price", () => {
    expect(speechCostMicrocents(PRICE, 1000)).toBe(4_000_000);
    expect(speechCostMicrocents(PRICE, 1)).toBe(4_000);
    expect(speechCostMicrocents({ ...PRICE, centsPerThousandCharacters: 8 }, 3)).toBe(24_000);
    expect(speechCostMicrocents(undefined, 50)).toBeUndefined();
    expect(countCharacters("ação 👋")).toBe(6);
  });
});

describe("prepareFixedSpeech", () => {
  it("synthesizes each fixed utterance during setup and returns its audio and estimated cost", async () => {
    const { synth, calls } = counting();
    const cache = new FixedSpeechCache();
    const result = await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache });
    expect([...result.audio.keys()]).toEqual(FAREWELL);
    expect(result.audio.get(FAREWELL[0] as string)?.length).toBeGreaterThan(0);
    const characters = FAREWELL.reduce((sum, t) => sum + countCharacters(t), 0);
    expect(result.usage).toEqual({ characters, costMicrocents: characters * 4_000, estimated: true });
    expect(calls).toEqual([
      { voiceId: "v1", model: "m1" },
      { voiceId: "v1", model: "m1" },
    ]);
  });

  it("reuses the same voice on a second call without another request or charge", async () => {
    const { synth, calls } = counting();
    const cache = new FixedSpeechCache();
    const first = await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache });
    const second = await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR", model: "m1" }, FAREWELL, "k", { cache });
    expect(calls).toHaveLength(2);
    expect(second.audio).toEqual(first.audio);
    expect(second.usage).toEqual({ characters: 0, costMicrocents: 0, estimated: true });
  });

  it("two organizations sharing the same voiceId synthesize and pay separately", async () => {
    const { synth, calls } = counting();
    const cache = new FixedSpeechCache();
    const characters = FAREWELL.reduce((sum, t) => sum + countCharacters(t), 0);
    const a = await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "chave-a", { cache });
    const b = await prepareFixedSpeech(synth, "org-b", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "chave-b", { cache });
    expect(calls).toHaveLength(4);
    expect(a.usage).toEqual({ characters, costMicrocents: characters * 4_000, estimated: true });
    expect(b.usage).toEqual({ characters, costMicrocents: characters * 4_000, estimated: true });
    expect(cache.size).toBe(4);
    // Subsequent calls within each organization do not pay again.
    const again = await prepareFixedSpeech(synth, "org-b", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "chave-b", { cache });
    expect(calls).toHaveLength(4);
    expect(again.usage).toEqual({ characters: 0, costMicrocents: 0, estimated: true });
  });

  it("checks the key only when reusing cached speech", async () => {
    const { synth, keyChecks } = counting();
    const cache = new FixedSpeechCache();
    await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k1", { cache });
    // On a cold cache, synthesis verifies the key without a separate check.
    expect(keyChecks).toEqual([]);
    await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k2", { cache });
    expect(keyChecks).toEqual(["k2"]);
  });

  it("a rejected key fails setup even with a warm cache and includes the key-check reason", async () => {
    const { synth, calls, refuse } = counting();
    const cache = new FixedSpeechCache();
    await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "boa", { cache });
    refuse.add("revogada");
    const opening = prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "revogada", { cache });
    await expect(opening).rejects.toBeInstanceOf(SynthesizerOpenError);
    await expect(opening).rejects.toMatchObject({ reason: "rejected" });
    expect(calls).toHaveLength(2);
  });

  it("a throwing checkKey also refuses setup", async () => {
    const { synth } = counting();
    const cache = new FixedSpeechCache();
    await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache });
    const broken: SpeechSynthesizer = { ...synth, checkKey: () => Promise.reject(new Error("caiu")) };
    await expect(prepareFixedSpeech(broken, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache })).rejects.toMatchObject({
      reason: "unreachable",
    });
  });

  it("the organization is required", async () => {
    const { synth, calls } = counting();
    await expect(prepareFixedSpeech(synth, "", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache: new FixedSpeechCache() })).rejects.toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(0);
  });

  it("two concurrent setup calls pay only once", async () => {
    const { synth, calls } = counting();
    const cache = new FixedSpeechCache();
    const [a, b] = await Promise.all([
      prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache }),
      prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache }),
    ]);
    expect(calls).toHaveLength(2);
    expect((a.usage.characters ?? 0) + (b.usage.characters ?? 0)).toBe(FAREWELL.reduce((sum, t) => sum + countCharacters(t), 0));
  });

  it("a different voice, model, or synthesizer requests new audio", async () => {
    const { synth, calls } = counting();
    const cache = new FixedSpeechCache();
    await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache });
    await prepareFixedSpeech(synth, "org-a", { voiceId: "v2", language: "pt-BR" }, FAREWELL, "k", { cache });
    await prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR", model: "m2" }, FAREWELL, "k", { cache });
    const other = counting("ok", "outro");
    await prepareFixedSpeech(other.synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache });
    expect(calls).toHaveLength(6);
    expect(other.calls).toHaveLength(2);
    expect(cache.size).toBe(8);
  });

  it("omits cost for an unpriced model rather than returning zero", async () => {
    const { synth } = counting();
    // The stub charges the configured PRICE, but one usage event without cost makes the total unpriced.
    const unpriced: SpeechSynthesizer = {
      ...synth,
      async speak(config, key, options) {
        const speech = await synth.speak(config, key, options);
        return {
          ...speech,
          on: (event, handler) =>
            event === "usage"
              ? speech.on("usage", (usage) => (handler as SpeechEvents["usage"])({ characters: usage.characters, estimated: true }))
              : speech.on(event, handler),
        };
      },
    };
    const result = await prepareFixedSpeech(unpriced, "org-a", { voiceId: "v1", language: "pt-BR", model: "m9" }, ["Oi"], "k", { cache: new FixedSpeechCache() });
    expect(result.usage).toEqual({ characters: 2, estimated: true });
  });

  it.each(["fail-open", "fail-mid", "silent"] as const)("preparation failure (%s) refuses setup and leaves the cache empty", async (behavior) => {
    const { synth, calls } = counting(behavior);
    const cache = new FixedSpeechCache();
    const opening = prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache });
    await expect(opening).rejects.toBeInstanceOf(SynthesizerOpenError);
    expect(cache.size).toBe(0);
    await expect(prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, FAREWELL, "k", { cache })).rejects.toBeInstanceOf(SynthesizerOpenError);
    expect(calls.length).toBe(4);
  });

  it("utterance that does not finish before deadline refuses setup with unreachable", async () => {
    const { synth } = counting("hang");
    await expect(
      prepareFixedSpeech(synth, "org-a", { voiceId: "v1", language: "pt-BR" }, ["Oi"], "k", { cache: new FixedSpeechCache(), schedule: expireAtOnce }),
    ).rejects.toMatchObject({ reason: "unreachable" });
  });

  it("works end to end with the simulated voice", async () => {
    const result = await prepareFixedSpeech(createSimulatedSynthesizer(), "org-a", { voiceId: "simulated", language: "pt-BR" }, ["Até logo."], "", { cache: new FixedSpeechCache() });
    expect(result.audio.get("Até logo.")).toHaveLength(9 * 160);
    expect(result.usage).toEqual({ characters: 9, costMicrocents: 0, estimated: true });
  });
});
