import { expect, test, type Page } from "@playwright/test";
import settings from "../../src/i18n/en/settings";
import { signIn } from "./session";

/**
 * The CRM section (#330, slice 2b) starts over when the saved CRM changes. Otherwise the old CRM check and
 * channel selection remained, and "Salvar canal" saved an old `channelSessionId` on the new CRM. The test
 * mocks the connector and validation without contacting CRM.
 */
type Connector = { type: "deskcomm"; url: string; crmUrl: string; channelSessionId?: string; channelLabel?: string };

const CRM_A = "https://crm-a.example.test";
const CRM_B = "https://crm-b.example.test";
const CHANNELS: Record<string, { id: string; provider: string; name: string; phone: null }[]> = {
  [CRM_A]: [
    { id: "canal-a1", provider: "whatsapp", name: "Atendimento A", phone: null },
    { id: "canal-a2", provider: "whatsapp", name: "Vendas A", phone: null },
  ],
  [CRM_B]: [{ id: "canal-b1", provider: "whatsapp", name: "Atendimento B", phone: null }],
};

/** Keep the saved connector in the test. `GET` returns the latest `PUT` and each `PUT` is captured. */
async function fakeConnector(page: Page, initial: Connector): Promise<Connector[]> {
  let saved: Connector = initial;
  const puts: Connector[] = [];
  await page.route("**/api/v1/settings/whatsapp.connector", async (route) => {
    if (route.request().method() === "PUT") {
      const { token: _token, ...value } = (route.request().postDataJSON() as { value: Connector & { token?: string } }).value;
      saved = value;
      puts.push(value);
    }
    await route.fulfill({ json: { ok: true, data: { key: "whatsapp.connector", value: saved } } });
  });
  await page.route("**/api/v1/whatsapp/crm-check", (route) => route.fulfill({ json: { ok: true, data: { mcp: "ok", rest: "ok", channels: CHANNELS[saved.crmUrl] ?? [] } } }));
  return puts;
}

test("clears verification and channel selection when the CRM changes", async ({ page }) => {
  await signIn(page);
  const puts = await fakeConnector(page, { type: "deskcomm", url: CRM_A, crmUrl: CRM_A, channelSessionId: "canal-a2", channelLabel: "Vendas A" });
  await page.goto("/settings/whatsapp#avancado");
  // `Field` wraps the control in its label, so the accessible name includes the hint and options. Avoid
  // `exact`.
  const channel = page.getByLabel(settings.crmChannel);

  // With CRM A, check it and show its list with the saved channel selected.
  await page.getByRole("button", { name: settings.crmCheck, exact: true }).click();
  await expect(channel).toHaveValue("canal-a2");

  // Save using CRM B. The panel omits A's channel and resets the section.
  await page.getByLabel(settings.crmUrl).fill(CRM_B);
  await page.getByLabel(settings.token).and(page.locator('input[type="password"]')).fill("token-do-crm-b");
  await page.getByRole("button", { name: settings.saveConnector, exact: true }).click();
  await expect.poll(() => puts.at(-1)?.crmUrl).toBe(CRM_B);
  expect(puts.at(-1)?.channelSessionId).toBeUndefined();
  await expect(page.getByText(settings.crmChannelRule, { exact: true })).toBeVisible();
  await expect(channel).toHaveCount(0);

  // With CRM B, show only its list. Nothing is selected and saving writes no channel.
  await page.getByRole("button", { name: settings.crmCheck, exact: true }).click();
  await expect(channel).toHaveValue("");
  await expect(channel.locator("option")).toHaveText([settings.crmChannelAny, "Atendimento B"]);
  const before = puts.length;
  await page.getByRole("button", { name: settings.crmChannelSave, exact: true }).click();
  await expect.poll(() => puts.length).toBe(before + 1);
  expect(puts.at(-1)).toEqual({ type: "deskcomm", url: CRM_B, crmUrl: CRM_B });
});
