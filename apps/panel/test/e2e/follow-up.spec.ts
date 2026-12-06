import { expect, test } from "@playwright/test";
import agents from "../../src/i18n/en/agents";
import common from "../../src/i18n/en/common";
import followUps from "../../src/i18n/en/follow-ups";
import timeline from "../../src/i18n/en/timeline";
import { signIn, unique } from "./session";

// Title passed to create_task by the simulated call script (apps/voice/src/demo-script.ts).
const SCRIPTED_TITLE = "Confirm Marina Duarte’s new facial appointment";

test("shows a call follow-up in My follow-ups and displays its closing note on the call", async ({ page }) => {
  await signIn(page);
  const me = (await (await page.request.get("/api/v1/auth/me")).json()) as { data: { name: string } };
  const created = await page.request.post("/api/v1/agents", { data: { name: `Pendências ${unique()}`, engine: "simulated" } });
  expect(created.status()).toBe(200);
  const agentId = ((await created.json()) as { data: { id: string } }).data.id;

  // Choose the follow-up owner on the agent page. The model never chooses the person.
  await page.goto(`/agents/${agentId}`);
  // Follow-up owner is on the After call tab (design 2026-11-26, slice 1).
  await page.getByRole("tab", { name: agents.tabs.depois }).click();
  await page.getByLabel(agents.followUpOwner).selectOption({ label: me.data.name });
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status")).toHaveText(common.actions.saved);

  const simulated = await page.request.post("/api/v1/calls/simulate", { data: { agentId } });
  expect(simulated.status()).toBe(200);
  const callId = ((await simulated.json()) as { data: { callId: string } }).data.callId;

  await page.goto("/follow-ups");
  await page.getByRole("button", { name: followUps.views.mine, exact: true }).click();
  // Each test creates the follow-up it uses and finds it through the call link.
  const item = page.getByRole("listitem").filter({ has: page.locator(`a[href="/calls/${callId}"]`) });
  await expect(item.getByRole("heading", { name: SCRIPTED_TITLE })).toBeVisible({ timeout: 45_000 });

  const note = `Retornei, horário confirmado (${unique()}).`;
  await item.getByRole("button", { name: followUps.done, exact: true }).click();
  await item.getByLabel(followUps.noteDone).fill(note);
  await item.getByRole("button", { name: followUps.confirmDone, exact: true }).click();
  await expect(item).toHaveCount(0);

  await page.goto(`/calls/${callId}`);
  await expect(page.getByText(timeline.events.follow_up_created, { exact: true })).toBeVisible();
  await expect(page.getByText(timeline.events.follow_up_closed.done, { exact: true })).toBeVisible();
  await expect(page.getByText(note, { exact: true })).toBeVisible();
});
