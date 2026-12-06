// Server-render the "Motor de voz" field (slice 5b-1). Show the pipeline as disabled with the missing
// prerequisite in all three languages. Other engines stay as before.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../../../../i18n/en/agents";
import es from "../../../../i18n/es/agents";
import ptBR from "../../../../i18n/pt-BR/agents";
import type { AgentsDictionary } from "../../../../i18n/en/agents";
import { agentEngines, type Engine } from "../../../../ui/types";
import { EngineField, newAgentEngine } from "./engine-field";
import type { PipelineMissing } from "./pipeline-pieces";

const engineWith = (over: Partial<Engine>): Engine => ({
  id: "gemini-live",
  label: "Gemini Live (Google)",
  provider: "google",
  processingLocation: { kind: "undeclared" },
  requiresKey: true,
  classifyTarget: false,
  baseUrl: null,
  classifyModel: null,
  classifyModelUnmeasured: false,
  classifyKeyConfigured: false,
  voices: [],
  defaultVoice: null,
  keyConfigured: true,
  keyCheck: null,
  priceCheckedOn: "2026-11-01",
  priceSource: "https://example.com",
  ...over,
});
const GEMINI = engineWith({});
const OPENAI = engineWith({ id: "openai-realtime", label: "OpenAI Realtime", provider: "openai" });
const PIPELINE = engineWith({ id: "pipeline", label: "Pipeline (transcrição, cérebro e voz)", provider: "pipeline", requiresKey: false, keyConfigured: false, assembled: true, unavailable: { reason: "no_live_transcriber" } });

/** Missing prerequisite as computed by the page: the server's reason, or no reason if the organization has all required components. */
const missingOf = (engines: Engine[]): PipelineMissing | null => {
  const pipeline = engines.find((engine) => engine.assembled === true);
  return pipeline ? (pipeline.unavailable === null ? null : (pipeline.unavailable?.reason ?? "unknown")) : "unknown";
};
const render = (t: AgentsDictionary, engines: Engine[], value = "gemini-live", over: { pipelineOn?: boolean; missing?: PipelineMissing | null } = {}): string =>
  renderToStaticMarkup(createElement(EngineField, { t, engines, value, pipelineOn: false, missing: missingOf(engines), onChange: () => undefined, ...over }));
const escaped = (text: string): string => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

describe("EngineField", () => {
  it.each([
    ["pt-BR", ptBR, "Pipeline (desligado)", "Falta uma transcrição em tempo real neste servidor. Ela chega com a medida da R12."],
    ["en", en, "Pipeline (off)", "This server lacks a real-time transcription. It comes with the R12 measurement."],
    ["es", es, "Pipeline (apagado)", "Falta una transcripción en tiempo real en este servidor. Llega con la medición de la R12."],
  ])("In %s, Pipeline is disabled with an explanation of what is missing", (_, t, option, line) => {
    const html = render(t, [GEMINI, OPENAI, PIPELINE]);
    expect(html).toContain(`<option value="pipeline" disabled="">${option}</option>`);
    expect(html).toContain(escaped(line));
  });

  it("The other engines remain enabled with their names and no explanation line", () => {
    const before = render(ptBR, [GEMINI, OPENAI]);
    const after = render(ptBR, [GEMINI, OPENAI, PIPELINE]);
    expect(before).toContain('<option value="gemini-live" selected="">Gemini Live (Google)</option><option value="openai-realtime">OpenAI Realtime</option>');
    expect(after).toContain('<option value="gemini-live" selected="">Gemini Live (Google)</option><option value="openai-realtime">OpenAI Realtime</option>');
    expect(before).not.toContain('disabled=""');
    expect(before).not.toContain(escaped(ptBR.enginePipelineOff.no_live_transcriber ?? ""));
  });

  it.each([
    ["pt-BR", ptBR],
    ["en", en],
    ["es", es],
  ])("In %s (slices 6 and 6b), the hint locates the missing transcription key and Pipeline can be selected once configured", (_, t) => {
    const noKey = render(t, [GEMINI, engineWith({ ...PIPELINE, unavailable: { reason: "no_transcriber_key" } })]);
    expect(noKey).toContain(`<option value="pipeline" disabled="">${t.enginePipeline}</option>`);
    expect(noKey).toContain(escaped(t.enginePipelineOff.no_transcriber_key ?? "missing"));
    const ready = render(t, [GEMINI, engineWith({ ...PIPELINE, unavailable: null })]);
    expect(ready).toContain(`<option value="pipeline">${t.enginePipelineOn}</option>`);
    expect(ready).not.toContain(t.enginePipeline);
    expect(ready).toContain(escaped(t.enginePipelineReady));
  });

  it.each([
    ["pt-BR", ptBR],
    ["en", en],
    ["es", es],
  ])("In %s (slice 6b), a missing organization component disables Pipeline and explains what is missing", (_, t) => {
    const live = [GEMINI, engineWith({ ...PIPELINE, unavailable: null })];
    for (const missing of ["transcriber_unconfirmed", "no_brain", "no_voice"] as const) {
      const html = render(t, live, "gemini-live", { missing });
      expect(html).toContain(`<option value="pipeline" disabled="">${t.enginePipeline}</option>`);
      expect(html).toContain(escaped(t.enginePipelineOff[missing] ?? "missing"));
    }
    // While loading, stay disabled without a reason line or "pronto".
    const loading = render(t, live, "gemini-live", { missing: "loading" });
    expect(loading).toContain(`<option value="pipeline" disabled="">`);
    expect(loading).not.toContain("<p");
  });

  it.each([
    ["pt-BR", ptBR, "Transcrição provisória: a definitiva vem com a medida da transcrição."],
    ["en", en, "Provisional transcription: the final one comes with the transcription measurement."],
    ["es", es, "Transcripción provisional: la definitiva llega con la medición de la transcripción."],
  ])("In %s (slice 6b), the field displays Pipeline when selected and says transcription is provisional", (_, t, line) => {
    const html = render(t, [GEMINI, engineWith({ ...PIPELINE, unavailable: null })], "gemini-live", { pipelineOn: true, missing: null });
    expect(html).toContain(`<option value="pipeline" selected="">${t.enginePipelineOn}</option>`);
    expect(html).toContain('<option value="gemini-live">');
    expect(html).toContain(escaped(line));
    expect(html).not.toContain(escaped(t.enginePipelineReady));
    // If a component goes missing after selection, for example when confirmation is removed, keep the
    // selected option in the field and enabled.
    const lost = render(t, [GEMINI, engineWith({ ...PIPELINE, unavailable: null })], "gemini-live", { pipelineOn: true, missing: "no_voice" });
    expect(lost).toContain(`<option value="pipeline" selected="">${t.enginePipelineOn}</option>`);
  });

  it("An unknown reason shows the general message without exposing its code", () => {
    const html = render(ptBR, [GEMINI, engineWith({ ...PIPELINE, unavailable: { reason: "outro" as "no_live_transcriber" } })]);
    expect(html).toContain(ptBR.enginePipelineOffUnknown);
    expect(html).not.toContain("outro");
  });

  it("a new agent cannot default to Pipeline because it is excluded from agent engines", () => {
    expect(agentEngines([PIPELINE, GEMINI, OPENAI]).map((engine) => engine.id)).toEqual(["gemini-live", "openai-realtime"]);
    expect(agentEngines(undefined)).toEqual([]);
    expect(newAgentEngine(undefined, [PIPELINE, GEMINI, OPENAI])).toBe("gemini-live");
    expect(newAgentEngine(null, [PIPELINE])).toBe("");
    expect(newAgentEngine("openai-realtime", [PIPELINE, GEMINI, OPENAI])).toBe("openai-realtime");
  });
});
