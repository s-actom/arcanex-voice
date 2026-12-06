import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";

/** Panel owner. Always supply the password through an environment variable. CI secret scanning rejects hard-coded passwords in test files. */
export function owner(): { email: string; password: string } {
  const email = process.env.DESKVOICE_E2E_EMAIL;
  const password = process.env.DESKVOICE_E2E_PASSWORD;
  if (!email || !password) throw new Error("Set DESKVOICE_E2E_EMAIL and DESKVOICE_E2E_PASSWORD to the panel owner's e-mail and password");
  return { email, password };
}

/** Sign in through API in the same browser session. The sign-in page has its own test (`sign-in.spec.ts`). */
export async function signIn(page: Page): Promise<void> {
  const response = await page.request.post("/api/v1/auth/login", { data: owner() });
  expect(response.status(), "the owner could not sign in through the API").toBe(200);
}

/** Suffix for test-created records so tests never depend on existing data. */
export const unique = (): string => randomUUID().slice(0, 8);

type OrganizationLimits = { maxTrunks: number | null; maxAgents: number | null; monthlySpendCapCents: number | null; outboundAllowed: boolean };

/**
 * If the session organization has an outbound lock, remove it through the installation area as an installer
 * would (Manage installation, Organizations, Limits). The installer's default organization starts locked
 * (convention 14). Return a function to restore the previous lock.
 */
export async function unlockOutbound(page: Page): Promise<() => Promise<void>> {
  const policy = (await (await page.request.get("/api/v1/outbound-policy")).json()) as { data: { lockedByInstallation: boolean } };
  if (!policy.data.lockedByInstallation) return async () => {};
  const list = (await (await page.request.get("/api/v1/installation/organizations")).json()) as { data: { organizations: { id: string; current: boolean }[] } };
  const current = list.data.organizations.find((organization) => organization.current);
  if (!current) throw new Error("the session's organization is not in the installation list: the e2e owner must administer the installation");
  const path = `/api/v1/installation/organizations/${current.id}/limits`;
  const { maxTrunks, maxAgents, monthlySpendCapCents } = ((await (await page.request.get(path)).json()) as { data: OrganizationLimits }).data;
  const put = async (outboundAllowed: boolean) => expect((await page.request.put(path, { data: { maxTrunks, maxAgents, monthlySpendCapCents, outboundAllowed } })).status()).toBe(200);
  await put(true);
  return () => put(false);
}
