import { expect, test, type Page } from "@playwright/test";
import { CALLER_MESSAGE_ORG_PER_DAY, CALLER_MESSAGE_ORG_PER_HOUR, DROP_FOLLOW_UP_DEFAULT_MESSAGE } from "@deskvoice/core/drop-follow-up";
import { fill } from "../../src/i18n/locales";
import agents from "../../src/i18n/en/agents";
import common from "../../src/i18n/en/common";
import settings from "../../src/i18n/en/settings";
import { signIn, unique } from "./session";

// "Quando a ligação cai", sending WhatsApp to the caller (design 2026-11-16-follow-up-da-ligacao-que-caiu,
// sections 3.5 and 3.8, slice 2). Without its prerequisite, disable the option and explain why. With it, the
// operator can select it and write the text.

const putSetting = async (page: Page, key: string, value: unknown) => expect((await page.request.put(`/api/v1/settings/${key}`, { data: { value } })).status()).toBe(200);

const save = async (page: Page) => {
  const patch = page.waitForRequest((request) => request.method() === "PATCH" && /\/api\/v1\/agents\/[^/]+$/.test(request.url()));
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toHaveText(common.actions.saved);
  return (await patch).postDataJSON() as { dropFollowUp?: string; dropFollowUpMessage?: string | null };
};

test("explains when a WhatsApp follow-up is unavailable and saves the message once connected", async ({ page }) => {
  await signIn(page);
  await putSetting(page, "whatsapp.connector", null);
  await putSetting(page, "whatsapp.trust_caller_id", null);
  try {
    const created = await page.request.post("/api/v1/agents", { data: { name: `Queda ${unique()}`, engine: "simulated" } });
    const agentId = ((await created.json()) as { data: { id: string } }).data.id;

    await page.goto(`/agents/${agentId}?aba=depois`);
    const field = page.getByRole("combobox", { name: agents.dropFollowUp });
    await expect(field).toHaveValue("off");
    await expect(page.getByText(agents.dropFollowUpDefinition)).toBeVisible();
    const option = field.locator('option[value="whatsapp"]');
    await expect(option).toBeDisabled();
    await expect(option).toHaveText(`${agents.dropFollowUpWhatsApp} (${agents.dropFollowUpWhatsAppUnavailable})`);
    await expect(page.getByText(agents.dropFollowUpNotConnected)).toBeVisible();
    await expect(page.getByRole("link", { name: agents.dropFollowUpFixLink })).toHaveAttribute("href", "/settings/whatsapp");
    // The rest of the form still saves without sending the unchanged mode.
    expect((await save(page)).dropFollowUp).toBeUndefined();

    // With a connector but no trust in the number, show a different reason.
    await putSetting(page, "whatsapp.connector", { type: "webhook", url: "https://hooks.example.test/wa", token: "e2e-token" });
    await page.reload();
    await expect(page.getByText(agents.dropFollowUpNotTrusted)).toBeVisible();
    await expect(page.getByRole("combobox", { name: agents.dropFollowUp }).locator('option[value="whatsapp"]')).toBeDisabled();
    // The link includes an anchor for "Confiar no número" in Advanced and opens the section on arrival.
    await expect(page.getByRole("link", { name: agents.dropFollowUpFixLink })).toHaveAttribute("href", "/settings/whatsapp#avancado");
    await page.getByRole("link", { name: agents.dropFollowUpFixLink }).click();
    await expect(page).toHaveURL(/\/settings\/whatsapp#avancado$/);
    await expect(page.getByRole("switch", { name: settings.trustCallerSwitch })).toBeVisible();
    // The person can still close the section.
    await page.locator("#avancado > summary").click();
    await expect(page.getByRole("switch", { name: settings.trustCallerSwitch })).toBeHidden();
    // Without the anchor, open Settings with Advanced closed and keep the external connector and key out of
    // view.
    await page.goto("/settings/whatsapp");
    await expect(page.getByRole("heading", { name: settings.whatsappTitle, exact: true })).toBeVisible();
    await expect(page.getByLabel(settings.url, { exact: true })).toBeHidden();
    await expect(page.getByRole("switch", { name: settings.trustCallerSwitch })).toBeHidden();
    await page.goto(`/agents/${agentId}?aba=depois`);

    // With both prerequisites met, enable the option and show the text field with its warning and default
    // text as an example.
    await putSetting(page, "whatsapp.trust_caller_id", true);
    await page.reload();
    await expect(page.getByText(agents.dropFollowUpNotTrusted)).toHaveCount(0);
    await page.getByRole("combobox", { name: agents.dropFollowUp }).selectOption({ label: agents.dropFollowUpWhatsApp });
    const text = page.getByRole("textbox", { name: agents.dropFollowUpMessage });
    // The default text names the sender using the organization name from the session.
    const { organizationName } = ((await (await page.request.get("/api/v1/auth/me")).json()) as { data: { organizationName: string } }).data;
    expect(organizationName).not.toBe("");
    await expect(text).toHaveAttribute("placeholder", DROP_FOLLOW_UP_DEFAULT_MESSAGE.en(organizationName));
    await expect(page.getByText(agents.dropFollowUpMessageWarning)).toBeVisible();
    // Show the blocking risk and organization cap beside the option.
    await expect(page.getByText(agents.dropFollowUpBlockRisk)).toBeVisible();
    await expect(page.getByText(fill(agents.dropFollowUpMessageLimits, { perHour: CALLER_MESSAGE_ORG_PER_HOUR, perDay: CALLER_MESSAGE_ORG_PER_DAY }))).toBeVisible();
    await text.fill("Your call was disconnected. Please call again if you need help.");
    expect(await save(page)).toMatchObject({ dropFollowUp: "whatsapp", dropFollowUpMessage: "Your call was disconnected. Please call again if you need help." });

    // If the setting is disabled later, keep the selection visible with its warning and link.
    await putSetting(page, "whatsapp.trust_caller_id", false);
    await page.reload();
    await expect(page.getByRole("combobox", { name: agents.dropFollowUp })).toHaveValue("whatsapp");
    await expect(page.getByRole("alert").filter({ hasText: agents.dropFollowUpNotTrusted })).toBeVisible();
    await expect(page.getByRole("alert").getByRole("link", { name: agents.dropFollowUpFixLink })).toHaveAttribute("href", "/settings/whatsapp#avancado");
  } finally {
    await putSetting(page, "whatsapp.trust_caller_id", null);
    await putSetting(page, "whatsapp.connector", null);
  }
});
