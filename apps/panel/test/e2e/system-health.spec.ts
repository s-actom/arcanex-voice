import { expect, test, type Page } from "@playwright/test";
import common from "../../src/i18n/en/common";
import health from "../../src/i18n/en/health";
import { signIn } from "./session";

/** Find the health row by the component's exact name because "Painel" is also part of "Painel ↔ banco de dados". */
const lines = (page: Page) => page.getByRole("list", { name: health.title }).getByRole("listitem");
const line = (page: Page, id: keyof typeof health.lines) => lines(page).filter({ has: page.getByText(health.lines[id], { exact: true }) });
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Sidebar summary as it can appear: healthy or "Pedem atenção: N".
const summary = new RegExp(`^(${escape(common.health.allOk)}|${escape(common.health.attention).replace(escape("{n}"), "\\d+")})$`);

// Checklist items 8.4 and 11.6. The panel shows every component and line, including checks for routines and
// the update agent. In CI, the runner installation has routines running and its update agent checked in just
// before these tests.
test("shows each component and connection in diagnostic order on a fresh installation", async ({ page }) => {
  await signIn(page);
  await page.goto("/calls");
  // A porta: o resumo da saúde no menu leva à tela.
  await page.getByRole("link", { name: summary }).click();
  await expect(page).toHaveURL(/\/health$/);
  await expect(page.getByRole("heading", { level: 1, name: health.title })).toBeVisible();

  const order = Object.keys(health.lines) as Array<keyof typeof health.lines>;
  for (const id of order) await expect(line(page, id)).toHaveCount(1);
  await expect(lines(page)).toHaveText(order.map((id) => new RegExp(`^${escape(health.lines[id])}`)));

  // De dentro: o processo de rotinas escuta a fila, e o agente falou há pouco.
  await expect(line(page, "routines")).toContainText(health.reasons.routines_ok);
  await expect(line(page, "agent")).toContainText(health.status.ok);
  await expect(line(page, "telephony")).toContainText(health.reasons.telephony_ok);
  // On a fresh installation, WhatsApp is not installed. With no engine key, the engine needs attention and
  // explains what to do.
  await expect(line(page, "whatsapp")).toContainText(health.reasons.whatsapp_absent);
  await expect(line(page, "whatsapp_calls")).toContainText(health.reasons.whatsapp_calls_absent);
  await expect(line(page, "engine")).toContainText(health.reasons.engine_none);
  await expect(line(page, "engine")).toContainText(health.actions.engine_none);

  // Without failures, the header shows the system is up and names anything that needs attention.
  await expect(page.getByRole("status").filter({ hasText: health.lines.engine })).toBeVisible();
  await page.getByRole("button", { name: health.recheck, exact: true }).click();
  await expect(line(page, "routines")).toContainText(health.reasons.routines_ok);
});
