import { expect, test, type Page } from "@playwright/test";
import agents from "../../src/i18n/en/agents";
import common from "../../src/i18n/en/common";
import { fill } from "../../src/i18n/locales";
import { signIn, unique } from "./session";

// "Pode passar a ligação para" on the agent page (slice 4b of the 13/11 design, section 4.2).

const createAgent = async (page: Page, data: Record<string, unknown>): Promise<string> => {
  const created = await page.request.post("/api/v1/agents", { data: { engine: "simulated", ...data } });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { data: { id: string } }).data.id;
};

const save = async (page: Page) => {
  const patch = page.waitForRequest((request) => request.method() === "PATCH" && /\/api\/v1\/agents\/[^/]+$/.test(request.url()));
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toHaveText(common.actions.saved);
  return (await patch).postDataJSON() as { agentHandoffTargets?: string[] };
};

const targetsOf = async (page: Page, id: string): Promise<string[]> =>
  ((await (await page.request.get(`/api/v1/agents/${id}`)).json()) as { data: { agentHandoffTargets: string[] } }).data.agentHandoffTargets;

test("saves an agent handoff target and keeps the originating agent editable after deleting the target", async ({ page }) => {
  await signIn(page);
  const suffix = unique();
  const recepcao = `Recepção ${suffix}`;
  const vendas = `Vendas ${suffix}`;
  const recepcaoId = await createAgent(page, { name: recepcao });
  const vendasId = await createAgent(page, { name: vendas, roleLabel: `Comercial ${suffix}` });

  await page.goto(`/agents/${recepcaoId}`);
  // "Pode passar a ligação para" is on the Tools tab (design 2026-11-26, slice 1).
  await page.getByRole("tab", { name: agents.tabs.ferramentas }).click();
  const list = page.getByRole("list", { name: agents.handoff });
  const target = list.getByRole("checkbox", { name: new RegExp(vendas) });
  // The list starts empty, with name and role labels, and excludes the current agent.
  await expect(target).not.toBeChecked();
  await expect(list.getByText(`Comercial ${suffix}`)).toBeVisible();
  await expect(list.getByRole("checkbox", { name: new RegExp(recepcao) })).toHaveCount(0);
  for (const line of [agents.handoffWhen, agents.handoffLimits, agents.handoffMax]) await expect(page.getByText(line)).toBeVisible();

  // Saving without selecting anything changes nothing.
  expect((await save(page)).agentHandoffTargets).toEqual([]);
  await target.check();
  expect((await save(page)).agentHandoffTargets).toEqual([vendasId]);
  await page.reload();
  await expect(page.getByRole("list", { name: agents.handoff }).getByRole("checkbox", { name: new RegExp(vendas) })).toBeChecked();
  expect(await targetsOf(page, recepcaoId)).toEqual([vendasId]);

  // Delete Vendas from its own page.
  await page.goto(`/agents/${vendasId}`);
  await page.getByRole("button", { name: agents.delete }).click();
  // Confirmation explains the resulting change: Vendas is removed from Recepção's list.
  await expect(page.getByText(fill(agents.deleteHandoffTargets, { name: vendas, agents: recepcao }))).toBeVisible();
  await page.getByRole("button", { name: fill(agents.deleteYes, { name: vendas }) }).click();
  await expect(page).toHaveURL(/\/agents$/);

  // Recepção has no handoff target afterward and its name can still be edited.
  await page.goto(`/agents/${recepcaoId}?aba=ferramentas`);
  await expect(page.getByRole("list", { name: agents.handoff }).getByRole("checkbox", { name: new RegExp(vendas) })).toHaveCount(0);
  // Edit the name on the Agent tab. Switching tabs keeps the edits, and one save applies both tabs' changes.
  await page.getByRole("tab", { name: agents.tabs.agente }).click();
  await page.getByRole("textbox", { name: agents.name, exact: true }).fill(`${recepcao} editada`);
  expect((await save(page)).agentHandoffTargets).toEqual([]);
  expect(await targetsOf(page, recepcaoId)).toEqual([]);
});
