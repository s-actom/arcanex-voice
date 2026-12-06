import { expect, test } from "@playwright/test";
import common from "../../src/i18n/en/common";
import { signIn, unique } from "./session";

// Use a typical laptop viewport short enough that the grouped sidebar menu does not fit.
test.use({ viewport: { width: 1280, height: 720 } });

test("fits the notices popover and sign-out in the sidebar at 1280 by 720", async ({ page }) => {
  await signIn(page);
  await page.goto("/calls");

  const aside = page.locator("aside");
  // The account section stays outside the menu scroller. Sign out is visible without scrolling.
  await expect(aside.getByRole("button", { name: common.actions.signOut })).toBeInViewport({ ratio: 1 });

  await aside.locator(`summary[aria-label="${common.shell.notifications}"]`).click();
  const popover = aside.locator("details[open] > div");
  await expect(popover).toBeVisible();

  // Dentro da janela, nas quatro bordas.
  const box = await popover.boundingBox();
  expect(box, "the notifications popover has no box").not.toBeNull();
  if (!box) return;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1280);
  expect(box.y + box.height).toBeLessThanOrEqual(720);

  // Check the entire popover. Its rectangle alone cannot show whether a scrolling ancestor clips it or the
  // page covers it. Each corner and the center must hit the popover itself. Offset corners by 16 px because
  // rounded-md has a 12 px radius and a point closer to the edge would hit behind the curve.
  const inside = await popover.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const inset = 16;
    const points: Array<[number, number]> = [
      [rect.left + inset, rect.top + inset],
      [rect.right - inset, rect.top + inset],
      [rect.left + inset, rect.bottom - inset],
      [rect.right - inset, rect.bottom - inset],
      [rect.left + rect.width / 2, rect.top + rect.height / 2],
    ];
    return points.map(([x, y]) => element.contains(document.elementFromPoint(x, y)));
  });
  expect(inside).toEqual([true, true, true, true, true]);

  // The sidebar never scrolls horizontally, even with the popover open.
  const sideways = await aside.evaluate((element) =>
    [element, ...element.querySelectorAll("*")].filter((node) => {
      const style = getComputedStyle(node);
      return node.scrollWidth > node.clientWidth && (style.overflowX === "auto" || style.overflowX === "scroll");
    }).length,
  );
  expect(sideways).toBe(0);
});

// Spell out each entry's URL. Grouping the menu (part 1 of the settings hub design) must preserve them, and
// a change to `href` should fail this test.
const HREFS: Array<[string, string]> = [
  [common.nav.calls, "/calls"],
  [common.nav.approvals, "/approvals"],
  [common.nav.followUps, "/follow-ups"],
  [common.nav.agents, "/agents"],
  [common.nav.line, "/line"],
  [common.nav.outbound, "/outbound"],
  [common.nav.costs, "/costs"],
  [common.nav.team, "/team"],
  [common.nav.settings, "/settings"],
];

test("keeps each menu item linked to its existing URL", async ({ page }) => {
  await signIn(page);
  await page.goto("/calls");
  const links = page.locator("aside").getByRole("navigation", { name: common.shell.mainNav }).getByRole("link");
  await expect(links).toHaveCount(HREFS.length);
  // Approvals may include a count, so match the beginning of its accessible name.
  const read = await links.evaluateAll((items) => items.map((item): [string, string] => [(item.textContent ?? "").replace(/\d+$/, ""), item.getAttribute("href") ?? ""]));
  expect(read).toEqual(HREFS);
});

test("scrolls the sidebar menu independently of the account block at 1280 by 720", async ({ page }) => {
  await signIn(page);
  await page.goto("/calls");
  const aside = page.locator("aside");
  const last = aside.getByRole("navigation", { name: common.shell.mainNav }).getByRole("link", { name: common.nav.settings });
  await last.scrollIntoViewIfNeeded();
  const item = await last.boundingBox();
  // The sidebar's bottom section contains the update notice, health, and account, and never scrolls.
  const block = await aside.locator('a[href="/health"]').locator("..").boundingBox();
  expect(item, "the last menu item has no box").not.toBeNull();
  expect(block, "the account block has no box").not.toBeNull();
  if (!item || !block) return;
  // Without scrolling the menu list, its last item is below the account section.
  expect(item.y + item.height).toBeLessThanOrEqual(block.y);
  // A click at its center reaches the item rather than what was covering it.
  const hit = await last.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  });
  expect(hit).toBe(true);
});

test("shows operators only Settings under Organization and My account in the account block", async ({ page }) => {
  const id = unique();
  const email = `operador-${id}@example.test`;
  const password = `senha de teste ${id}`;
  await signIn(page);
  const created = await page.request.post("/api/v1/team/invites", { data: { email, name: `Operador ${id}`, role: "operator" } });
  expect(created.status(), "the owner could not invite an operator").toBe(200);
  const link = ((await created.json()) as { data: { link: string } }).data.link;
  const token = link.split("/invite/")[1] ?? "";
  // Sign the owner out, then accept the invitation to start the operator's session.
  await page.context().clearCookies();
  const accepted = await page.request.post(`/api/v1/invites/${token}/accept`, { data: { name: `Operador ${id}`, password } });
  expect(accepted.status(), "the operator could not accept the invite").toBe(200);

  await page.goto("/calls");
  const main = page.locator("aside").getByRole("navigation", { name: common.shell.mainNav });
  await expect(main.getByRole("group")).toHaveCount(4);
  await expect(main.getByRole("group", { name: common.navGroups.organization }).getByRole("link")).toHaveText([common.nav.settings]);
  await expect(main.getByRole("link", { name: common.nav.team })).toHaveCount(0);
  await expect(page.locator("aside").getByRole("link", { name: common.shell.myAccount, exact: true })).toHaveAttribute("href", "/settings/account");
});
