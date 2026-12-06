// The voice card keeps the notice visible with or without a saved key. Users who can configure see the
// confirmation. The panel never fills back the key value (design R5, slice 1b).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ptBR from "../../../../i18n/pt-BR/voice";
import { SynthesizerCard, type SynthesizerView } from "./card";

const base: SynthesizerView = {
  id: "elevenlabs",
  label: "ElevenLabs",
  provider: "elevenlabs",
  processingLocation: { kind: "undeclared" },
  keyUrl: "https://elevenlabs.io/app/settings/api-keys",
  configured: false,
  keyCheck: null,
  consent: null,
};

const render = (voice: SynthesizerView): string => renderToStaticMarkup(createElement(SynthesizerCard, { voice, t: ptBR, onChanged: () => undefined }));

describe("Voice card", () => {
  it("Shows the notice without a key and keeps it visible with an accepted saved key", () => {
    const saved: SynthesizerView = {
      ...base,
      configured: true,
      keyCheck: { result: "accepted", checkedAt: "2026-11-17T17:00:00.000Z" },
      consent: { name: "Ana", at: "2026-11-17T17:00:00.000Z" },
    };
    for (const voice of [base, saved]) {
      const html = render(voice);
      expect(html).toContain('data-testid="voice-notice"');
      expect(html).toContain("https://elevenlabs.io/privacy-policy");
      expect(html).toContain("não declara onde processa");
      expect(html).toContain("O texto que o agente fala na ligação vai para a ElevenLabs. Ele pode repetir");
    }
    const html = render(saved);
    expect(html).toContain("Envio confirmado por Ana");
    expect(html).toContain("aceita.");
  });

  it("Identifies a former teammate as the person who confirmed without inventing a name", () => {
    const html = render({ ...base, configured: true, consent: { name: null, at: "2026-11-17T17:00:00.000Z" } });
    expect(html).toContain("Envio confirmado por uma pessoa que saiu da equipe");
  });

  it("The key field starts empty even when a key is saved", () => {
    const html = render({ ...base, configured: true });
    expect(html).toMatch(/<input[^>]*type="password"[^>]*value=""/);
  });
});
