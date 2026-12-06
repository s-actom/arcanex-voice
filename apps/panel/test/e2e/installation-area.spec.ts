import { expect, test, type Locator, type Page } from "@playwright/test";
import common from "../../src/i18n/en/common";
import installation from "../../src/i18n/en/installation";
import update from "../../src/i18n/en/update";
import { signIn, unique } from "./session";

// Spell out the main navigation from before the installation area (R8, slice 2). This makes a new navigation
// entry fail the test independently of the list used to render the menu.
const MAIN_NAV_BEFORE = [
  common.nav.calls,
  common.nav.approvals,
  common.nav.followUps,
  common.nav.agents,
  common.nav.line,
  common.nav.outbound,
  common.nav.costs,
  common.nav.team,
  common.nav.settings,
];
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The founding organization owner invites an operator and the page continues in that operator's session (as in #518). */
async function signInAsOperator(page: Page): Promise<void> {
  const id = unique();
  const email = `operador-${id}@example.test`;
  const password = `senha de teste ${id}`;
  await signIn(page);
  const created = await page.request.post("/api/v1/team/invites", { data: { email, name: `Operador ${id}`, role: "operator" } });
  expect(created.status(), "the owner could not invite an operator").toBe(200);
  const token = ((await created.json()) as { data: { link: string } }).data.link.split("/invite/")[1] ?? "";
  await page.context().clearCookies();
  const accepted = await page.request.post(`/api/v1/invites/${token}/accept`, { data: { name: `Operador ${id}`, password } });
  expect(accepted.status(), "the operator could not accept the invite").toBe(200);
}

// CI does not give the update agent secret to e2e. Mock the bell list with one update notification and one
// service notification without a subject.
const UPDATE_NOTICE = "The Arcanex Voice update has started. Installation administrators can check the result in Administer the installation → Update.";
const SERVICE_NOTICE = "The WhatsApp service is installed on this server. Connect a number in Settings → WhatsApp.";
async function serveBell(page: Page): Promise<void> {
  const base = { callId: null, createdAt: "2026-11-21T12:00:00.000Z", readAt: null, followUpId: null, followUpTitle: null, followUpStatus: null };
  const list = [
    { ...base, id: "00000000-0000-4000-8000-000000000001", body: UPDATE_NOTICE, subject: "installation_update" },
    { ...base, id: "00000000-0000-4000-8000-000000000002", body: SERVICE_NOTICE, subject: null },
  ];
  await page.route("**/api/v1/notifications", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, data: list }) }));
}
const openBell = async (page: Page): Promise<Locator> => {
  const aside = page.locator("aside");
  await aside.locator(`summary[aria-label="${common.shell.notifications}"]`).click();
  return aside.locator("details[open]");
};

// The CI installation has one organization and no explicit installation admin. The owner qualifies under the
// founding organization rule. This test never creates a second organization because doing so permanently
// makes that list explicit.
test("keeps installation administration in the account menu when there is one organization", async ({ page }) => {
  await signIn(page);
  await page.goto("/calls");

  const main = page.getByRole("navigation", { name: common.shell.mainNav });
  // Approvals may show its count next to its name.
  await expect(main.getByRole("link")).toHaveText(MAIN_NAV_BEFORE.map((label) => new RegExp(`^${escape(label)}\\d*$`)));
  await expect(main).not.toContainText(installation.menu);
  // The four item groups follow the settings hub design order (part 1). A group heading is a label and never
  // a link.
  await expect(main.getByRole("group")).toHaveCount(4);
  for (const [group, count] of [[common.navGroups.attend, 3], [common.navGroups.build, 3], [common.navGroups.follow, 1], [common.navGroups.organization, 2]] as const) {
    await expect(main.getByRole("group", { name: group }).getByRole("link")).toHaveCount(count);
  }
  await expect(main.getByRole("link", { name: common.navGroups.attend })).toHaveCount(0);

  // The update page is only in the installation area even with the implicit admin list (settings hub, part
  // 8). The old URL takes the founding organization owner there and the hub has no "Sistema" card.
  await page.goto("/settings/system");
  await expect(page).toHaveURL(/\/installation\/update$/);
  await expect(page.getByRole("heading", { name: update.title, exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: installation.sectionsNav }).getByRole("link", { name: installation.sections.update })).toHaveAttribute("aria-current", "page");
  await page.goto("/settings");
  await expect(page.locator('[data-card="engines"]')).toBeVisible();
  await expect(page.locator('[data-card="system"]')).toHaveCount(0);

  await page.getByRole("link", { name: installation.menu }).click();
  await expect(page).toHaveURL(/\/installation$/);
  await expect(page.getByRole("heading", { level: 1, name: installation.title })).toBeVisible();
  const sections = page.getByRole("navigation", { name: installation.sectionsNav }).getByRole("link");
  await expect(sections).toHaveText([installation.sections.organizations, installation.sections.overview, installation.sections.admins, installation.sections.audit, installation.sections.update]);
  await expect(page.getByText(installation.organizations.founding, { exact: true })).toBeVisible();

  await sections.filter({ hasText: installation.sections.admins }).click();
  await expect(page.getByText(installation.admins.implicit)).toBeVisible();
});

// For someone who does not administer the installation, here a founding organization operator with an
// implicit list, the old update URL goes back to the hub without a "Sistema" card. The version has no link
// and the installation area responds "não encontrado" (settings hub, part 8).
test("keeps the update page out of reach for users who do not administer the installation", async ({ page }) => {
  await signInAsOperator(page);

  await page.goto("/settings/system");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.locator('[data-card="engines"]')).toBeVisible();
  await expect(page.locator('[data-card="system"]')).toHaveCount(0);

  const aside = page.locator("aside");
  // The indicator shows the running version without a link.
  const version = aside.getByText(new RegExp(`^${escape(common.shell.versionShort.split("{version}")[0] ?? "")}`));
  await expect(version).toBeVisible();
  await expect(aside.getByRole("link").filter({ has: version })).toHaveCount(0);
  await expect(aside.locator('a[href="/installation/update"], a[href="/settings/system"]')).toHaveCount(0);
  await expect(aside.getByRole("link", { name: installation.menu })).toHaveCount(0);

  const response = await page.goto("/installation/update");
  expect(response?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: update.title, exact: true })).toHaveCount(0);
});

// Everyone gets an update notification, but only installation admins get a link to the result (settings hub,
// part 8, follow-up).
test("links an installation administrator from the update notice to the result", async ({ page }) => {
  await serveBell(page);
  await signIn(page);
  await page.goto("/calls");
  const bell = await openBell(page);
  const updateNotice = bell.getByText(UPDATE_NOTICE, { exact: true }).locator("..");
  const serviceNotice = bell.getByText(SERVICE_NOTICE, { exact: true }).locator("..");
  await expect(updateNotice.getByRole("link", { name: common.shell.openUpdate })).toHaveAttribute("href", "/installation/update");
  await expect(serviceNotice.getByRole("link", { name: common.shell.openUpdate })).toHaveCount(0);
  await expect(bell.getByRole("link", { name: common.shell.openUpdate })).toHaveCount(1);
  await updateNotice.getByRole("link", { name: common.shell.openUpdate }).click();
  await expect(page).toHaveURL(/\/installation\/update$/);
  await expect(page.getByRole("heading", { name: update.title, exact: true })).toBeVisible();
});

test("shows the update notice without a link for users who do not administer the installation", async ({ page }) => {
  await signInAsOperator(page);
  await serveBell(page);
  await page.goto("/calls");
  const bell = await openBell(page);
  await expect(bell.getByText(UPDATE_NOTICE)).toBeVisible();
  await expect(bell.getByText(SERVICE_NOTICE)).toBeVisible();
  await expect(bell.getByRole("link", { name: common.shell.openUpdate })).toHaveCount(0);
  await expect(bell.locator('a[href^="/installation"], a[href="/settings/system"]')).toHaveCount(0);
});
