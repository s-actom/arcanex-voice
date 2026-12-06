import { expect, test } from "@playwright/test";
import calls from "../../src/i18n/en/calls";
import common from "../../src/i18n/en/common";
import login from "../../src/i18n/en/login";
import commonEs from "../../src/i18n/es/common";
import loginEs from "../../src/i18n/es/login";
import commonPtBR from "../../src/i18n/pt-BR/common";
import loginPtBR from "../../src/i18n/pt-BR/login";
import { owner } from "./session";

test("rejects the wrong password, signs in with the right one, and ends the session on sign-out", async ({ page }) => {
  const { email, password } = owner();
  await page.goto("/login");

  // Match the exact email label because the password error also mentions email.
  await page.getByLabel(login.email, { exact: true }).fill(email);
  await page.getByLabel(login.password).fill(`${password}-incorrect`);
  await page.getByRole("button", { name: login.submit, exact: true }).click();
  await expect(page.getByText(common.errors.invalid_credentials, { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);

  await page.getByLabel(login.password).fill(password);
  await page.getByRole("button", { name: login.submit, exact: true }).click();
  await expect(page).toHaveURL(/\/calls$/);
  await expect(page.getByRole("heading", { level: 1, name: calls.title })).toBeVisible();

  await page.getByRole("button", { name: common.actions.signOut, exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  // Check that the server redirects to sign-in after the session ends.
  await page.goto("/calls");
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { level: 1, name: login.title })).toBeVisible();
});

test.describe("a browser configured for Portuguese", () => {
  test.use({ locale: "pt-BR" });

  test("starts in English and retains the selected dashboard language across reloads", async ({ page }) => {
    await page.goto("/login");
    await expect(page).toHaveTitle("Arcanex Voice");
    await expect(page.getByText("Arcanex Voice", { exact: true })).toBeVisible();
    const root = page.locator("html");
    await expect(root).toHaveAttribute("lang", "en");
    await expect(page.getByRole("heading", { name: login.title, exact: true })).toBeVisible();

    await page.getByRole("combobox", { name: common.shell.language }).selectOption("es");
    await expect(root).toHaveAttribute("lang", "es");
    await page.reload();
    await expect(page.getByRole("heading", { name: loginEs.title, exact: true })).toBeVisible();

    await page.getByRole("combobox", { name: commonEs.shell.language }).selectOption("pt-BR");
    await expect(root).toHaveAttribute("lang", "pt-BR");
    await page.reload();
    await expect(page.getByRole("heading", { name: loginPtBR.title, exact: true })).toBeVisible();

    await page.getByRole("combobox", { name: commonPtBR.shell.language }).selectOption("en");
    await expect(root).toHaveAttribute("lang", "en");
  });
});
