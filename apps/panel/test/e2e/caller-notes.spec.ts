import { randomInt } from "node:crypto";
import { expect, test } from "@playwright/test";
import agents from "../../src/i18n/en/agents";
import common from "../../src/i18n/en/common";
import timeline from "../../src/i18n/en/timeline";
import { signIn, unique } from "./session";

// The note saved by the simulation script when the agent has apps/voice/src/demo-script.ts.
const SCRIPTED_NOTE = "Prefers Friday morning appointments.";
const phone = (): string => `(31) 9${String(randomInt(0, 100_000_000)).padStart(8, "0")}`;

test("shows a simulated caller note with a link to the call where it was captured", async ({ page }) => {
  await signIn(page);
  const created = await page.request.post("/api/v1/agents", { data: { name: `Notas ${unique()}`, engine: "simulated" } });
  expect(created.status()).toBe(200);
  const agentId = ((await created.json()) as { data: { id: string } }).data.id;

  // 1. The tool starts disabled. Enable it on the agent page.
  await page.goto(`/agents/${agentId}`);
  // Tools are on the Tools tab (design 2026-11-26, slice 1).
  await page.getByRole("tab", { name: agents.tabs.ferramentas }).click();
  const tool = page.getByRole("checkbox", { name: /remember_caller_note/ });
  await expect(tool).not.toBeChecked();
  await tool.check();
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status")).toHaveText(common.actions.saved);

  // 2. Simulate a call from a customer number and have the agent write a note.
  const from = phone();
  const simulate = async (): Promise<string> => {
    const response = await page.request.post("/api/v1/calls/simulate", { data: { agentId, from } });
    expect(response.status()).toBe(200);
    return ((await response.json()) as { data: { callId: string } }).data.callId;
  };
  const first = await simulate();
  await expect
    .poll(async () => {
      const response = await page.request.get(`/api/v1/calls/${first}/caller-history`);
      return ((await response.json()) as { data: { noteCount: number } }).data.noteCount;
    }, { timeout: 45_000 })
    .toBe(1);

  // 3. On the second call from that number, the history shows the simulated note and links to the first
  // call.
  const second = await simulate();
  await page.goto(`/calls/${second}`);
  const block = page.getByRole("region", { name: timeline.callerHistory.title });
  // The same script writes a note on the second call. The section lists both notes for the number.
  await expect(block.getByRole("heading", { name: new RegExp(`^${timeline.callerHistory.notes.split(" (")[0]}`) })).toBeVisible();
  const origin = page.locator(`a[href="/calls/${first}"]`, { hasText: timeline.callerHistory.origin });
  const note = block.getByRole("listitem").filter({ hasText: SCRIPTED_NOTE }).filter({ has: origin });
  await expect(note).toBeVisible();
  await expect(note.getByText(common.channel.simulated, { exact: true })).toBeVisible();
});
