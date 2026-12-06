import { describe, expect, it } from "vitest";
import { loadEngines } from "../load";
import simulated from "./simulated";

// Discover engines from the directory so new engines enter this test automatically.
const engines = [...(await loadEngines()).values()];

describe("voice engine processing location", () => {
  it("every engine declares the processor and location", () => {
    for (const engine of engines) {
      expect(engine.provider.length, `${engine.id} sem provedor`).toBeGreaterThan(0);
      expect(["this-server", "undeclared", "country"], `${engine.id} sem lugar de processamento`).toContain(engine.processingLocation.kind);
    }
  });

  it("declaring a country requires a dated source URL", () => {
    for (const engine of engines) {
      const location = engine.processingLocation;
      if (location.kind !== "country") continue;
      expect(location.country.length, `${engine.id} declara país vazio`).toBeGreaterThan(0);
      expect(location.source.url, `${engine.id} sem URL da fonte`).toMatch(/^https:\/\//);
      expect(location.source.checkedOn, `${engine.id} com fonte sem data`).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("the simulator runs on this server without contacting a provider", () => {
    expect(simulated.processingLocation).toEqual({ kind: "this-server" });
    expect(simulated.provider).toBe("none");
  });
});
