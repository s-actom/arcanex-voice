import { describe, expect, it } from "vitest";
import gemini from "./engines/gemini-live";
import openai from "./engines/openai-realtime";

describe("engine voices", () => {
  it.each([gemini, openai])("$label: includes the default voice and has no duplicates", (engine) => {
    const ids = (engine.voices ?? []).map((voice) => voice.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(engine.defaultVoice);
  });
});
