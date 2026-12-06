// Settings hub (part 3 of the design). Each card derives its status from a read the corresponding screen
// already makes, and never shows "pronto" when the feature does not work.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import calls from "../../../i18n/pt-BR/calls";
import settings from "../../../i18n/pt-BR/settings";
import { firstSteps } from "../../../ui/first-steps";
import { SettingsHub, type HubView } from "./hub";
import { enginesState, webhooksState, whatsappState } from "./hub-state";
import type { ServiceData } from "./optional-service";

const t = settings.hub;
const base: HubView = { steps: null, engines: null, whatsapp: null, webhooks: null };
const render = (view: Partial<HubView>): string => renderToStaticMarkup(createElement(SettingsHub, { view: { ...base, ...view }, t, steps: calls.empty }));
/** Card markup from `data-card` to the end of the link. */
const card = (html: string, key: string): string => {
  const start = html.indexOf(`data-card="${key}"`);
  expect(start, key).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</a>", start));
};
const whatsapp = (service: ServiceData["service"], status: ServiceData["status"], available = true) => whatsappState({ available, service, status });

describe("Settings hub card states", () => {
  it("WhatsApp is ready only when its session is connected", () => {
    expect(whatsapp("running", "connected")).toBe("ready");
    for (const status of ["qr", "disconnected", "starting", "failed"] as const) expect(whatsapp("running", status), status).toBe("missing");
    for (const service of ["preparing", "failed", "removing"] as const) expect(whatsapp(service, "disconnected"), service).toBe("missing");
    expect(whatsapp("absent", "disconnected")).toBe("off");
    expect(whatsappState(undefined)).toBeNull();
  });

  it("WhatsApp is not ready when the service is down, even with a saved connected status", () => {
    for (const service of ["preparing", "failed", "removing"] as const) expect(whatsapp(service, "connected"), service).toBe("missing");
    expect(whatsapp("absent", "connected")).toBe("off");
  });

  it("WhatsApp is not ready when the service is unavailable, even with a connected status", () => {
    expect(whatsapp("running", "connected", false)).toBe("missing");
    expect(whatsapp("failed", "connected", false)).toBe("missing");
    expect(whatsapp("absent", "disconnected", false)).toBe("off");
  });

  it("The card is not ready with WhatsApp in QR or disconnected", () => {
    for (const status of ["qr", "disconnected"] as const) {
      const html = card(render({ whatsapp: whatsapp("running", status) }), "whatsapp");
      expect(html, status).not.toContain(`>${t.state.ready}<`);
      expect(html, status).toContain(`>${t.state.missing}<`);
    }
    expect(card(render({ whatsapp: whatsapp("running", "connected") }), "whatsapp")).toContain(`>${t.state.ready}<`);
  });

  it("A WhatsApp service failure takes precedence over a saved connected status", () => {
    const html = card(render({ whatsapp: whatsapp("failed", "connected") }), "whatsapp");
    expect(html).not.toContain(`>${t.state.ready}<`);
    expect(html).toContain(`>${t.state.missing}<`);
  });

  it("Engines are ready with a key, incomplete without one, and have no state when unread", () => {
    expect(enginesState(true)).toBe("ready");
    expect(enginesState(false)).toBe("missing");
    expect(enginesState(undefined)).toBeNull();
  });

  it("Webhooks are off without any address and have no state with an address or without a reading", () => {
    expect(webhooksState(null, true)).toBe("off");
    expect(webhooksState([], true)).toBe("off");
    expect(webhooksState([{ name: "a", url: "https://a" }], true)).toBeNull();
    expect(webhooksState(undefined, false)).toBeNull();
  });

  it("Unread areas have no state, and each card opens its existing page", () => {
    const html = render({ engines: "ready", whatsapp: "ready", webhooks: "off" });
    const hrefs: Record<string, string> = {
      engines: "/settings/ai",
      brains: "/settings/brains",
      voice: "/settings/voice",
      speechFilter: "/settings/speech-filter",
      analysts: "/settings/analysts",
      outcome: "/settings/after-call",
      whatsapp: "/settings/whatsapp",
      webhooks: "/settings/integrations",
      rules: "/settings/calls",
      privacy: "/settings/privacy",
    };
    for (const [key, href] of Object.entries(hrefs)) {
      const start = html.lastIndexOf("<a", html.indexOf(`data-card="${key}"`));
      expect(html.slice(start, html.indexOf(">", start)), key).toContain(`href="${href}"`);
    }
    for (const key of ["brains", "voice", "speechFilter", "analysts", "outcome", "rules", "privacy"]) {
      for (const state of Object.values(t.state)) expect(card(html, key), key).not.toContain(`>${state}<`);
    }
  });

  it("The System card is absent because updates live in installation settings, and Getting Started is hidden when no steps remain", () => {
    expect(render({})).not.toContain('data-card="system"');
    expect(render({})).not.toContain('href="/settings/system"');
    expect(render({})).not.toContain(t.firstSteps.title);
    const html = render({ steps: firstSteps({ agents: [], trunks: [], engines: [] }) });
    expect(html).toContain(t.firstSteps.title);
    for (const label of Object.values(calls.empty.steps)) expect(html).toContain(label);
  });
});
