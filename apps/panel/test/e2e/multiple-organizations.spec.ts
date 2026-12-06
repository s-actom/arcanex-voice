import { expect, test, type Page } from "@playwright/test";
import common from "../../src/i18n/en/common";
import installation from "../../src/i18n/en/installation";
import invite from "../../src/i18n/en/invite";
import { fill } from "../../src/i18n/locales";
import team from "../../src/i18n/en/team";
import update from "../../src/i18n/en/update";
import { signIn, unique } from "./session";

const org = installation.organizations;

// Criterion 1 in section 4 of the R8 design (slice 3). The installation admin creates two organizations and
// invites the same person to both. The person accepts the second invitation with their existing password,
// switches between the organizations without signing out, and sees only each organization's records while in
// it.
// Pay attention to file order. Creating an organization permanently makes the installation admin list
// explicit. `installation-area.spec.ts` requires an implicit list. Browser tests run serially by file name
// and this file comes after all the others. Any new file requiring the implicit list must sort before it.

/** Use the invitation link's path on the test base URL regardless of the address in the link. */
const pathOf = (link: string): string => new URL(link).pathname;

async function createOrganization(page: Page, name: string): Promise<void> {
  const form = page.locator("form").filter({ has: page.getByRole("button", { name: org.create, exact: true }) });
  await form.getByLabel(org.nameLabel, { exact: true }).fill(name);
  await form.getByRole("button", { name: org.create, exact: true }).click();
  // When the admin list is still implicit, the panel explains who will be affected and asks for
  // confirmation.
  const confirm = page.getByRole("button", { name: org.confirm, exact: true });
  const created = page.getByText(fill(org.createdTitle, { name }), { exact: true });
  await expect(confirm.or(created)).toBeVisible();
  if (await confirm.isVisible()) await confirm.click();
  await expect(created).toBeVisible();
}

async function firstOwnerLink(page: Page, organization: string, email: string): Promise<string> {
  await page.getByRole("listitem").filter({ hasText: organization }).getByRole("button", { name: org.inviteOwner, exact: true }).click();
  const form = page.locator("form").filter({ has: page.getByRole("button", { name: org.inviteSend, exact: true }) });
  await form.getByLabel(org.inviteName, { exact: true }).fill("Pessoa das duas");
  await form.getByLabel(org.inviteEmail, { exact: true }).fill(email);
  await form.getByRole("button", { name: org.inviteSend, exact: true }).click();
  const link = await page.getByLabel(org.linkLabel).inputValue();
  await page.getByRole("button", { name: org.close, exact: true }).click();
  return link;
}

/** Wait for the session organization list before asserting the selector is absent. */
const organizationsListed = (page: Page) => page.waitForResponse((response) => response.url().endsWith("/api/v1/auth/organizations") && response.ok());

test("accepts a second organization invite with the existing password and keeps data scoped after switching", async ({ page }) => {
  const id = unique();
  const first = `Cliente A ${id}`;
  const second = `Cliente B ${id}`;
  const email = `duas-${id}@example.test`;
  const password = `senha de teste ${id}`;
  const onlyInSecond = `so-em-b-${id}@example.test`;

  // The installation admin creates two organizations and invites the same email to both.
  await signIn(page);
  await page.goto("/installation");
  await createOrganization(page, first);
  await createOrganization(page, second);
  const firstLink = await firstOwnerLink(page, first, email);
  const secondLink = await firstOwnerLink(page, second, email);
  await page.context().clearCookies();

  // The first invitation creates the account with a new password. With only one membership there is no
  // selector.
  await page.goto(pathOf(firstLink));
  await expect(page.getByRole("heading", { level: 1, name: invite.title })).toBeVisible();
  // The field's accessible name includes the hint, so match the full name.
  await page.getByRole("textbox", { name: `${invite.password} ${invite.passwordHint}`, exact: true }).fill(password);
  await page.getByLabel(invite.repeat, { exact: true }).fill(password);
  let listed = organizationsListed(page);
  await page.getByRole("button", { name: invite.submit, exact: true }).click();
  await expect(page).toHaveURL(/\/calls$/);
  await listed;
  await expect(page.getByRole("combobox", { name: common.shell.organization })).toHaveCount(0);

  // The second invitation uses the same page. Enter the account's existing password twice.
  await page.goto(pathOf(secondLink));
  await expect(page.getByText(fill(invite.lead, { organization: second }), { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: `${invite.password} ${invite.passwordHint}`, exact: true }).fill(password);
  await page.getByLabel(invite.repeat, { exact: true }).fill(password);
  listed = organizationsListed(page);
  await page.getByRole("button", { name: invite.submit, exact: true }).click();
  await expect(page).toHaveURL(/\/calls$/);
  await listed;

  // The session starts in the second organization. Create a pending invitation visible only there as a
  // marker.
  const selector = page.getByRole("combobox", { name: common.shell.organization });
  await expect(selector.locator("option:checked")).toHaveText(second);
  await expect(selector.locator("option")).toHaveText([first, second]);
  await page.goto("/team");
  await page.getByRole("button", { name: team.invite, exact: true }).click();
  await page.getByLabel(team.email, { exact: true }).fill(onlyInSecond);
  await page.getByLabel(team.name, { exact: true }).fill("Só da B");
  await page.getByRole("button", { name: team.createInvite, exact: true }).click();
  await page.getByRole("button", { name: team.done, exact: true }).click();
  await expect(page.getByText(onlyInSecond, { exact: true })).toBeVisible();

  // Switch to the first through the selector without signing out. The same section loads without the second
  // organization's marker.
  await selector.selectOption({ label: first });
  await expect(selector.locator("option:checked")).toHaveText(first);
  await expect(page).toHaveURL(/\/team$/);
  await expect(page.getByRole("heading", { name: team.peopleTitle, exact: true })).toBeVisible();
  await expect(page.getByText(email, { exact: true })).toBeVisible();
  await expect(page.getByText(onlyInSecond, { exact: true })).toHaveCount(0);

  // Switch back and confirm the second organization's marker remains.
  await selector.selectOption({ label: second });
  await expect(selector.locator("option:checked")).toHaveText(second);
  await expect(page.getByText(onlyInSecond, { exact: true })).toBeVisible();
});

/** Record document navigation URLs in order. A redirect loop would appear here. */
function navigations(page: Page): string[] {
  const paths: string[] = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) paths.push(new URL(request.url()).pathname);
  });
  return paths;
}

// Settings hub, part 8 (R1 of #518). With the installation admin list now explicit after creating the
// organizations, the old update URL checks installation admin rights independently of organization role. The
// other organization's owner returns to the hub and the installation admin reaches the installation area,
// without redirect loops.
test("redirects the legacy system settings page based on installation administration rights", async ({ page }) => {
  const id = unique();
  const organization = `Cliente C ${id}`;
  const email = `dona-c-${id}@example.test`;
  const password = `senha de teste ${id}`;

  await signIn(page);
  await page.goto("/installation");
  await createOrganization(page, organization);
  const link = await firstOwnerLink(page, organization, email);

  // Installation admin reaches the update page in the installation area in one redirect.
  const paths = navigations(page);
  await page.goto("/settings/system");
  await expect(page).toHaveURL(/\/installation\/update$/);
  await expect(page.getByRole("heading", { name: update.title, exact: true })).toBeVisible();
  expect(paths).toEqual(["/settings/system", "/installation/update"]);

  // The new organization's owner is not an installation admin and returns to the hub in one redirect.
  await page.context().clearCookies();
  const accepted = await page.request.post(`/api/v1/invites/${pathOf(link).split("/invite/")[1] ?? ""}/accept`, { data: { name: `Dona C ${id}`, password } });
  expect(accepted.status(), "the new owner could not accept the invite").toBe(200);
  expect(((await (await page.request.get("/api/v1/auth/me")).json()) as { data: { role: string } }).data.role).toBe("owner");
  paths.length = 0;
  await page.goto("/settings/system");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.locator('[data-card="engines"]')).toBeVisible();
  expect(paths).toEqual(["/settings/system", "/settings"]);
  expect((await page.goto("/installation/update"))?.status()).toBe(404);
});
