import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDecisionModels, loadEngines, loadSynthesizers, loadTranscribers } from "./load";
import { isPipelineEngine } from "./types";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const fixtureEngine = (id: string): string => `
export default {
  id: ${JSON.stringify(id)},
  label: "Motor de fixture",
  pricing: { checkedOn: "2026-11-10", source: "fixture" },
  async connect() { throw new Error("fixture"); },
  async checkKey() { return { result: "not_needed" }; },
};
`;

describe("loadEngines", () => {
  it("discovers the three foundation engines and pipeline, which alone assembles components (slice 5b-1)", async () => {
    const engines = await loadEngines();
    expect([...engines.keys()].sort()).toEqual(["gemini-live", "openai-realtime", "pipeline", "simulated"]);
    expect(engines.get("simulated")?.keyless).toBe(true);
    expect([...engines.values()].filter(isPipelineEngine).map((engine) => engine.id)).toEqual(["pipeline"]);
    for (const engine of engines.values()) expect(engine.pricing.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("discovers a new engine file and ignores test files", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-engines-"));
    await writeFile(join(dir, "fixture.ts"), fixtureEngine("fixture"));
    await writeFile(join(dir, "fixture.test.ts"), "throw new Error('arquivo de teste não pode ser importado');");
    const engines = await loadEngines(dir);
    expect([...engines.keys()]).toEqual(["fixture"]);
    expect(engines.get("fixture")?.label).toBe("Motor de fixture");
  });

  it("rejects a missing default engine export and a duplicate ID", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-engines-"));
    await writeFile(join(dir, "broken.ts"), "export default { id: 'broken' };");
    await expect(loadEngines(dir)).rejects.toThrow(/broken\.ts/);
    await rm(join(dir, "broken.ts"));
    await writeFile(join(dir, "first.ts"), fixtureEngine("same"));
    await writeFile(join(dir, "second.ts"), fixtureEngine("same"));
    await expect(loadEngines(dir)).rejects.toThrow(/duplicate voice engine ID/);
  });
});

describe("loadDecisionModels", () => {
  it("discovers Jev, Laya, and the simulator from deciders/, with only Jev requiring a key", async () => {
    const models = await loadDecisionModels();
    expect([...models.keys()].sort()).toEqual(["jev", "laya", "simulated"]);
    expect(models.get("simulated")?.keyless).toBe(true);
    expect(models.get("laya")?.keyless).toBe(true);
    expect(models.get("jev")?.keyless).toBeFalsy();
    for (const model of models.values()) expect(model.pricing.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("rejects a missing default model export", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-deciders-"));
    await writeFile(join(dir, "broken.ts"), "export default { id: 'broken' };");
    await expect(loadDecisionModels(dir)).rejects.toThrow(/broken\.ts/);
  });
});

const fixtureSynthesizer = (id: string): string => `
export default {
  id: ${JSON.stringify(id)},
  label: "Voz de fixture",
  defaultModel: "m",
  pricing: { centsPerThousandCharacters: 1, checkedOn: "2026-11-17", source: "fixture" },
  pricingOf() { return undefined; },
  async listVoices() { return { ok: true, voices: [] }; },
  async checkKey() { return { result: "not_needed" }; },
  async speak() { throw new Error("fixture"); },
};
`;

describe("loadSynthesizers", () => {
  it("discovers ElevenLabs and the simulator from synthesizers/, with only the simulator requiring no key", async () => {
    const synthesizers = await loadSynthesizers();
    expect([...synthesizers.keys()].sort()).toEqual(["elevenlabs", "simulated"]);
    expect(synthesizers.get("simulated")?.keyless).toBe(true);
    expect(synthesizers.get("elevenlabs")?.keyless).toBeFalsy();
    for (const synthesizer of synthesizers.values()) {
      expect(synthesizer.pricing.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(synthesizer.pricing.source).not.toBe("");
      expect(synthesizer.pricingOf(synthesizer.defaultModel)).toEqual(synthesizer.pricing);
    }
  });

  it("a new voice needs only one new file, and files without a voice or with duplicate IDs are rejected", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-synthesizers-"));
    await writeFile(join(dir, "fixture.ts"), fixtureSynthesizer("fixture"));
    await writeFile(join(dir, "fixture.test.ts"), "throw new Error('arquivo de teste não pode ser importado');");
    expect([...(await loadSynthesizers(dir)).keys()]).toEqual(["fixture"]);
    await writeFile(join(dir, "broken.ts"), "export default { id: 'broken' };");
    await expect(loadSynthesizers(dir)).rejects.toThrow(/broken\.ts/);
    await rm(join(dir, "broken.ts"));
    await writeFile(join(dir, "second.ts"), fixtureSynthesizer("fixture"));
    await expect(loadSynthesizers(dir)).rejects.toThrow(/duplicate synthesizer ID/);
  });
});

const fixtureTranscriber = (id: string): string => `
export default {
  id: ${JSON.stringify(id)},
  label: "Transcritor de fixture",
  maxVocabulary: 10,
  pricing: { checkedOn: "2026-11-15", source: "fixture" },
  async connect() { throw new Error("fixture"); },
};
`;

describe("loadTranscribers", () => {
  it("discovers local transcribers: the simulator without a key and OpenAI with its engine key", async () => {
    const transcribers = await loadTranscribers();
    expect([...transcribers.keys()].sort()).toEqual(["openai", "simulated"]);
    expect(transcribers.get("simulated")?.keyless).toBe(true);
    expect(transcribers.get("openai")?.keySetting).toBe("engine.openai-realtime.api_key");
    for (const transcriber of transcribers.values()) expect(transcriber.pricing.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("discovers a new transcriber file and ignores test files", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-transcribers-"));
    await writeFile(join(dir, "fixture.ts"), fixtureTranscriber("fixture"));
    await writeFile(join(dir, "fixture.test.ts"), "throw new Error('arquivo de teste não pode ser importado');");
    const transcribers = await loadTranscribers(dir);
    expect([...transcribers.keys()]).toEqual(["fixture"]);
    expect(transcribers.get("fixture")?.maxVocabulary).toBe(10);
  });

  it("rejects a missing default transcriber export, an engine in its place, or a duplicate ID", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-transcribers-"));
    await writeFile(join(dir, "engine.ts"), fixtureEngine("engine"));
    await expect(loadTranscribers(dir)).rejects.toThrow(/engine\.ts: the default export is not a StreamingTranscriber/);
    await rm(join(dir, "engine.ts"));
    await writeFile(join(dir, "first.ts"), fixtureTranscriber("same"));
    await writeFile(join(dir, "second.ts"), fixtureTranscriber("same"));
    await expect(loadTranscribers(dir)).rejects.toThrow(/second\.ts: duplicate transcriber ID: same/);
  });

  it("rejects unrelated keySetting values and accepts engine.<id>.api_key", async () => {
    dir = await mkdtemp(join(tmpdir(), "deskvoice-transcribers-"));
    const withKey = (keySetting: string): string => fixtureTranscriber("fixture").replace("maxVocabulary: 10,", `maxVocabulary: 10, keySetting: ${JSON.stringify(keySetting)},`);
    // Use a separate file for each case because imports are cached by path.
    for (const [index, bad] of ["voice.elevenlabs.api_key", "engine.openai-realtime.consent", "engine..api_key", "smtp.password"].entries()) {
      await writeFile(join(dir, `bad${index}.ts`), withKey(bad));
      await expect(loadTranscribers(dir), bad).rejects.toThrow(/keySetting must point to an engine key/);
      await rm(join(dir, `bad${index}.ts`));
    }
    await writeFile(join(dir, "fixture.ts"), withKey("engine.openai-realtime.api_key"));
    expect((await loadTranscribers(dir)).get("fixture")?.keySetting).toBe("engine.openai-realtime.api_key");
  });
});
