import { expect, test, type Page } from "@playwright/test";
import agents from "../../src/i18n/en/agents";
import common from "../../src/i18n/en/common";
import { signIn, unique, unlockOutbound } from "./session";

// "Quando a ligação cai", the "Ligar de volta" option (design 2026-11-16-follow-up-da-ligacao-que-caiu,
// sections 3.6 and 3.8, slice 4). Outbound calls off disables the option and explains why with a link. With
// calls enabled, the operator can select and save it.

type Policy = { enabled: boolean; purpose: string | null; legalBasis: string | null };
const readPolicy = async (page: Page): Promise<Policy> => ((await (await page.request.get("/api/v1/outbound-policy")).json()) as { data: Policy }).data;
const putPolicy = async (page: Page, body: Partial<Policy>) => expect((await page.request.put("/api/v1/outbound-policy", { data: body })).status()).toBe(200);

const save = async (page: Page) => {
  const patch = page.waitForRequest((request) => request.method() === "PATCH" && /\/api\/v1\/agents\/[^/]+$/.test(request.url()));
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: common.actions.saved })).toHaveText(common.actions.saved);
  return (await patch).postDataJSON() as { dropFollowUp?: string };
};

test("explains why callback is unavailable and saves it when outbound calls are enabled", async ({ page }) => {
  await signIn(page);
  const before = await readPolicy(page);
  await putPolicy(page, { enabled: false });
  let relock = async (): Promise<void> => {};
  try {
    const created = await page.request.post("/api/v1/agents", { data: { name: `Religação ${unique()}`, engine: "simulated" } });
    const agentId = ((await created.json()) as { data: { id: string } }).data.id;

    await page.goto(`/agents/${agentId}`);
    // "Quando a ligação cai" is on After call (design 2026-11-26, slice 1).
    await page.getByRole("tab", { name: agents.tabs.depois }).click();
    const field = page.getByRole("combobox", { name: agents.dropFollowUp });
    await expect(field).toHaveValue("off");
    const option = field.locator('option[value="call_back"]');
    await expect(option).toBeDisabled();
    await expect(option).toHaveText(`${agents.dropFollowUpCallBack} (${agents.dropFollowUpWhatsAppUnavailable})`);
    await expect(page.getByText(agents.dropFollowUpOutboundDisabled)).toBeVisible();
    await expect(page.getByRole("link", { name: agents.dropFollowUpOutboundLink })).toHaveAttribute("href", "/outbound");
    // The rest of the form still saves without sending the unchanged mode.
    expect((await save(page)).dropFollowUp).toBeUndefined();

    // With outbound calls enabled, the option shows the attempts, timing, and do-not-call list. The
    // installer organization starts with outbound calling locked. The installer lifts it before enabling
    // calls.
    relock = await unlockOutbound(page);
    await putPolicy(page, { enabled: true, purpose: before.purpose ?? "Retornar ligações que caíram (e2e)", legalBasis: before.legalBasis ?? "Legítimo interesse (e2e)" });
    await page.reload();
    await expect(page.getByText(agents.dropFollowUpOutboundDisabled)).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: agents.dropFollowUp }).locator('option[value="call_back"]')).toBeEnabled();
    await page.getByRole("combobox", { name: agents.dropFollowUp }).selectOption({ label: agents.dropFollowUpCallBack });
    await expect(page.getByText(agents.dropFollowUpCallBackHow)).toBeVisible();
    await expect(page.getByText(agents.dropFollowUpCallBackDoNotCall)).toBeVisible();
    expect(await save(page)).toMatchObject({ dropFollowUp: "call_back" });
    await page.reload();
    await expect(page.getByRole("combobox", { name: agents.dropFollowUp })).toHaveValue("call_back");
    const stored = ((await (await page.request.get(`/api/v1/agents/${agentId}`)).json()) as { data: { dropFollowUp: string } }).data;
    expect(stored.dropFollowUp).toBe("call_back");

    // If outbound calls are later disabled, keep the selected option visible with the warning and link.
    await putPolicy(page, { enabled: false });
    await page.reload();
    await expect(page.getByRole("combobox", { name: agents.dropFollowUp })).toHaveValue("call_back");
    await expect(page.getByRole("alert").filter({ hasText: agents.dropFollowUpOutboundDisabled })).toBeVisible();
  } finally {
    await putPolicy(page, { enabled: before.enabled, purpose: before.purpose, legalBasis: before.legalBasis });
    await relock();
  }
});
