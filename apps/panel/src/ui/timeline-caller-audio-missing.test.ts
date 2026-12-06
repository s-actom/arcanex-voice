import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../i18n/en/timeline";
import es from "../i18n/es/timeline";
import { LocaleProvider } from "../i18n/provider";
import ptBR from "../i18n/pt-BR/timeline";
import type { CallEvent } from "./types";
import { Timeline } from "./timeline";

/** WhatsApp call with no caller sound, as recorded by `whatsapp-calls.ts` (DESA-591). */
const events = [
  { id: "1", kind: "caller_audio_missing", at: "2026-12-01T12:00:14.000Z", payload: { channel: "whatsapp", messages: 0, samples: 0, connectedSeconds: 14 } },
  { id: "2", kind: "call_ended", at: "2026-12-01T12:00:14.500Z", payload: { status: "completed", reason: "caller_hangup", costCents: 1, seconds: 15 } },
] as CallEvent[];

const visible = (locale: "pt-BR" | "en" | "es"): string =>
  renderToStaticMarkup(createElement(LocaleProvider, { locale, children: createElement(Timeline, { events, live: false, agentName: "Ana" }) }))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'");

describe("Timeline: a call through WhatsApp with no caller audio", () => {
  it("Shows event text with connected duration in all three languages and hides the raw event name", () => {
    for (const [locale, dict] of [["pt-BR", ptBR], ["en", en], ["es", es]] as const) {
      const html = visible(locale);
      expect(html).toContain(dict.events.caller_audio_missing.replace("{seconds}", "14"));
      expect(html).not.toContain("caller_audio_missing");
      expect(html).not.toContain(dict.events.unknown);
    }
  });
});
