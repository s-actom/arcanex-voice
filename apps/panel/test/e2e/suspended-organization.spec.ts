import { expect, test, type Page } from "@playwright/test";
import common from "../../src/i18n/en/common";
import installation from "../../src/i18n/en/installation";
import invite from "../../src/i18n/en/invite";
import { fill } from "../../src/i18n/locales";
import { signIn, unique } from "./session";

const org = installation.organizations;

// Slice 4b of R8 (design section 3.3). The installation admin suspends a customer through the installation
// area, with confirmation that names the organization. Users who belong only to that organization see the
// suspended screen and reason. Reactivating restores the panel.
// Pay attention to file order. Creating an organization permanently makes the installation admin list
// explicit. `installation-area.spec.ts` requires an implicit list. Browser tests run serially by file name.
// This file must sort after all tests that require the implicit list.

const pathOf = (link: string): string => new URL(link).pathname;

async function createOrganization(page: Page, name: string): Promise<void> {
  const form = page.locator("form").filter({ has: page.getByRole("button", { name: org.create, exact: true }) });
  await form.getByLabel(org.nameLabel, { exact: true }).fill(name);
  await form.getByRole("button", { name: org.create, exact: true }).click();
  const confirm = page.getByRole("button", { name: org.confirm, exact: true });
  const created = page.getByText(fill(org.createdTitle, { name }), { exact: true });
  await expect(confirm.or(created)).toBeVisible();
  if (await confirm.isVisible()) await confirm.click();
  await expect(created).toBeVisible();
}

const rowOf = (page: Page, name: string) => page.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });

test("names the organization before suspension and restores dashboard access when reactivated", async ({ page }) => {
  const id = unique();
  const client = `Cliente suspenso ${id}`;
  const email = `suspensa-${id}@example.test`;
  const password = `senha de teste ${id}`;
  const reason = `Contrato pausado a pedido do cliente ${id}`;

  // The installation admin creates the customer organization and invites its first owner.
  await signIn(page);
  await page.goto("/installation");
  await createOrganization(page, client);
  const form = page.locator("form").filter({ has: page.getByRole("button", { name: org.inviteSend, exact: true }) });
  await form.getByLabel(org.inviteName, { exact: true }).fill("Dona do cliente");
  await form.getByLabel(org.inviteEmail, { exact: true }).fill(email);
  await form.getByRole("button", { name: org.inviteSend, exact: true }).click();
  const link = await page.getByLabel(org.linkLabel).inputValue();
  await page.context().clearCookies();

  // The owner accepts and has only this organization.
  await page.goto(pathOf(link));
  await page.getByRole("textbox", { name: `${invite.password} ${invite.passwordHint}`, exact: true }).fill(password);
  await page.getByLabel(invite.repeat, { exact: true }).fill(password);
  await page.getByRole("button", { name: invite.submit, exact: true }).click();
  await expect(page).toHaveURL(/\/calls$/);
  await page.context().clearCookies();

  // The suspend button only opens confirmation, which names the customer and explains what will be canceled.
  await signIn(page);
  await page.goto("/installation");
  await rowOf(page, client).getByRole("button", { name: org.suspend, exact: true }).click();
  await expect(page.getByText(fill(org.suspendTitle, { name: client }), { exact: true })).toBeVisible();
  await expect(page.getByText(org.suspendNoReturn)).toBeVisible();
  const suspendButton = page.getByRole("button", { name: fill(org.suspendYes, { name: client }), exact: true });
  await expect(suspendButton).toBeDisabled();
  await page.getByRole("textbox", { name: `${org.reasonLabel} ${org.reasonHint}`, exact: true }).fill(reason);
  await suspendButton.click();
  await expect(page.getByText(fill(org.suspendedDone, { name: client, n: 0 }), { exact: true })).toBeVisible();
  await expect(rowOf(page, client).getByText(org.suspended, { exact: true })).toBeVisible();
  await expect(rowOf(page, client).getByText(fill(org.suspendedReason, { reason }), { exact: true })).toBeVisible();
  await page.context().clearCookies();

  // A user who belongs only to the suspended customer sees the name and reason without main navigation.
  const login = await page.request.post("/api/v1/auth/login", { data: { email, password } });
  expect(login.status()).toBe(200);
  await page.goto("/calls");
  await expect(page.getByRole("heading", { level: 1, name: common.suspended.title })).toBeVisible();
  await expect(page.getByText(fill(common.suspended.lead, { name: client }), { exact: true })).toBeVisible();
  await expect(page.getByText(reason, { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: common.shell.mainNav })).toHaveCount(0);
  await page.context().clearCookies();

  // Reactivation confirmation names the customer, then the owner can access the panel again.
  await signIn(page);
  await page.goto("/installation");
  await rowOf(page, client).getByRole("button", { name: org.reactivate, exact: true }).click();
  await expect(page.getByText(fill(org.reactivateTitle, { name: client }), { exact: true })).toBeVisible();
  await page.getByRole("button", { name: fill(org.reactivateYes, { name: client }), exact: true }).click();
  await expect(page.getByText(fill(org.reactivatedDone, { name: client, n: 0 }), { exact: true })).toBeVisible();
  await page.context().clearCookies();

  expect((await page.request.post("/api/v1/auth/login", { data: { email, password } })).status()).toBe(200);
  await page.goto("/calls");
  await expect(page.getByRole("navigation", { name: common.shell.mainNav }).first()).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: common.suspended.title })).toHaveCount(0);
});
