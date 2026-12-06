// The three steps before the first call, shared between Calls and the Settings hub (part 3 of the design).
import { describe, expect, it } from "vitest";
import { engineReady, firstSteps, firstStepsPending } from "./first-steps";
import type { Engine } from "./types";

const engine = (requiresKey: boolean, keyConfigured: boolean): Engine => ({ id: "x", requiresKey, keyConfigured }) as Engine;

describe("os primeiros passos", () => {
  it("Counts only an engine that needs and has a key as configured", () => {
    expect(engineReady(undefined)).toBeUndefined();
    expect(engineReady([])).toBe(false);
    // The simulated engine does not count because it requires no key.
    expect(engineReady([engine(false, false), engine(true, false)])).toBe(false);
    expect(engineReady([engine(false, false), engine(true, true)])).toBe(true);
  });

  it("A new organization shows all three pending steps in order", () => {
    const steps = firstSteps({ agents: [], trunks: [], engines: [engine(false, false), engine(true, false)] });
    expect(steps.map((step) => [step.key, step.href, step.done])).toEqual([
      ["agent", "/agents", false],
      ["line", "/line", false],
      ["engine", "/settings/ai", false],
    ]);
    expect(firstStepsPending({ agents: [], trunks: [], engines: [] })).toHaveLength(3);
  });

  it("Hides the card only after an agent, line, and key are configured", () => {
    const keyed = [engine(true, true)];
    expect(firstStepsPending({ agents: [{}], trunks: [{}], engines: keyed })).toBeNull();
    expect(firstStepsPending({ agents: [], trunks: [{}], engines: keyed })).not.toBeNull();
    expect(firstStepsPending({ agents: [{}], trunks: [], engines: keyed })).not.toBeNull();
    expect(firstStepsPending({ agents: [{}], trunks: [{}], engines: [engine(true, false)] })).not.toBeNull();
  });

  it("Hides the card while any request is pending", () => {
    expect(firstStepsPending({ agents: undefined, trunks: [], engines: [] })).toBeNull();
    expect(firstStepsPending({ agents: [], trunks: undefined, engines: [] })).toBeNull();
    expect(firstStepsPending({ agents: [], trunks: [], engines: undefined })).toBeNull();
  });
});
