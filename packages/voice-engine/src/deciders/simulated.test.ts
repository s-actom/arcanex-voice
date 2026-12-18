import { describe, expect, it } from "vitest";
import { speechFilterQuestions } from "../speech-filter";
import simulated, { createSimulatedDecider } from "./simulated";

const input = { state: "Caller: alô", questions: speechFilterQuestions("alô", ["Mendonça"]) };

describe("stub decision model", () => {
  it("defaults to neutral answers at no cost: caller speech and no reading substitution", async () => {
    expect(await simulated.decide("", input)).toMatchObject({
      ok: true,
      costMicrocents: 0,
      answers: { background: { kind: "noul", value: 1 }, finished: { kind: "noul", value: 0.5 }, reading: { kind: "choice", choice: "nenhum" } },
    });
  });

  it("returns late if the deadline expires and discards the eventual answer", async () => {
    const fns = new Map<number, () => void>();
    const schedule = (fn: () => void, delayMs: number) => (fns.set(delayMs, fn), () => fns.delete(delayMs));
    const decider = createSimulatedDecider(() => ({ answers: {}, delayMs: 5000 }));
    const pending = decider.decide("", input, { timeoutMs: 1000, schedule });
    expect([...fns.keys()]).toEqual([1000]);
    fns.get(1000)?.();
    expect(await pending).toMatchObject({ ok: false, failure: "late" });
  });
});
