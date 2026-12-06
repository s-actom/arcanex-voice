// Server-render the "Voz" field (DESA-397, slice 1a, and the ElevenLabs row in slice 5b-1). Provider groups
// come from `provider`. A missing sample disables "Ouvir" and gives a reason in all three languages. A
// missing locale sample falls back to pt-BR with a notice. Nothing downloads before clicking, and a saved
// voice absent from the list remains visible.
import type { EngineVoice } from "@deskvoice/voice-engine";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../../../../i18n/en/agents";
import es from "../../../../i18n/es/agents";
import ptBR from "../../../../i18n/pt-BR/agents";
import type { AgentsDictionary } from "../../../../i18n/en/agents";
import type { Engine } from "../../../../ui/types";
import { VoiceField, engineNameBeside } from "./voice-field";
import { sampleFor, selectedVoice } from "./voice-sample";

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
  voices: [{ id: "Kore", style: "Firm" }, { id: "Puck", style: "Upbeat" }],
  defaultVoice: "Kore",
  keyConfigured: true,
  keyCheck: null,
  priceCheckedOn: "2026-11-01",
  priceSource: "https://example.com",
  ...over,
});

const render = (t: AgentsDictionary, engine: Engine | undefined, voiceId = "", language = "pt-BR"): string =>
  renderToStaticMarkup(createElement(VoiceField, { t, engine, voiceId, language, onChange: () => undefined }));

/** The "Ouvir" button and its disabled state. */
const listenButton = (html: string, t: AgentsDictionary): string | undefined => new RegExp(`<button[^>]*>(?:(?!</button>).)*${t.voiceListen}</button>`).exec(html)?.[0];

const escaped = (text: string): string => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

describe("VoiceField", () => {
  it.each([
    ["pt-BR", ptBR, "Esta voz ainda não tem amostra. Teste numa ligação."],
    ["en", en, "This voice has no sample yet. Try it on a call."],
    ["es", es, "Esta voz aún no tiene muestra. Pruébala en una llamada."],
  ])("explains a missing sample and disables playback in %s", (_, t, line) => {
    const html = render(t, engineWith({}));
    expect(html).toContain(line);
    expect(listenButton(html, t)).toMatch(/disabled=""/);
    expect(html).not.toContain("<audio");
  });

  it("labels the voice group with its provider and engine", () => {
    // Show the provider once: "Google · Gemini Live", without appending "Google · Gemini Live (Google)".
    expect(render(ptBR, engineWith({}))).toContain('<optgroup label="Google · Gemini Live">');
    expect(render(ptBR, engineWith({}))).not.toContain("(Google)");
    expect(render(ptBR, engineWith({ id: "openai-realtime", label: "OpenAI Realtime", provider: "openai" }))).toContain('<optgroup label="OpenAI · OpenAI Realtime">');
    // Show the original provider name if it is absent from the dictionary.
    expect(render(en, engineWith({ provider: "acme", label: "Acme Voice" }))).toContain('<optgroup label="acme · Acme Voice">');
    expect(render(es, engineWith({}))).toContain(escaped("Las voces del proveedor Google, por el motor Gemini Live."));
    // Remove only a provider repeated at the end. Preserve parentheses that contain other information.
    expect(engineNameBeside("Gemini Live (Google)", "Google")).toBe("Gemini Live");
    expect(engineNameBeside("Gemini Live (beta)", "Google")).toBe("Gemini Live (beta)");
    expect(engineNameBeside("OpenAI Realtime", "OpenAI")).toBe("OpenAI Realtime");
  });

  it("enables sample playback without preloading audio", () => {
    const voices: EngineVoice[] = [{ id: "Kore", sample: { "pt-BR": "voice-samples/gemini-live/Kore.pt-BR.mp3" } }];
    const html = render(ptBR, engineWith({ voices }));
    expect(listenButton(html, ptBR)).not.toMatch(/disabled=""/);
    expect(html).toContain('<audio preload="none" src="/voice-samples/gemini-live/Kore.pt-BR.mp3">');
    expect(html).not.toContain(ptBR.voiceNoSample);
    expect(html).not.toContain(ptBR.voiceSampleInPortuguese);
  });

  it("labels the Portuguese fallback in English when an English sample is unavailable", () => {
    const voices: EngineVoice[] = [{ id: "Kore", sample: { "pt-BR": "voice-samples/gemini-live/Kore.pt-BR.mp3" } }];
    const html = render(en, engineWith({ voices }), "", "en-US");
    expect(html).toContain('src="/voice-samples/gemini-live/Kore.pt-BR.mp3"');
    expect(html).toContain(escaped(en.voiceSampleInPortuguese));
  });

  it("keeps a saved voice that no longer appears in the provider list", () => {
    const voices: EngineVoice[] = [{ id: "Kore", sample: { "pt-BR": "voice-samples/gemini-live/Kore.pt-BR.mp3" } }];
    const html = render(ptBR, engineWith({ voices }), "Zephyr-antiga");
    expect(html).toContain('<option value="Zephyr-antiga" selected="">Zephyr-antiga (fora da lista do motor)</option>');
    expect(html).toContain(ptBR.voiceNoSample);
    expect(html).not.toContain("<audio");
  });

  it("links to the ElevenLabs settings in Pipeline and explains when its voices become available", () => {
    for (const t of [ptBR, en, es]) {
      const html = render(t, engineWith({}));
      expect(html).toContain(escaped(t.voiceElevenLabs));
      expect(t.voiceElevenLabs).toMatch(/Pipeline/);
      expect(html).toContain(`href="#pipeline"`);
      expect(html).toContain(escaped(t.voiceElevenLabsLink));
      expect(html.match(/<option /g)).toHaveLength(3);
    }
  });

  it("keeps the ElevenLabs notice when the simulated engine has no voice choices", () => {
    const html = render(ptBR, engineWith({ id: "simulated", provider: "none", label: "Simulado", voices: [], defaultVoice: null }));
    expect(listenButton(html, ptBR)).toBeUndefined();
    expect(html).toContain(escaped(ptBR.voiceElevenLabs));
  });
});

describe("sampleFor", () => {
  const voice: EngineVoice = { id: "Kore", sample: { "pt-BR": "a/pt.mp3", es: "a/es.mp3" } };

  it("selects a sample by the agent language prefix", () => {
    expect(sampleFor(voice, "es-MX")).toEqual({ src: "/a/es.mp3", inPortuguese: false });
    expect(sampleFor(voice, "pt-BR")).toEqual({ src: "/a/pt.mp3", inPortuguese: false });
    expect(sampleFor(voice, "pt")).toEqual({ src: "/a/pt.mp3", inPortuguese: false });
  });

  it("marks the Portuguese fallback when the selected language has no sample", () => {
    expect(sampleFor(voice, "en")).toEqual({ src: "/a/pt.mp3", inPortuguese: true });
    expect(sampleFor(voice, "")).toEqual({ src: "/a/pt.mp3", inPortuguese: true });
  });

  it("returns no sample when both the selected language and Portuguese are unavailable", () => {
    expect(sampleFor({ id: "x", sample: { es: "a/es.mp3" } }, "en")).toBeNull();
    expect(sampleFor({ id: "x" }, "pt-BR")).toBeNull();
    expect(sampleFor(undefined, "pt-BR")).toBeNull();
  });

  it("plays the engine default when the voice field uses its default", () => {
    const voices: EngineVoice[] = [{ id: "Kore" }, { id: "Puck" }];
    expect(selectedVoice(voices, "", "Puck")?.id).toBe("Puck");
    expect(selectedVoice(voices, "Kore", "Puck")?.id).toBe("Kore");
    expect(selectedVoice(voices, "", null)).toBeUndefined();
  });
});
