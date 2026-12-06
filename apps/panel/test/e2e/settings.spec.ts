import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";
import agents from "../../src/i18n/en/agents";
import approvals from "../../src/i18n/en/approvals";
import commonPtBR from "../../src/i18n/pt-BR/common";
import commonEs from "../../src/i18n/es/common";
import { LOCALE_COOKIE } from "../../src/i18n/locales";
import calls from "../../src/i18n/en/calls";
import common from "../../src/i18n/en/common";
import line from "../../src/i18n/en/line";
import privacy from "../../src/i18n/en/privacy";
import settings from "../../src/i18n/en/settings";
import update from "../../src/i18n/en/update";
import whatsapp from "../../src/i18n/en/whatsapp";
import whatsappCalls from "../../src/i18n/en/whatsapp-calls";
import { signIn, unique } from "./session";

const hubCard = (page: Page, key: string) => page.locator(`[data-card="${key}"]`);
/** The "← Configurações" link to a subpage belongs in the content area rather than the menu. */
const backLink = (page: Page) => page.getByRole("main").getByRole("link", { name: common.nav.settings, exact: true });

/** Section heading within a subpage. Exclude the page h1 because both have the same title in WhatsApp. */
const blockHeading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true }).and(page.locator(":not(h1)"));

/** Open the subpage from its hub card and check its title and link back. */
async function openSection(page: Page, card: string, path: string, title: string): Promise<void> {
  await page.goto("/settings");
  await hubCard(page, card).click();
  await expect(page).toHaveURL(new RegExp(`${path}$`));
  await expect(page.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
  await expect(backLink(page)).toBeVisible();
}

test("shows the settings for a fresh installation and persists the inbound call limit", async ({ page }) => {
  await signIn(page);
  // Artificial intelligence: in `/settings/ai`, a fresh installation has no registered keys.
  await openSection(page, "engines", "/settings/ai", settings.sections.ai);
  await expect(page.getByRole("heading", { name: settings.enginesTitle, exact: true })).toBeVisible();
  await expect(page.getByText(settings.keyMissing, { exact: true }).first()).toBeVisible();
  // Version and updates: the old URL takes the owner to the installation area (part 8) and the section shows
  // the running version after loading.
  await page.goto("/settings/system");
  await expect(page).toHaveURL(/\/installation\/update$/);
  await expect(page.getByRole("heading", { name: update.title, exact: true })).toBeVisible();
  await expect(page.getByText(update.running, { exact: true })).toBeVisible();
  // WhatsApp is an optional service and is not installed by default.
  await openSection(page, "whatsapp", "/settings/whatsapp", settings.sections.whatsapp);
  await expect(blockHeading(page, whatsapp.title)).toBeVisible();
  await expect(page.getByText(whatsapp.serviceAbsent, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: whatsapp.installService, exact: true })).toBeVisible();
  // Calling over WhatsApp is also optional and not installed by default. It lives on the Phone line page.
  await page.goto("/line");
  await expect(page.getByRole("heading", { name: whatsappCalls.title, exact: true })).toBeVisible();
  await expect(page.getByText(whatsappCalls.serviceAbsent, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: whatsappCalls.installService, exact: true })).toBeVisible();

  await openSection(page, "rules", "/settings/calls", settings.sections.calls);
  await expect(page.getByRole("heading", { name: settings.inboundLimitTitle, exact: true })).toBeVisible();
  const limit = page.getByLabel(settings.inboundLimit);
  // Wait for the saved value to load before editing. A late response could overwrite user input.
  await expect(limit).not.toHaveValue("");
  const next = (await limit.inputValue()) === "7" ? "8" : "7";
  await limit.fill(next);
  await page.getByRole("button", { name: settings.saveInboundLimit, exact: true }).click();
  // Wait for "Salvo." beside the button so saving is complete before reloading.
  await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toBeVisible();

  await page.reload();
  await expect(page.getByLabel(settings.inboundLimit)).toHaveValue(next);
});

/** Accept the invitation to sign in as a new operator in that browser session. */
async function signInAsOperator(page: Page): Promise<void> {
  const id = unique();
  const email = `operador-${id}@example.test`;
  const password = `senha de teste ${id}`;
  await signIn(page);
  const created = await page.request.post("/api/v1/team/invites", { data: { email, name: `Operador ${id}`, role: "operator" } });
  expect(created.status(), "the owner could not invite an operator").toBe(200);
  const token = ((await created.json()) as { data: { link: string } }).data.link.split("/invite/")[1] ?? "";
  await page.context().clearCookies();
  const accepted = await page.request.post(`/api/v1/invites/${token}/accept`, { data: { name: `Operador ${id}`, password } });
  expect(accepted.status(), "the operator could not accept the invite").toBe(200);
}

const RECORDING_NOTICE = "/api/v1/settings/recording_notice.text";

test("shows WhatsApp calling in Phone line rather than WhatsApp settings", async ({ page }) => {
  await signIn(page);
  // B1: o bloco está na Linha, e numa tela só.
  await page.goto("/line");
  await expect(page.locator("#ligacao-pelo-whatsapp").getByRole("heading", { name: whatsappCalls.title, exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: whatsappCalls.installService, exact: true })).toBeVisible();

  // B2: em WhatsApp, o bloco saiu (o "mudou para…" foi só na 0.46.0).
  await openSection(page, "whatsapp", "/settings/whatsapp", settings.sections.whatsapp);
  await expect(blockHeading(page, whatsapp.title)).toBeVisible();
  await expect(page.getByRole("heading", { name: whatsappCalls.title, exact: true })).toHaveCount(0);
});

const fakeId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FAKE_TRUNKS = [1, 2, 3].map((n) => ({
  id: fakeId(n),
  name: `Linha simulada ${n}`,
  host: `192.0.2.${n}`,
  username: `ramal${n}`,
  authMode: "register",
  callerId: null,
  matchExtra: [],
  outboundHost: null,
  inboundAllowed: [],
  inboundResolvedAt: null,
  inboundFilter: true,
  status: "ok",
  lastCheckAt: null,
  lastError: null,
  secret: { configured: true },
  applied: true,
}));
const FAKE_NUMBERS = Array.from({ length: 8 }, (_, n) => ({
  id: fakeId(100 + n),
  e164: `+55313222110${n}`,
  trunkId: fakeId(1 + (n % 3)),
  agentId: null,
  agentName: null,
  mode: "ai",
  ivrMenuId: null,
}));
const FAKE_MENUS = [1, 2, 3].map((n) => ({
  id: fakeId(200 + n),
  name: `Menu simulado ${n}`,
  language: "pt-BR",
  timeoutMs: 5000,
  maxAttempts: 2,
  onNoChoice: "person",
  promptAudioMs: null,
  updatedAt: "2026-11-21T00:00:00.000Z",
  options: ["1", "2", "3"].map((digit) => ({ digit, label: `Opção ${digit}`, action: "hangup", agentId: null, transferTo: null })),
}));

/**
 * Hold the three reads for sections above WhatsApp calling (trunks, numbers, and menus) for over a second.
 * Return lists large enough to move those sections below the fold, simulating what the "mudou para…" link
 * would face on a populated installation. Only the browser sees these lists.
 */
async function holdAboveReads(page: Page): Promise<void> {
  const lists: Record<string, unknown[]> = { trunks: FAKE_TRUNKS, "phone-numbers": FAKE_NUMBERS, "ivr-menus": FAKE_MENUS };
  for (const [path, list] of Object.entries(lists)) {
    await page.route(`**/api/v1/${path}`, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      await route.fulfill({ json: { ok: true, data: list } });
    });
  }
}

/** Wait for the reads and check that the sections above moved the calling section below the fold. */
async function expectAboveReadsPushedAnchorDown(page: Page): Promise<Locator> {
  await expect(page.getByText(FAKE_MENUS[2]?.name ?? "", { exact: true }).first()).toBeAttached();
  await expect(page.getByRole("heading", { name: FAKE_TRUNKS[2]?.name ?? "", exact: true })).toBeAttached();
  const anchor = page.locator("#ligacao-pelo-whatsapp");
  const fold = page.viewportSize()?.height ?? 0;
  // Require the section to start below the fold or the scrolling check cannot prove anything.
  expect(await anchor.evaluate((element) => element.getBoundingClientRect().top + window.scrollY)).toBeGreaterThan(fold * 2);
  return anchor;
}

/** After the reads, the WhatsApp calling heading is on screen. */
async function expectAnchorShownAfterReads(page: Page): Promise<void> {
  const anchor = await expectAboveReadsPushedAnchorDown(page);
  await expect(anchor.getByRole("heading", { name: whatsappCalls.title, exact: true })).toBeInViewport();
}

test("keeps the linked WhatsApp calling section in view when preceding sections load late", async ({ page }) => {
  await signIn(page);
  await holdAboveReads(page);
  // Load the page from scratch with the section URL, as if opening a saved link.
  await page.goto("/line#ligacao-pelo-whatsapp");
  await expectAnchorShownAfterReads(page);
});

/**
 * Use a pending approval to display the "esperando esta resposta" banner above the whole page, outside
 * `main`. Set its deadline one minute after the fixed page clock. Only the browser sees it, and the banner
 * disappears once the clock passes the deadline.
 */
const BANNER_NOW = new Date("2030-05-10T12:00:00Z");
const BANNER_EXPIRES_AT = "2030-05-10T12:01:00.000Z";

async function showApprovalBanner(page: Page): Promise<void> {
  await page.route("**/api/v1/approvals?status=pending", async (route) => {
    await route.fulfill({
      json: {
        ok: true,
        data: [
          {
            id: fakeId(300),
            callId: fakeId(301),
            question: "Posso dar 10% de desconto no pacote?",
            context: {},
            status: "pending",
            defaultOnTimeout: "denied",
            expiresAt: BANNER_EXPIRES_AT,
            decidedAt: null,
            decidedByName: null,
            from: "+5531999990000",
            agentName: "Recepção",
          },
        ],
      },
    });
  });
}

// Regression from 25/11 in CI (#574): an approval left by another test expired after scrolling. The banner
// disappeared, the page jumped 100 px, and the section heading went offscreen.
test("keeps the linked WhatsApp calling section in view after the approval banner leaves", async ({ page }) => {
  await page.clock.install({ time: BANNER_NOW });
  await signIn(page);
  await holdAboveReads(page);
  await showApprovalBanner(page);
  await page.goto("/line#ligacao-pelo-whatsapp");
  const banner = page.getByText(approvals.bannerWaiting, { exact: true });
  await expectAnchorShownAfterReads(page);
  await expect(banner).toBeVisible();

  // Advance past the deadline. The banner disappears without moving what the person is reading.
  await page.clock.fastForward("02:00");
  await expect(banner).toHaveCount(0);
  await expect(page.locator("#ligacao-pelo-whatsapp").getByRole("heading", { name: whatsappCalls.title, exact: true })).toBeInViewport();
});

test("starts at the top without an anchor even when preceding sections load late", async ({ page }) => {
  await signIn(page);
  await holdAboveReads(page);
  await page.goto("/line");
  const anchor = await expectAboveReadsPushedAnchorDown(page);
  await expect(page.getByRole("heading", { name: line.title, exact: true })).toBeInViewport();
  await expect(anchor).not.toBeInViewport();
});

test("shows the recording notice above recording controls under Privacy and data and persists edits", async ({ page }) => {
  await signIn(page);
  const before = ((await (await page.request.get(RECORDING_NOTICE)).json()) as { data: { value: string | null } }).data.value;
  try {
    // B4: Call rules no longer contains the section ("mudou para…" was only present in 0.46.0). The saved
    // section URL leads to it.
    await openSection(page, "rules", "/settings/calls", settings.sections.calls);
    await expect(page.getByRole("heading", { name: settings.recordingTitle, exact: true })).toHaveCount(0);
    await page.goto("/settings/privacy#aviso-de-gravacao");
    await expect(page).toHaveURL(/\/settings\/privacy#aviso-de-gravacao$/);
    const block = page.locator("#aviso-de-gravacao");
    await expect(block.getByRole("heading", { name: settings.recordingTitle, exact: true })).toBeInViewport();

    // B3 is the first section in Privacy, above call recording. The Limits warning comes from the Settings
    // layout and appears for locked organizations such as the installer's, whose outbound calling starts
    // locked (convention 14).
    const headings = page.getByRole("main").getByRole("heading", { level: 2 }).filter({ hasNotText: new RegExp(`^${settings.limits.title}$`) });
    await expect(headings.nth(0)).toHaveText(settings.recordingTitle);
    await expect(headings.nth(1)).toHaveText(privacy.recordingTitle);

    // Save the text and verify it survives reload.
    const text = `Esta ligação é atendida por uma assistente virtual ${unique()}.`;
    const field = block.getByLabel(settings.recordingText);
    await expect(field).toHaveValue(before ?? "");
    await field.fill(text);
    await block.getByRole("button", { name: settings.saveRecording, exact: true }).click();
    await expect(block.getByRole("status").filter({ hasText: common.actions.saved })).toBeVisible();
    await page.reload();
    await expect(page.locator("#aviso-de-gravacao").getByLabel(settings.recordingText)).toHaveValue(text);
  } finally {
    await page.request.put(RECORDING_NOTICE, { data: { value: before } });
  }
});

test("lets operators read the recording notice and hides WhatsApp calling settings", async ({ page }) => {
  const text = `Aviso lido pelo operador ${unique()}.`;
  await signIn(page);
  const before = ((await (await page.request.get(RECORDING_NOTICE)).json()) as { data: { value: string | null } }).data.value;
  expect((await page.request.put(RECORDING_NOTICE, { data: { value: text } })).status()).toBe(200);
  try {
    await signInAsOperator(page);
    // For an operator, B4 links to the text, which is read-only.
    await page.goto("/settings/privacy#aviso-de-gravacao");
    await expect(page).toHaveURL(/\/settings\/privacy#aviso-de-gravacao$/);
    const field = page.locator("#aviso-de-gravacao").getByLabel(settings.recordingText);
    await expect(field).toHaveValue(text);
    await expect(field).toBeDisabled();
    await expect(page.getByRole("button", { name: settings.saveRecording, exact: true })).toHaveCount(0);

    // Calling over WhatsApp remains configuration-only. Operators see it neither on Phone line nor in
    // WhatsApp.
    await page.goto("/line");
    await expect(page.getByRole("heading", { level: 1, name: line.title, exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: whatsappCalls.title, exact: true })).toHaveCount(0);
    await page.goto("/settings/whatsapp");
    await expect(page.getByRole("heading", { level: 1, name: settings.sections.whatsapp, exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: whatsappCalls.title, exact: true })).toHaveCount(0);
  } finally {
    await page.context().clearCookies();
    await signIn(page);
    await page.request.put(RECORDING_NOTICE, { data: { value: before } });
  }
});

test("opens settings pages with their own heading and a back link to the settings hub", async ({ page }) => {
  await signIn(page);
  const sections = [
    { card: "rules", path: "/settings/calls", title: settings.sections.calls, heading: settings.approvalTitle },
    { card: "whatsapp", path: "/settings/whatsapp", title: settings.sections.whatsapp, heading: settings.whatsappTitle },
    { card: "webhooks", path: "/settings/integrations", title: settings.sections.integrations, heading: settings.webhooksTitle },
    { card: "privacy", path: "/settings/privacy", title: settings.sections.privacy, heading: privacy.retentionTitle },
    { card: "engines", path: "/settings/ai", title: settings.sections.ai, heading: settings.enginesTitle },
    { card: "outcome", path: "/settings/after-call", title: settings.hub.cards.outcome.title, heading: settings.outcomeTitle },
  ];
  const mainNav = page.getByRole("navigation", { name: common.shell.mainNav });
  for (const section of sections) {
    await openSection(page, section.card, section.path, section.title);
    await expect(blockHeading(page, section.heading)).toBeVisible();
    // The tab bar is gone and the content contains no nested navigation.
    await expect(page.getByRole("main").getByRole("navigation")).toHaveCount(0);
    await expect(mainNav.getByRole("link", { name: common.nav.settings })).toHaveAttribute("aria-current", "page");
    // The back link returns to the hub.
    await backLink(page).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(hubCard(page, section.card)).toBeVisible();
  }
});

test("opens My account from the account block and marks it as the only current page", async ({ page }) => {
  await signIn(page);
  await page.goto("/calls");
  const aside = page.locator("aside");
  await aside.getByRole("link", { name: common.shell.myAccount, exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/account$/);
  await expect(page.getByRole("heading", { level: 1, name: settings.sections.account, exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: settings.passwordTitle, exact: true })).toBeVisible();
  await expect(backLink(page)).toBeVisible();
  await expect(aside.getByRole("link", { name: common.shell.myAccount, exact: true })).toHaveAttribute("aria-current", "page");
  // On the account page, Settings is not marked active so only one item is selected.
  await expect(page.getByRole("navigation", { name: common.shell.mainNav }).getByRole("link", { name: common.nav.settings })).not.toHaveAttribute("aria-current", "page");
  await expect(aside.locator('[aria-current="page"]')).toHaveCount(1);
});

for (const [locale, dictionary] of [["pt-BR", commonPtBR], ["en", common], ["es", commonEs]] as const) {
  test(`opens My account from the mobile account block in ${locale}`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.context().addCookies([{ name: LOCALE_COOKIE, value: locale, url: baseURL ?? "http://127.0.0.1:3080" }]);
    await signIn(page);
    await page.goto("/calls");
    // The sidebar is hidden on mobile. Use the account section link at the bottom of the page.
    await expect(page.locator("aside")).toBeHidden();
    const link = page.getByRole("link", { name: dictionary.shell.myAccount, exact: true });
    await expect(link).toHaveCount(1);
    await link.click();
    await expect(page).toHaveURL(/\/settings\/account$/);
  });
}

// Check the failure called out in the design: a Settings page with no way to reach it. Discover directories
// containing `page.tsx` so a new subpage without a card fails this test.
const SETTINGS_DIR = fileURLToPath(new URL("../../src/app/(app)/settings", import.meta.url));
const SUBSCREENS = readdirSync(SETTINGS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(path.join(SETTINGS_DIR, entry.name, "page.tsx")))
  .map((entry) => `/settings/${entry.name}`);

/** Redirect-only subpage (settings hub, part 8): the old URL of the update page. */
const REDIRECT_ONLY = "/settings/system";

test("links every settings page from the hub or the account block", async ({ page }) => {
  expect(SUBSCREENS).toHaveLength(12);
  await signIn(page);
  await page.goto("/settings");
  await expect(hubCard(page, "engines")).toBeVisible();
  const cards = await page.locator("[data-card]").evaluateAll((links) => links.map((link) => new URL((link as HTMLAnchorElement).href).pathname));
  const account = await page.locator("aside").getByRole("link", { name: common.shell.myAccount, exact: true }).getAttribute("href");
  // "/settings/system" has no card because it only redirects, either to the installation area or the hub
  // (part 8). Exclude it by name. Its redirect is tested in `installation-area.spec.ts`.
  expect(cards).not.toContain(REDIRECT_ONLY);
  const reached = new Set([...cards, account, REDIRECT_ONLY]);
  expect(SUBSCREENS.filter((screen) => !reached.has(screen))).toEqual([]);
});

/** Replace `data` in a `GET` read from API, keeping the rest of the real response. */
async function rewrite<T>(page: Page, path: string, change: (data: T) => T): Promise<void> {
  await page.route(`**/api/v1${path}`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as { ok: boolean; data: T };
    await route.fulfill({ response, json: body.ok ? { ...body, data: change(body.data) } : body });
  });
}

type EngineRead = { requiresKey: boolean; keyConfigured: boolean };
const firstSteps = (page: Page) => page.getByRole("region", { name: settings.hub.firstSteps.title });

test("opens existing settings pages from their cards without a tab bar", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole("heading", { level: 1, name: settings.title })).toBeVisible();
  await expect(hubCard(page, "engines")).toBeVisible();
  // The hub has no tab bar or back link. Those belong on subpages.
  await expect(page.getByRole("main").getByRole("navigation")).toHaveCount(0);
  await expect(backLink(page)).toHaveCount(0);
  const cards = [
    { key: "engines", path: "/settings/ai", heading: settings.enginesTitle },
    { key: "brains", path: "/settings/brains" },
    { key: "voice", path: "/settings/voice" },
    { key: "speechFilter", path: "/settings/speech-filter" },
    { key: "analysts", path: "/settings/analysts" },
    { key: "outcome", path: "/settings/after-call", heading: settings.outcomeTitle },
    { key: "whatsapp", path: "/settings/whatsapp", heading: whatsapp.title },
    { key: "webhooks", path: "/settings/integrations", heading: settings.webhooksTitle },
    { key: "rules", path: "/settings/calls", heading: settings.inboundLimitTitle },
    { key: "privacy", path: "/settings/privacy", heading: privacy.retentionTitle },
  ];
  for (const card of cards) {
    await page.goto("/settings");
    await hubCard(page, card.key).click();
    await expect(page).toHaveURL(new RegExp(`${card.path}$`));
    if (card.heading) await expect(blockHeading(page, card.heading)).toBeVisible();
  }
});

test("shows the three setup tasks for a new organization and hides the card after all three are complete", async ({ page }) => {
  await signIn(page);
  // Mock the three reads for a new organization: no agent, phone line, or key.
  await rewrite<unknown[]>(page, "/agents", () => []);
  await rewrite<unknown[]>(page, "/trunks", () => []);
  await rewrite<EngineRead[]>(page, "/engines", (engines) => engines.map((engine) => ({ ...engine, keyConfigured: false })));
  await page.goto("/settings");
  const card = firstSteps(page);
  await expect(card).toBeVisible();
  for (const label of Object.values(calls.empty.steps)) await expect(card.getByRole("link").filter({ hasText: label })).toContainText(calls.empty.todo);
  await expect(hubCard(page, "engines")).toContainText(settings.hub.state.missing);

  // With an agent, line, and key, hide the card and mark Voice Engines ready using the same read.
  await page.unrouteAll({ behavior: "wait" });
  await rewrite<unknown[]>(page, "/agents", (agents) => (agents.length > 0 ? agents : [{ id: "e2e" }]));
  await rewrite<unknown[]>(page, "/trunks", (trunks) => (trunks.length > 0 ? trunks : [{ id: "e2e" }]));
  await rewrite<EngineRead[]>(page, "/engines", (engines) => {
    const keyed = engines.findIndex((engine) => engine.requiresKey);
    return engines.map((engine, index) => (index === keyed ? { ...engine, keyConfigured: true } : engine));
  });
  const read = ["/agents", "/trunks", "/engines"].map((path) => page.waitForResponse((response) => new URL(response.url()).pathname === `/api/v1${path}`));
  await page.reload();
  await Promise.all(read);
  await expect(hubCard(page, "engines")).toContainText(settings.hub.state.ready);
  await expect(firstSteps(page)).toHaveCount(0);
});

test("shows WhatsApp as pending for an unread QR code or disconnected number and off without the service", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings");
  // The CI installation does not include this optional service.
  await expect(hubCard(page, "whatsapp")).toContainText(settings.hub.state.off);
  for (const status of ["qr", "disconnected", "connected"] as const) {
    await page.unrouteAll({ behavior: "wait" });
    await rewrite<Record<string, unknown>>(page, "/whatsapp", (data) => ({ ...data, available: true, service: "running", status }));
    await page.reload();
    const card = hubCard(page, "whatsapp");
    if (status === "connected") {
      await expect(card).toContainText(settings.hub.state.ready);
    } else {
      await expect(card).toContainText(settings.hub.state.missing);
      await expect(card).not.toContainText(settings.hub.state.ready);
    }
  }
});

// Checklist item 8.10: test an engine key without real credentials. Make no provider requests. The simulated
// engine reports it needs no key, and an engine without a saved key is refused before any network call.
test("skips engine key checks for Simulated and for an engine without a saved key", async ({ page }) => {
  await signIn(page);
  const simulated = await page.request.post("/api/v1/engines/simulated/key-check");
  expect(simulated.status()).toBe(200);
  expect(((await simulated.json()) as { data: { result: string } }).data.result).toBe("not_needed");

  const engines = ((await (await page.request.get("/api/v1/engines")).json()) as { data: Array<{ id: string; requiresKey: boolean; keyConfigured: boolean }> }).data;
  const withoutKey = engines.find((engine) => engine.requiresKey && !engine.keyConfigured);
  test.skip(!withoutKey, "every engine on this installation already has a key");
  const missing = await page.request.post(`/api/v1/engines/${withoutKey?.id}/key-check`);
  expect(missing.status()).toBe(409);
  expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("engine_key_missing");

  // With no saved key there is nothing to test, so hide the button.
  await page.goto("/settings/ai");
  await expect(page.getByText(settings.keyMissing, { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: settings.keyTest, exact: true })).toHaveCount(0);
});

// Slice 2b: each webhook's response timeout is saved and restored on reload. Start and end with an empty
// list to avoid changing the Integrations card in other tests.
test("defaults the webhook response timeout to 10 seconds and saves the configured value", async ({ page }) => {
  await signIn(page);
  const putHooks = async (value: unknown) => expect((await page.request.put("/api/v1/settings/webhooks.allowed", { data: { value } })).status()).toBe(200);
  await putHooks(null);
  try {
    await page.goto("/settings/integrations");
    await expect(page.getByText(settings.hooksEmpty, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: settings.addHook, exact: true }).click();
    await page.getByLabel(settings.hookName, { exact: true }).fill("crm-e2e");
    await page.getByLabel(settings.hookUrl, { exact: true }).fill("https://hooks.example.test/e2e");
    const timeout = page.getByLabel(settings.hookTimeout, { exact: true });
    await expect(timeout).toHaveValue("10");
    await timeout.fill("17");
    await page.getByRole("button", { name: settings.saveHooks, exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toBeVisible();

    await page.reload();
    await expect(page.getByLabel(settings.hookTimeout, { exact: true })).toHaveValue("17");
    const saved = (await (await page.request.get("/api/v1/settings/webhooks.allowed")).json()) as { data: { value: Array<{ name: string; timeoutSeconds: number }> } };
    expect(saved.data.value).toEqual([expect.objectContaining({ name: "crm-e2e", timeoutSeconds: 17 })]);
  } finally {
    await putHooks(null);
  }
});

// Settings hub design part 5: move chargeable options from `/settings/ai` to `/settings/after-call` without
// changing where their values are read or written.
const OPTIONALS = ["calls.outcome_enabled", "calls.analysis_enabled", "calls.transcription_enabled", "calls.auto_transcription_enabled"] as const;
const putSetting = async (page: Page, key: string, value: unknown) => expect((await page.request.put(`/api/v1/settings/${key}`, { data: { value } })).status()).toBe(200);
const readSetting = async (page: Page, key: string): Promise<unknown> => ((await (await page.request.get(`/api/v1/settings/${key}`)).json()) as { data: { value: unknown } }).data.value;

test("keeps an enabled after-call option on its new page and shows only keys under AI", async ({ page }) => {
  await signIn(page);
  try {
    // Before the move, the IA screen wrote each option (`put(chave, true)`) through the same route.
    for (const key of OPTIONALS) await putSetting(page, key, true);

    await openSection(page, "outcome", "/settings/after-call", settings.hub.cards.outcome.title);
    await expect(blockHeading(page, settings.outcomeTitle)).toBeVisible();
    for (const label of [settings.outcomeSwitch, settings.analysisSwitch, settings.transcriptionSwitch, settings.autoTranscriptionSwitch])
      await expect(page.getByRole("switch", { name: label, exact: true }), label).toHaveAttribute("aria-checked", "true");

    // Disabling on the new page writes the same key (`null`, read back as default `false`). Reloading
    // agrees.
    await page.getByRole("switch", { name: settings.outcomeSwitch, exact: true }).click();
    await expect(page.getByRole("switch", { name: settings.outcomeSwitch, exact: true })).toHaveAttribute("aria-checked", "false");
    expect(await readSetting(page, "calls.outcome_enabled")).toBe(false);
    await page.reload();
    await expect(page.getByRole("switch", { name: settings.outcomeSwitch, exact: true })).toHaveAttribute("aria-checked", "false");
    await expect(page.getByRole("switch", { name: settings.analysisSwitch, exact: true })).toHaveAttribute("aria-checked", "true");

    // The IA screen shows engine keys without the paid options.
    await page.goto("/settings/ai");
    await expect(page.getByRole("heading", { name: settings.enginesTitle, exact: true })).toBeVisible();
    for (const title of [settings.outcomeTitle, settings.analysisTitle, settings.transcriptionTitle]) await expect(page.getByRole("heading", { name: title, exact: true }), title).toHaveCount(0);
    await expect(page.getByRole("switch")).toHaveCount(0);
  } finally {
    for (const key of OPTIONALS) await putSetting(page, key, null);
  }
});

test("opens AI Settings from the agent's missing-key link", async ({ page }) => {
  await signIn(page);
  const engines = ((await (await page.request.get("/api/v1/engines")).json()) as { data: Array<{ id: string; requiresKey: boolean; keyConfigured: boolean }> }).data;
  const withoutKey = engines.find((engine) => engine.requiresKey && !engine.keyConfigured);
  test.skip(!withoutKey, "every engine on this installation already has a key");
  const created = await page.request.post("/api/v1/agents", { data: { name: `Chave ${unique()}`, engine: withoutKey?.id } });
  expect(created.status()).toBe(200);
  const agentId = ((await created.json()) as { data: { id: string } }).data.id;

  await page.goto(`/agents/${agentId}`);
  await expect(page.getByText(agents.engineNoKey, { exact: true })).toBeVisible();
  await page.getByRole("link", { name: agents.engineKeyLink, exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/ai$/);
  await expect(page.getByRole("heading", { name: settings.enginesTitle, exact: true })).toBeVisible();
});

// Slice 4: each webhook can opt in to per-call reports. The option starts unchecked and persists after
// reload. Start and finish with an empty list, as in the timeout test.
test("starts with call-report webhooks disabled and persists enabling them", async ({ page }) => {
  await signIn(page);
  const putHooks = async (value: unknown) => expect((await page.request.put("/api/v1/settings/webhooks.allowed", { data: { value } })).status()).toBe(200);
  await putHooks(null);
  try {
    await page.goto("/settings/integrations");
    await page.getByRole("button", { name: settings.addHook, exact: true }).click();
    await page.getByLabel(settings.hookName, { exact: true }).fill("crm-relatorio");
    await page.getByLabel(settings.hookUrl, { exact: true }).fill("https://hooks.example.test/relatorio");
    const report = page.getByLabel(settings.hookReport, { exact: true });
    await expect(report).not.toBeChecked();
    await report.check();
    await page.getByRole("button", { name: settings.saveHooks, exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toBeVisible();

    await page.reload();
    await expect(page.getByLabel(settings.hookReport, { exact: true })).toBeChecked();
    const saved = (await (await page.request.get("/api/v1/settings/webhooks.allowed")).json()) as { data: { value: Array<{ name: string; events: string[] }> } };
    expect(saved.data.value).toEqual([expect.objectContaining({ name: "crm-relatorio", events: ["call.report"] })]);
  } finally {
    await putHooks(null);
  }
});

// Settings hub design part 6 (A4). Keep the technical classification destination fields (endpoint, key, and
// model) in the engine's "Avançado", which starts closed on the IA page.
test("shows the classification endpoint when advanced engine settings are opened", async ({ page }) => {
  await signIn(page);
  const engines = ((await (await page.request.get("/api/v1/engines")).json()) as { data: Array<{ label: string; classifyTarget: boolean }> }).data;
  const target = engines.find((engine) => engine.classifyTarget);
  test.skip(!target, "no engine on this installation declares a classification target");

  await page.goto("/settings/ai");
  const item = page.getByRole("listitem").filter({ has: page.getByText(target?.label ?? "", { exact: true }) });
  const endpoint = item.getByLabel(settings.classifyBaseUrl);
  await expect(item.getByText(settings.advanced, { exact: true })).toBeVisible();
  await expect(endpoint).toBeHidden();
  await expect(item.getByLabel(settings.classifyModel)).toBeHidden();

  await item.getByText(settings.advanced, { exact: true }).click();
  await expect(endpoint).toBeVisible();
  await expect(item.getByLabel(settings.classifyModel)).toBeVisible();
});
