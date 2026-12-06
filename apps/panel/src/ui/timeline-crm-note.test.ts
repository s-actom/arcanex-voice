import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../i18n/en/timeline";
import es from "../i18n/es/timeline";
import { LocaleProvider } from "../i18n/provider";
import ptBR from "../i18n/pt-BR/timeline";
import type { CallEvent } from "./types";
import { Timeline } from "./timeline";

/** CRM note delivery outcomes as recorded by `deliver_crm_note`. */
const sent = { id: "1", kind: "crm_note_sent", at: "2026-11-30T12:00:00.000Z", payload: { status: 201, attempt: 1 } } as CallEvent;
const event = (id: string, payload: Record<string, unknown>): CallEvent => ({ id, kind: "crm_note_failed", at: "2026-11-30T12:00:01.000Z", payload }) as CallEvent;

const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");

const visible = (locale: "pt-BR" | "en" | "es", events: CallEvent[]): string =>
  renderToStaticMarkup(createElement(LocaleProvider, { locale, children: createElement(Timeline, { events, live: false, agentName: "Ana" }) }))
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

const DICTS = [["pt-BR", ptBR], ["en", en], ["es", es]] as const;
const reason = (dict: typeof ptBR, code: string): string => {
  const text = dict.events.crm_note_failed_reasons[code];
  if (text === undefined) throw new Error(`falta crm_note_failed_reasons.${code} no dicionário`);
  return text;
};

describe("Timeline: call summary as a note in CRM (issue 330, slice 3)", () => {
  it("Shows a saved note with its own message and HTTP in all three languages", () => {
    for (const [locale, dict] of DICTS) {
      const html = visible(locale, [sent]);
      expect(html).toContain(fill(dict.events.crm_note_sent, { status: "201" }));
      expect(html).not.toContain(dict.events.unknown);
      expect(html).not.toContain("crm_note_sent");
    }
  });

  it("Each failure reason has copy in all three languages, and only retryable failures mention an attempt", () => {
    const codes = ["no_conversation", "no_whatsapp", "channel_unavailable", "rate_limited", "http", "timeout", "unreachable", "uncertain", "off", "erased", "no_number"];
    for (const [locale, dict] of DICTS) {
      for (const code of codes) {
        const html = visible(locale, [event(code, { reason: code, status: ["http", "no_conversation", "no_whatsapp", "channel_unavailable", "rate_limited"].includes(code) ? 404 : null, attempt: 1, retrying: false })]);
        expect(html).toContain(dict.events.crm_note_failed);
        expect(html).toContain(fill(reason(dict, code), { status: "404" }));
        expect(html).not.toContain("crm_note_failed");
      }
      expect(visible(locale, [event("r", { reason: "timeout", status: null, attempt: 1, retrying: true })])).toContain(fill(dict.events.crm_note_failed_retrying, { attempt: "1" }));
      expect(visible(locale, [event("g", { reason: "http", status: 500, attempt: 3, retrying: false })])).toContain(fill(dict.events.crm_note_failed_gave_up, { attempt: "3" }));
      expect(visible(locale, [event("u", { reason: "uncertain", status: null, attempt: 1, retrying: false })])).not.toContain(fill(dict.events.crm_note_failed_gave_up, { attempt: "1" }));
      expect(visible(locale, [event("c", { reason: "channel_unavailable", status: 409, attempt: 1, retrying: true })])).toContain(fill(dict.events.crm_note_failed_retrying, { attempt: "1" }));
      expect(visible(locale, [event("w", { reason: "no_whatsapp", status: 422, attempt: 1, retrying: false })])).not.toContain(fill(dict.events.crm_note_failed_gave_up, { attempt: "1" }));
    }
  });

  it("A connector no longer pointing to CRM has distinct wording and no failure title", () => {
    const skipped = { id: "s", kind: "crm_note_skipped", at: "2026-11-30T12:00:02.000Z", payload: { reason: "no_crm" } } as CallEvent;
    for (const [locale, dict] of DICTS) {
      const html = visible(locale, [skipped]);
      expect(html).toContain(dict.events.crm_note_skipped);
      expect(html).not.toContain(dict.events.crm_note_failed);
      expect(html).not.toContain("crm_note_skipped");
    }
  });
});
