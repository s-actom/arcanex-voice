import { randomInt } from "node:crypto";
import { expect, test } from "@playwright/test";
import common from "../../src/i18n/en/common";
import { fill } from "../../src/i18n/locales";
import outbound from "../../src/i18n/en/outbound";
import { formatPhone } from "../../src/ui/format";
import { signIn } from "./session";

// Rule: docs/doctrine/destrutivo-pede-confirmacao.md. Removing someone from the do-not-call list reverses a
// protection they requested. Clicking the trash button only asks for confirmation and names the number.
test("names the number before removing it from the do-not-call list and keeps it when canceled", async ({ page }) => {
  // Use an invented BH landline with a randomized suffix for each run.
  const e164 = `+55313555${String(randomInt(10_000)).padStart(4, "0")}`;
  const number = formatPhone(e164);
  await signIn(page);
  await page.goto("/outbound");
  await expect(page.getByRole("heading", { name: outbound.dncTitle, exact: true })).toBeVisible();

  await page.getByLabel(outbound.dncNumbers).fill(number);
  await page.getByRole("button", { name: outbound.dncAdd, exact: true }).click();
  const remove = page.getByRole("button", { name: fill(outbound.dncRemove, { number }), exact: true });
  await expect(remove).toBeVisible();

  const confirmation = page.getByText(fill(outbound.dncRemoveConfirm, { number }), { exact: true });
  await remove.click();
  await expect(confirmation).toBeVisible();
  await expect(page.getByRole("button", { name: fill(outbound.dncRemoveYes, { number }), exact: true })).toBeVisible();
  // Clicking the trash button and canceling leave the number on the saved list.
  await page.getByRole("button", { name: common.actions.cancel, exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await page.reload();
  await expect(remove).toBeVisible();

  await remove.click();
  await page.getByRole("button", { name: fill(outbound.dncRemoveYes, { number }), exact: true }).click();
  await expect(remove).toHaveCount(0);
  await page.reload();
  // Wait for the list to load, either empty or with a count, before checking that the number is absent.
  const listed = new RegExp(`^${outbound.dncCount.replace("{n}", "\\d+")}$`);
  await expect(page.getByText(outbound.dncEmpty, { exact: true }).or(page.getByText(listed))).toBeVisible();
  await expect(page.getByText(number, { exact: true })).toHaveCount(0);
});
