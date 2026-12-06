import { expect, test, type Page, type Request } from "@playwright/test";
import common from "../../src/i18n/en/common";
import line from "../../src/i18n/en/line";
import { signIn, unique } from "./session";

// R8, slice 10. API returns `trunk_overlap_unconfirmed` if a line's range overlaps another organization's
// line. Database test `trunk-overlap.db.test.ts` verifies the real refusal with two organizations. Here mock
// the first response and check TELA: prompt before saving, cancel without writing or showing "Salvo.", and
// retry with confirmation through "Salvar mesmo assim".

const label = (text: string): RegExp => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
const section = (page: Page, name: string) => page.locator("section").filter({ has: page.getByRole("heading", { level: 2, name, exact: true }) });

const OVERLAP = {
  ok: false,
  error: {
    code: "trunk_overlap_unconfirmed",
    message: "Another organization of this installation has a line in a range that overlaps this one. If you save, the lines recognized by IP of both stop receiving calls until one of them changes its address.",
  },
};

test("confirms an overlapping network range before saving and lets the user cancel", async ({ page }) => {
  const name = `Faixa ${unique()}`;
  const sent: Array<Record<string, unknown>> = [];
  await page.route("**/api/v1/trunks", async (route, request: Request) => {
    if (request.method() !== "POST") return route.continue();
    const body = request.postDataJSON() as Record<string, unknown>;
    sent.push(body);
    // Without confirmation, API would refuse the write. It never reaches the server.
    if (body.confirmOverlap !== true) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify(OVERLAP) });
    return route.continue();
  });

  await signIn(page);
  await page.goto("/line");
  const form = section(page, line.newLine);
  await form.getByRole("textbox", { name: `${line.name} ${line.nameHint}`, exact: true }).fill(name);
  await form.getByLabel(label(line.host)).fill("192.0.2.77");
  await form.getByLabel(label(line.authMode)).selectOption({ label: line.authIp });
  await form.getByRole("button", { name: line.saveLine }).click();

  // Show the fixed confirmation, without naming the other line, its address, or its organization.
  const warning = form.getByRole("alert");
  await expect(warning).toHaveText(line.overlapWarning);
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toHaveProperty("confirmOverlap");
  await expect(form.getByText(common.actions.saved, { exact: true })).toHaveCount(0);

  // Going back closes the dialog without saving or showing "Salvo.".
  await form.getByRole("button", { name: line.overlapBack, exact: true }).click();
  await expect(warning).toHaveCount(0);
  await expect(form.getByText(common.actions.saved, { exact: true })).toHaveCount(0);
  await expect(section(page, name)).toHaveCount(0);
  expect(sent).toHaveLength(1);

  // Try again and choose Save anyway. Resend the same line with confirmation and verify it is saved.
  await form.getByRole("button", { name: line.saveLine }).click();
  await expect(warning).toHaveText(line.overlapWarning);
  await form.getByRole("button", { name: line.overlapSave, exact: true }).click();
  await expect(section(page, name)).toBeVisible();
  expect(sent).toHaveLength(3);
  expect(sent[2]).toMatchObject({ name, host: "192.0.2.77", authMode: "ip", confirmOverlap: true });

  // Remove this test line so later browser tests do not see it.
  const listed = (await (await page.request.get("/api/v1/trunks")).json()) as { data: Array<{ id: string; name: string }> };
  const created = listed.data.find((trunk) => trunk.name === name);
  expect(created).toBeDefined();
  expect((await page.request.delete(`/api/v1/trunks/${created?.id}`)).ok()).toBe(true);
});

test("T12: changing the address dismisses the confirmation and the new range is checked on save", async ({ page }) => {
  const name = `Faixa ${unique()}`;
  const sent: Array<Record<string, unknown>> = [];
  await page.route("**/api/v1/trunks", async (route, request: Request) => {
    if (request.method() !== "POST") return route.continue();
    const body = request.postDataJSON() as Record<string, unknown>;
    sent.push(body);
    if (body.confirmOverlap !== true) return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify(OVERLAP) });
    return route.continue();
  });

  await signIn(page);
  await page.goto("/line");
  const form = section(page, line.newLine);
  await form.getByRole("textbox", { name: `${line.name} ${line.nameHint}`, exact: true }).fill(name);
  await form.getByLabel(label(line.host)).fill("192.0.2.78");
  await form.getByLabel(label(line.authMode)).selectOption({ label: line.authIp });
  await form.getByRole("button", { name: line.saveLine }).click();
  const warning = form.getByRole("alert");
  await expect(warning).toHaveText(line.overlapWarning);

  // Editing the form with the dialog open closes it and clears "Salvar mesmo assim".
  await form.getByLabel(label(line.host)).fill("192.0.2.79");
  await expect(warning).toHaveCount(0);
  await expect(form.getByRole("button", { name: line.overlapSave, exact: true })).toHaveCount(0);

  // Saving again checks the new address without confirmation on the request.
  await form.getByRole("button", { name: line.saveLine }).click();
  await expect(warning).toHaveText(line.overlapWarning);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ host: "192.0.2.79" });
  expect(sent[1]).not.toHaveProperty("confirmOverlap");

  // "Salvar mesmo assim" resends the exact body that received 409, adding the confirmation.
  await form.getByRole("button", { name: line.overlapSave, exact: true }).click();
  await expect(section(page, name)).toBeVisible();
  expect(sent).toHaveLength(3);
  expect(sent[2]).toEqual({ ...sent[1], confirmOverlap: true });

  const listed = (await (await page.request.get("/api/v1/trunks")).json()) as { data: Array<{ id: string; name: string }> };
  const created = listed.data.find((trunk) => trunk.name === name);
  expect(created).toBeDefined();
  expect((await page.request.delete(`/api/v1/trunks/${created?.id}`)).ok()).toBe(true);
});

test("shows the per-minute limit error without saving", async ({ page }) => {
  const name = `Faixa ${unique()}`;
  await page.route("**/api/v1/trunks", async (route, request: Request) => {
    if (request.method() !== "POST") return route.continue();
    return route.fulfill({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, error: { code: "too_many_attempts", message: "Too many attempts. Wait a minute and try again." } }),
    });
  });

  await signIn(page);
  await page.goto("/line");
  const form = section(page, line.newLine);
  await form.getByRole("textbox", { name: `${line.name} ${line.nameHint}`, exact: true }).fill(name);
  await form.getByLabel(label(line.host)).fill("192.0.2.80");
  await form.getByLabel(label(line.authMode)).selectOption({ label: line.authIp });
  await form.getByRole("button", { name: line.saveLine }).click();
  await expect(form.getByText(line.overlapTooMany, { exact: true })).toBeVisible();
  await expect(form.getByText(line.overlapWarning)).toHaveCount(0);
  await expect(form.getByText(common.actions.saved, { exact: true })).toHaveCount(0);
  await expect(section(page, name)).toHaveCount(0);
});
