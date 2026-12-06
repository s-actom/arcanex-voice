import { randomInt } from "node:crypto";
import { expect, test } from "@playwright/test";
import common from "../../src/i18n/en/common";
import timeline from "../../src/i18n/en/timeline";
import { signIn, unique } from "./session";

// Use a test-specific number so other tests' calls do not appear in the history.
const phone = (): string => `(31) 9${String(randomInt(0, 100_000_000)).padStart(8, "0")}`;

test("shows the previous simulated call for the same number in the caller history", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/v1/agents", { data: { name: `Memória ${unique()}`, engine: "simulated" } });
  expect(created.status()).toBe(200);
  const agentId = ((await created.json()) as { data: { id: string } }).data.id;
  const from = phone();

  const simulate = async (): Promise<string> => {
    const response = await page.request.post("/api/v1/calls/simulate", { data: { agentId, from } });
    expect(response.status()).toBe(200);
    return ((await response.json()) as { data: { callId: string } }).data.callId;
  };
  const first = await simulate();
  // The first call displays no call history for this number.
  await page.goto(`/calls/${first}`);
  const block = page.getByRole("region", { name: timeline.callerHistory.title });
  await expect(block).toBeVisible();
  await expect(block.getByRole("heading", { name: new RegExp(`^${timeline.callerHistory.calls.split(" (")[0]}`) })).toHaveCount(0);

  // The simulation script opens a follow-up for the caller. Wait for it on the first call.
  let pending = "";
  await expect
    .poll(async () => {
      const response = await page.request.get(`/api/v1/follow-ups?callId=${first}`);
      const items = ((await response.json()) as { data: { items: { title: string; status: string }[] } }).data.items;
      pending = items.find((item) => item.status === "open")?.title ?? "";
      return pending;
    }, { timeout: 30_000 })
    .not.toBe("");

  const second = await simulate();
  await page.goto(`/calls/${second}`);
  await expect(block.getByRole("heading", { name: timeline.callerHistory.calls.replace("{count}", "1") })).toBeVisible();
  await expect(block.locator(`a[href="/calls/${first}"]`).filter({ hasNotText: timeline.callerHistory.origin })).toBeVisible();
  // The first call is marked as simulated so readers know it was a test. Find `has` within the item. The
  // link leaves the page rather than the section.
  const firstLink = page.locator(`a[href="/calls/${first}"]`, { hasNotText: timeline.callerHistory.origin });
  const firstItem = block.getByRole("listitem").filter({ has: firstLink });
  await expect(firstItem.getByText(common.channel.simulated, { exact: true })).toBeVisible();
  // The first call's open follow-up appears on the second call and links to its source.
  const origin = page.locator(`a[href="/calls/${first}"]`, { hasText: timeline.callerHistory.origin });
  await expect(block.getByRole("listitem").filter({ hasText: pending }).filter({ has: origin })).toBeVisible();

  // A simulated call without a number has no caller history section.
  const anonymous = await page.request.post("/api/v1/calls/simulate", { data: { agentId } });
  const anonymousId = ((await anonymous.json()) as { data: { callId: string } }).data.callId;
  await page.goto(`/calls/${anonymousId}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByRole("region", { name: timeline.callerHistory.title })).toHaveCount(0);
});
