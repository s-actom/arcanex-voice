import { expect, test, type Page } from "@playwright/test";
import agentTests from "../../src/i18n/en/agent-tests";
import agents from "../../src/i18n/en/agents";
import common from "../../src/i18n/en/common";
import { fill } from "../../src/i18n/locales";
import { signIn, unique } from "./session";

// Agent page tabs (design docs/specs/2026-11-26-construtor-de-agentes-abas.md, slice 1): one form, tab in
// the URL, required fields on closed tabs, and the old tests URL.

const createAgent = async (page: Page, name: string): Promise<string> => {
  const created = await page.request.post("/api/v1/agents", { data: { name, engine: "simulated" } });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { data: { id: string } }).data.id;
};

const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });

test("navigates tabs by keyboard, saves changes from three tabs, and restores the selected tab on reload", async ({ page }) => {
  await signIn(page);
  const name = `Abas ${unique()}`;
  const agentId = await createAgent(page, name);
  await page.goto(`/agents/${agentId}`);

  // Without `aba`, open Agent. Slice 1 has no Calls tab.
  const list = page.getByRole("tablist", { name: fill(agents.tabsLabel, { name }) });
  await expect(list.getByRole("tab")).toHaveText([agents.tabs.agente, agents.tabs.ferramentas, agents.tabs.depois, agents.tabs.testes, agents.tabs.avancado]);
  await expect(tab(page, agents.tabs.agente)).toHaveAttribute("aria-selected", "true");

  // Using only the keyboard, arrows switch tabs and move focus. End and Home go to the ends, and arrows
  // wrap.
  await tab(page, agents.tabs.agente).focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, agents.tabs.ferramentas)).toBeFocused();
  await expect(tab(page, agents.tabs.ferramentas)).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/\?aba=ferramentas$/);
  await page.keyboard.press("End");
  await expect(tab(page, agents.tabs.avancado)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(tab(page, agents.tabs.agente)).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(tab(page, agents.tabs.avancado)).toHaveAttribute("aria-selected", "true");
  // Only the active tab is in the Tab order. The next Tab goes from the list to its panel.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("tabpanel", { name: agents.tabs.avancado })).toBeFocused();

  // Make one change on each of three tabs and save all three together.
  await tab(page, agents.tabs.agente).click();
  await page.getByRole("textbox", { name: agents.greeting }).fill("Olá, aqui é a recepção.");
  await tab(page, agents.tabs.ferramentas).click();
  await expect(page.getByRole("textbox", { name: agents.greeting })).toBeHidden();
  await page.getByRole("switch", { name: agents.transferReturns }).click();
  await tab(page, agents.tabs.avancado).click();
  await page.getByRole("spinbutton", { name: agents.maxMinutes }).fill("12");
  // Switch tabs without losing changes.
  await tab(page, agents.tabs.agente).click();
  await expect(page.getByRole("textbox", { name: agents.greeting })).toHaveValue("Olá, aqui é a recepção.");
  const patch = page.waitForRequest((request) => request.method() === "PATCH" && request.url().endsWith(`/api/v1/agents/${agentId}`));
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status")).toHaveText(common.actions.saved);
  const body = (await patch).postDataJSON() as { greeting: string; transferReturnsToAgent: boolean; maxCallSeconds: number };
  expect([body.greeting, body.transferReturnsToAgent, body.maxCallSeconds]).toEqual(["Olá, aqui é a recepção.", false, 720]);

  // The URL remembers the tab. Reloading with ?aba=depois opens After call.
  await page.goto(`/agents/${agentId}?aba=depois`);
  await expect(tab(page, agents.tabs.depois)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel(agents.followUpOwner)).toBeVisible();
  // Valor desconhecido abre Agente.
  await page.goto(`/agents/${agentId}?aba=nao-existe`);
  await expect(tab(page, agents.tabs.agente)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("textbox", { name: agents.name, exact: true })).toBeVisible();
});

test("opens Advanced and focuses an empty cost ceiling instead of submitting", async ({ page }) => {
  await signIn(page);
  const agentId = await createAgent(page, `Teto ${unique()}`);
  await page.goto(`/agents/${agentId}?aba=avancado`);
  // Advanced links to organization settings that affect the agent.
  await expect(page.getByRole("link", { name: agents.organizationPrivacy })).toHaveAttribute("href", "/settings/privacy");
  await expect(page.getByRole("link", { name: agents.organizationRecording })).toHaveAttribute("href", "/settings/privacy");
  await expect(page.getByRole("link", { name: agents.organizationWebhooks })).toHaveAttribute("href", "/settings/integrations");
  const ceiling = page.getByRole("textbox", { name: agents.costCeiling });
  await ceiling.fill("");
  await tab(page, agents.tabs.agente).click();
  await expect(ceiling).toBeHidden();

  let patches = 0;
  page.on("request", (request) => {
    if (request.method() === "PATCH" && request.url().endsWith(`/api/v1/agents/${agentId}`)) patches += 1;
  });
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(tab(page, agents.tabs.avancado)).toHaveAttribute("aria-selected", "true");
  await expect(ceiling).toBeVisible();
  await expect(ceiling).toBeFocused();
  expect(await ceiling.evaluate((field: HTMLInputElement) => field.validationMessage)).not.toBe("");
  expect(patches).toBe(0);
});

test("opens Tests from the legacy URL and prompts before leaving unsaved agent changes", async ({ page }) => {
  await signIn(page);
  const name = `Testes ${unique()}`;
  const agentId = await createAgent(page, name);
  await page.goto(`/agents/${agentId}/tests`);
  await expect(page).toHaveURL(new RegExp(`/agents/${agentId}\\?aba=testes$`));
  await expect(tab(page, agents.tabs.testes)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: agentTests.tabTitle })).toBeVisible();
  // Two "Salvar" buttons on the page would be ambiguous. Hide the agent's save and delete controls on Tests.
  await expect(page.getByRole("button", { name: common.actions.save, exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: agents.delete })).toHaveCount(0);
  await expect(page.getByText(agents.unsavedChanges)).toHaveCount(0);

  // An unsaved change on Advanced is shown on Tests with a link back to Advanced.
  await tab(page, agents.tabs.avancado).click();
  await page.getByRole("spinbutton", { name: agents.maxMinutes }).fill("7");
  await tab(page, agents.tabs.testes).click();
  await expect(page.getByText(agents.unsavedChanges)).toBeVisible();
  await page.getByRole("button", { name: fill(agents.unsavedGoTo, { tab: agents.tabs.avancado }) }).click();
  await expect(tab(page, agents.tabs.avancado)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("spinbutton", { name: agents.maxMinutes })).toHaveValue("7");
});
