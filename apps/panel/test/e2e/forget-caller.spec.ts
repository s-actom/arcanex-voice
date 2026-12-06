import { randomInt } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import agents from "../../src/i18n/en/agents";
import common from "../../src/i18n/en/common";
import { fill } from "../../src/i18n/locales";
import privacy from "../../src/i18n/en/privacy";
import settings from "../../src/i18n/en/settings";
import timeline from "../../src/i18n/en/timeline";
import { formatPhone } from "../../src/ui/format";
import { signIn, unique } from "./session";

// Delete a note and "Esquecer este número" (slice 3b of the 13/11 design). The simulation script saves the
// note when the agent has apps/voice/src/demo-script.ts and creates the follow-up through `create_task`.
const SCRIPTED_NOTE = "Prefers Friday morning appointments.";
const e164 = (): string => `+55319${String(randomInt(0, 100_000_000)).padStart(8, "0")}`;

interface History {
  noteCount: number;
  openFollowUpCount: number;
  notes: { id: string; callId: string }[];
}

/** Use a simulated agent with the notes tool selected and a function that simulates a call to the number. */
async function agentWithNotes(page: Page, from: string): Promise<{ simulate: () => Promise<string>; history: (callId: string) => Promise<History> }> {
  const created = await page.request.post("/api/v1/agents", { data: { name: `Esquecer ${unique()}`, engine: "simulated" } });
  expect(created.status()).toBe(200);
  const agentId = ((await created.json()) as { data: { id: string } }).data.id;
  // The tool starts disabled. Enable it on the agent page.
  await page.goto(`/agents/${agentId}`);
  // Tools are on the Tools tab (design 2026-11-26, slice 1).
  await page.getByRole("tab", { name: agents.tabs.ferramentas }).click();
  await page.getByRole("checkbox", { name: /remember_caller_note/ }).check();
  await page.getByRole("button", { name: common.actions.save, exact: true }).click();
  await expect(page.getByRole("status")).toHaveText(common.actions.saved);
  const history = async (callId: string): Promise<History> => ((await (await page.request.get(`/api/v1/calls/${callId}/caller-history`)).json()) as { data: History }).data;
  const simulate = async (): Promise<string> => {
    const response = await page.request.post("/api/v1/calls/simulate", { data: { agentId, from } });
    expect(response.status()).toBe(200);
    const callId = ((await response.json()) as { data: { callId: string } }).data.callId;
    // A simulada termina sozinha: espera a nota dela entrar.
    await expect.poll(async () => (await history(callId)).notes.some((note) => note.callId === callId), { timeout: 45_000 }).toBe(true);
    return callId;
  };
  return { simulate, history };
}

test("requires confirmation before deleting a note from the caller history", async ({ page }) => {
  await signIn(page);
  const { simulate, history } = await agentWithNotes(page, e164());
  const first = await simulate();
  const second = await simulate();

  await page.goto(`/calls/${second}`);
  const block = page.getByRole("region", { name: timeline.callerHistory.title });
  const origin = page.locator(`a[href="/calls/${first}"]`, { hasText: timeline.callerHistory.origin });
  const note = block.getByRole("listitem").filter({ hasText: SCRIPTED_NOTE }).filter({ has: origin });
  await expect(note).toBeVisible();

  // The first click opens confirmation. Canceling keeps the note.
  await note.getByRole("button", { name: timeline.callerHistory.deleteNote, exact: true }).click();
  await expect(note.getByText(timeline.callerHistory.deleteNoteTitle)).toBeVisible();
  await note.getByRole("button", { name: common.actions.cancel, exact: true }).click();
  await expect(note.getByText(timeline.callerHistory.deleteNoteTitle)).toHaveCount(0);
  expect((await history(second)).noteCount).toBe(2);

  await note.getByRole("button", { name: timeline.callerHistory.deleteNote, exact: true }).click();
  await note.getByRole("button", { name: timeline.callerHistory.deleteNoteYes, exact: true }).click();
  await expect(note).toHaveCount(0);
  expect((await history(second)).noteCount).toBe(1);

  // The organization log records that a note was deleted without keeping its text.
  await page.goto("/settings/privacy");
  const entry = page.getByRole("listitem").filter({ hasText: fill(privacy.noteDeleted, { who: "" }).trim() }).first();
  await expect(entry).toBeVisible();
  await expect(entry).not.toContainText(SCRIPTED_NOTE);
});

test("names the caller and explains what stays before deleting notes and closed follow-ups", async ({ page }) => {
  await signIn(page);
  const phone = e164();
  const shown = formatPhone(phone);
  const { simulate, history } = await agentWithNotes(page, phone);
  const first = await simulate();
  const second = await simulate();
  // Close the first call's follow-up and keep the second open.
  const followUps = (await (await page.request.get(`/api/v1/follow-ups?callId=${first}`)).json()) as { data: { items: { id: string }[] } };
  const closing = followUps.data.items[0]?.id ?? "";
  expect((await page.request.post(`/api/v1/follow-ups/${closing}/close`, { data: { status: "done", note: "Retornei." } })).status()).toBe(200);
  const before = await history(second);
  expect(before.noteCount).toBe(2);
  expect(before.openFollowUpCount).toBeGreaterThanOrEqual(1);

  await page.goto("/settings/privacy");
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: privacy.forgetTitle, exact: true }) });
  // Export, forget, and delete are in Advanced, which starts closed.
  await expect(panel.getByLabel(privacy.forgetPhone)).toBeHidden();
  await expect(page.locator("section").filter({ has: page.getByRole("heading", { name: privacy.exportTitle, exact: true }) }).getByLabel(privacy.exportPhone)).toBeHidden();
  await page.getByText(settings.advanced, { exact: true }).click();
  // Reject the invalid number before opening confirmation.
  await panel.getByLabel(privacy.forgetPhone).fill("999990000");
  await panel.getByRole("button", { name: privacy.forgetRun, exact: true }).click();
  await expect(panel.getByText(fill(privacy.forgetInvalid, { phone: "999990000" }), { exact: true })).toBeVisible();
  await expect(panel.getByText(privacy.forgetKeeps)).toHaveCount(0);
  // When entered without +55, confirmation names the number as the server will forget it.
  await panel.getByLabel(privacy.forgetPhone).fill(phone.slice(3));
  await panel.getByRole("button", { name: privacy.forgetRun, exact: true }).click();

  // Confirmation names the number and lists what stays: calls and open follow-ups.
  await expect(panel.getByText(fill(privacy.forgetConfirmTitle, { phone: shown }), { exact: true })).toBeVisible();
  await expect(panel.getByText(privacy.forgetKeeps)).toBeVisible();
  expect(privacy.forgetKeeps).toContain("the open follow-ups, which stay");
  expect(privacy.forgetKeeps).toContain("the calls and transcripts of that number");
  expect(privacy.forgetKeeps).toContain("the transfer and message bell notifications");
  // Nothing has been removed before confirmation.
  expect((await history(second)).noteCount).toBe(2);

  await panel.getByRole("button", { name: fill(privacy.forgetConfirmYes, { phone: shown }), exact: true }).click();
  await expect(panel.getByText(fill(privacy.forgetDone, { phone: shown, notes: 2, followUps: 1 }))).toBeVisible();

  const after = await history(second);
  expect(after.noteCount).toBe(0);
  expect(after.openFollowUpCount).toBe(before.openFollowUpCount);

  // The log shows who forgot the number, its last digits, and the counts. It omits the full number and note
  // text.
  const entry = page.getByRole("listitem").filter({ hasText: fill(privacy.history.caller_notes_deleted, { who: "", suffix: phone.slice(-4), notes: 2, followUps: 1 }).trim() });
  await expect(entry).toBeVisible();
  await expect(entry).not.toContainText(shown);
  await expect(page.getByText(SCRIPTED_NOTE)).toHaveCount(0);
});

test("confirms before shortening caller memory retention and preserves it when canceled", async ({ page }) => {
  await signIn(page);
  // Start with a known period. The test organization has no transcript retention cap that would constrain
  // it.
  const state = (await (await page.request.get("/api/v1/privacy")).json()) as { data: { retentionDays: number | null } };
  const start = state.data.retentionDays === null ? 120 : Math.min(120, state.data.retentionDays);
  test.skip(start <= 31, "o prazo de guarda das conversas da organização dos testes não deixa encurtar");
  expect((await page.request.put("/api/v1/privacy/caller-notes-retention", { data: { days: start } })).status()).toBe(200);
  const shorter = start - 1;

  await page.goto("/settings/privacy");
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: privacy.notesTitle, exact: true }) });
  await panel.getByLabel(privacy.notesDays).fill(String(shorter));
  await panel.getByRole("button", { name: privacy.notesSave, exact: true }).click();
  await expect(panel.getByText(fill(privacy.notesConfirmTitle, { days: shorter }), { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: common.actions.cancel, exact: true }).click();
  const read = async (): Promise<number> => ((await (await page.request.get("/api/v1/privacy")).json()) as { data: { notesRetention: { days: number } } }).data.notesRetention.days;
  expect(await read()).toBe(start);

  await panel.getByRole("button", { name: privacy.notesSave, exact: true }).click();
  await panel.getByRole("button", { name: fill(privacy.notesConfirmYes, { days: shorter }), exact: true }).click();
  await expect.poll(read).toBe(shorter);
});
