import { randomUUID } from "node:crypto";
import { FOUNDING_ORGANIZATION_KEY, findLoginAccount, isInstallationAdmin, organizationLimits, verifyPassword, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { clearInstallationState, openTestDbs, tasksOf } from "../../test/helpers";
import { createOwner } from "./create-owner";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await clearInstallationState(owner);
  await app.close();
  await owner.close();
});

const input = () => ({ email: `dono-${randomUUID()}@example.com`, name: "Miguel", organization: "Clínica Aurora", password: "senha-bem-longa" });
const countUsers = async (email: string): Promise<number> => (await withSystem(app, (q) => q.many("select 1 from users where email = $1", [email]))).length;

describe("createOwner", () => {
  it("creates an organization, owner and English example agent with outbound calls disabled", async () => {
    const data = input();
    const result = await createOwner(app, data);
    if (!result.created) throw new Error("expected the owner to be created");

    const row = await withSystem(app, (q) =>
      q.one<Record<string, unknown>>(
        `select o.name as organization, u.id as user_id, u.name, u.role, u.kind, acc.email::text as account_email, acc.password_hash, acc.installation_admin_at, p.enabled as outbound_enabled,
                a.id as agent_id, a.name as agent, a.engine, a.language, a.greeting, a.instructions, a.tools, a.enabled as agent_enabled
           from organizations o
           join users u on u.organization_id = o.id
           join accounts acc on acc.id = u.account_id
           join outbound_policy p on p.organization_id = o.id
           join agents a on a.organization_id = o.id
          where o.id = $1`,
        [result.organizationId],
      ),
    );
    expect(row).toMatchObject({
      organization: "Clínica Aurora",
      user_id: result.userId,
      name: "Miguel",
      role: "owner",
      kind: "member",
      account_email: data.email,
      // The flag stays null because the founding organization's rule grants admin access (section
      // 3.2).
      installation_admin_at: null,
      outbound_enabled: false,
      agent_id: result.agentId,
      agent: "Reception",
      engine: "simulated",
      language: "en",
      agent_enabled: true,
      tools: ["call_webhook", "create_task", "end_call", "notify_human", "request_approval", "send_dtmf", "send_whatsapp", "stop_recording", "transfer_to_human"],
    });
    expect(row?.greeting).toMatch(/Hello, this is reception/);
    expect(row?.instructions).toMatch(/Answer calls in English/);
    expect(row?.password_hash).not.toContain(data.password);
    expect(await verifyPassword(data.password, String(row?.password_hash))).toBe(true);
    // New organizations start without any tasks because the recurring routine has been removed.
    expect(await tasksOf(app, result.organizationId)).toEqual([]);
  });

  it("reuses existing accounts case-insensitively without creating a new organization", async () => {
    const data = input();
    await createOwner(app, data);
    const organizationsBefore = (await withSystem(app, (q) => q.many("select 1 from organizations"))).length;

    expect(await createOwner(app, { ...data, organization: "Outra", email: data.email.toUpperCase() })).toEqual({ created: false, reason: "email_exists" });
    expect(await countUsers(data.email)).toBe(1);
    expect((await withSystem(app, (q) => q.many("select 1 from organizations"))).length).toBe(organizationsBefore);
  });

  it("rejects passwords shorter than 10 characters before creating anything", async () => {
    const data = { ...input(), password: "123456789" };
    await expect(createOwner(app, data)).rejects.toThrow(/at least 10 characters/);
    expect(await countUsers(data.email)).toBe(0);
    expect((await createOwner(app, { ...data, password: "1234567890" })).created).toBe(true);
  });

  it("records the founding organization and preserves its administrator on later setups", async () => {
    const founding = (): Promise<unknown> => withSystem(app, async (q) => (await q.one<{ value: unknown }>("select value from installation_settings where key = $1", [FOUNDING_ORGANIZATION_KEY]))?.value);
    const first = input();
    const created = await createOwner(app, first);
    if (!created.created) throw new Error("expected the owner to be created");
    // This becomes the founding organization if the database has none. An existing founding
    // organization takes precedence. The `recordFoundingOrganization` test in packages/core covers
    // both cases.
    const before = await founding();
    expect(typeof before).toBe("string");

    const second = input();
    const again = await createOwner(app, second);
    if (!again.created) throw new Error("expected the owner to be created");
    expect(await founding()).toBe(before);
    const administers = async (email: string): Promise<boolean> => isInstallationAdmin(app, (await findLoginAccount(app, email))?.accountId ?? "");
    expect(await administers(second.email)).toBe(false);
  });

  it("rejects invalid email addresses", async () => {
    await expect(createOwner(app, { ...input(), email: "sem-arroba" })).rejects.toThrow(/Invalid email address/);
  });
});

// Rule 14 and section 3.5 of the R8 design require outbound calls to start locked for every
// organization, whether created through the dashboard (`addOrganization`) or through the installer.
// The installer used to omit the limits row, which allowed outbound calls (independent review of
// 0.50.0, item 8).
describe("createOwner: the installer and panel use the same organization setup", () => {
  type Born = { maxTrunks: number | null; maxAgents: number | null; monthlySpendCapCents: number | null; outboundAllowed: boolean; policyEnabled: boolean; timezone: string; language: string | null };
  const born = async (organizationId: string): Promise<Born | null> =>
    withSystem(app, (q) =>
      q.one<Born & Record<string, unknown>>(
        `select l.max_trunks as "maxTrunks", l.max_agents as "maxAgents", l.monthly_spend_cap_cents as "monthlySpendCapCents", l.outbound_allowed as "outboundAllowed",
                p.enabled as "policyEnabled", p.timezone, o.language
           from organizations o
           join organization_limits l on l.organization_id = o.id
           join outbound_policy p on p.organization_id = o.id
          where o.id = $1`,
        [organizationId],
      ),
    );
  const setting = (key: string, value: unknown): Promise<void> =>
    withSystem(app, async (q) => {
      await q.exec("insert into installation_settings (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value", [key, JSON.stringify(value)]);
    });

  it("uses English and disables outbound calls on a fresh installation", async () => {
    await clearInstallationState(owner);
    const created = await createOwner(app, input());
    if (!created.created) throw new Error("expected the owner to be created");

    expect(await born(created.organizationId)).toEqual({
      maxTrunks: null,
      maxAgents: null,
      monthlySpendCapCents: null,
      outboundAllowed: false,
      policyEnabled: false,
      timezone: "America/Sao_Paulo",
      language: "en",
    });
    // `checkOutboundAllowed` and the policy route both apply the lock per organization.
    expect((await withOrg(app, created.organizationId, (q) => organizationLimits(q))).outboundAllowed).toBe(false);
  });

  it("copies explicit defaults and keeps outbound calls disabled even when allowed", async () => {
    await clearInstallationState(owner);
    await setting("defaults.limits", { maxTrunks: 2, maxAgents: 5, monthlySpendCapCents: 12_345, outboundAllowed: true });
    await setting("defaults.timezone", "America/Manaus");
    await setting("defaults.language", "es");
    const created = await createOwner(app, input());
    if (!created.created) throw new Error("expected the owner to be created");

    expect(await born(created.organizationId)).toEqual({
      maxTrunks: 2,
      maxAgents: 5,
      monthlySpendCapCents: 12_345,
      outboundAllowed: true,
      policyEnabled: false,
      timezone: "America/Manaus",
      language: "es",
    });
    await clearInstallationState(owner);
  });
});
