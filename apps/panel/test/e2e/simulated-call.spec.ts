import { expect, test } from "@playwright/test";
import calls from "../../src/i18n/en/calls";
import timeline from "../../src/i18n/en/timeline";
import { signIn } from "./session";

test("opens the live call timeline after starting a simulated call", async ({ page }) => {
  await signIn(page);
  await page.goto("/calls");
  await expect(page.getByRole("heading", { level: 1, name: calls.title })).toBeVisible();

  // The simulated engine answers without a key or trunk. The button appears with or without calls in the
  // list.
  await page.getByRole("button", { name: calls.simulate, exact: true }).click();
  await expect(page).toHaveURL(/\/calls\/[0-9a-f-]{36}$/);

  // The live timeline shows the incoming call, the answer, and the agent requesting approval
  // mid-conversation. It follows the call after the page opens.
  await expect(page.getByText(timeline.events.call_started_simulated, { exact: true })).toBeVisible();
  await expect(page.getByText(timeline.events.call_answered, { exact: true })).toBeVisible();
  await expect(page.getByText(timeline.events.approval_requested, { exact: true })).toBeVisible({ timeout: 45_000 });
});
