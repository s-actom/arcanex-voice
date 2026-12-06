// Range overlap warning (R8, slice 10). Saving a line whose range intersects another organization's would
// take both sets of IP lines offline (`apps/voice/src/trunks.ts`). The route asks ANTES saving without
// revealing the affected line, organization, or address.
import { randomUUID } from "node:crypto";
import { withSystem } from "@deskvoice/core";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { NOW, call, createOrganization, createUser, startPanel } from "../../../../test/kit";
import enLine from "../../../i18n/en/line";
import esLine from "../../../i18n/es/line";
import ptBRLine from "../../../i18n/pt-BR/line";
import { GET as installationEvents } from "./installation/events/route";
import { PATCH as switchTrunkFilter } from "./trunks/[id]/inbound-filter/route";
import { PATCH as patchTrunk } from "./trunks/[id]/route";
import { POST as createTrunk } from "./trunks/route";
import enInstallation from "../../../i18n/en/installation";
import esInstallation from "../../../i18n/es/installation";
import ptBRInstallation from "../../../i18n/pt-BR/installation";
import {
  TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT,
  TRUNK_OVERLAP_CHECKS_PER_DAY,
  TRUNK_OVERLAP_CHECKS_PER_MINUTE,
  trunkOverlapDailyChecks,
  trunkOverlapLimiter,
} from "./trunks/store";

const panel = startPanel();

beforeEach(async () => {
  // The rule uses lines across the installation. Leftovers in the disposable database from other test files
  // would alter which lines group together. Start each test with only its own organizations' lines.
  await withSystem(panel.app, (q) => q.exec("delete from trunks"));
  // The rate limit lives in the process and the clock is fixed. Reset the limiter before each test.
  trunkOverlapLimiter.clear();
  trunkOverlapDailyChecks.clear();
  panel.clock.at = NOW;
  panel.voice.respond = () => Response.json({ applied: true, detail: "1 line(s) written, reloaded and listed by the telephony server.", skipped: [] });
});
afterAll(async () => {
  await panel.close();
});

const B_NAME = `Organização B ${randomUUID().slice(0, 8)}`;
const B_LINE = "Operadora da B";
const B_RANGE = "203.0.113.0/29";

/** Two organizations. B has a IP trunk at `203.0.113.0/29`. */
async function scene() {
  const a = await createOrganization(panel.app, `Organização A ${randomUUID().slice(0, 8)}`);
  const personA = await createUser(panel.app, a, "owner");
  const b = await createOrganization(panel.app, B_NAME);
  const personB = await createUser(panel.app, b, "owner");
  const created = await call(createTrunk, { method: "POST", cookie: personB.cookie, body: { name: B_LINE, host: B_RANGE, authMode: "ip" } });
  expect(created.status).toBe(200);
  const bTrunk = (created.data as { id: string }).id;
  const create = (body: Record<string, unknown>) => call(createTrunk, { method: "POST", cookie: personA.cookie, body: { name: "Linha da A", ...body } });
  const count = async (organizationId: string): Promise<number> =>
    (await withSystem(panel.app, (q) => q.one<{ n: number }>("select count(*)::int as n from trunks where organization_id = $1", [organizationId])))?.n ?? -1;
  return { a, b, personA, personB, bTrunk, create, count };
}

describe("Overlapping address range warning", () => {
  it("T1: organization A's IP line in B's range requires confirmation and saves only after confirmation", async () => {
    const s = await scene();
    const refused = await s.create({ host: "203.0.113.5", authMode: "ip" });
    expect(refused).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });
    expect(await s.count(s.a)).toBe(0);
    expect(panel.voice.requests.some((request) => JSON.stringify(request).includes(s.a))).toBe(false);

    const saved = await s.create({ host: "203.0.113.5", authMode: "ip", confirmOverlap: true });
    expect(saved.status).toBe(200);
    expect(await s.count(s.a)).toBe(1);
  });

  it("T1: moving a line into B's range requires confirmation and saves nothing before confirmation", async () => {
    const s = await scene();
    const mine = await s.create({ host: "198.51.100.9", authMode: "ip" });
    expect(mine.status).toBe(200);
    const id = (mine.data as { id: string }).id;
    const host = async (): Promise<string | undefined> =>
      (await withSystem(panel.app, (q) => q.one<{ host: string }>("select host from trunks where id = $1", [id])))?.host;

    const refused = await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { host: "203.0.113.6" } });
    expect(refused).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });
    expect(await host()).toBe("198.51.100.9");
    // Extra addresses count because they go into the `identify` for a IP trunk.
    const byExtra = await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { matchExtra: ["203.0.113.0/30"] } });
    expect(byExtra).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });

    const saved = await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { host: "203.0.113.6", confirmOverlap: true } });
    expect(saved.status).toBe(200);
    expect(await host()).toBe("203.0.113.6");
  });

  it("T2: the same range within one organization is treated as repeated configuration and needs no confirmation", async () => {
    const s = await scene();
    const again = await call(createTrunk, { method: "POST", cookie: s.personB.cookie, body: { name: "Outra da B", host: "203.0.113.5", authMode: "ip" } });
    expect(again.status).toBe(200);
  });

  it("T2: installations with one organization never ask for confirmation", async () => {
    const only = await createOrganization(panel.app, `Sozinha ${randomUUID().slice(0, 8)}`);
    const person = await createUser(panel.app, only, "owner");
    for (const host of ["203.0.113.0/29", "203.0.113.5", "203.0.113.0/24"]) {
      expect((await call(createTrunk, { method: "POST", cookie: person.cookie, body: { name: host, host, authMode: "ip" } })).status).toBe(200);
    }
  });

  it("T3: A's registration line also requires confirmation when its server falls in B's range, because B's IP line matches", async () => {
    const s = await scene();
    const body = { host: "203.0.113.5", authMode: "register", username: "conta100", password: "segredo" };
    expect(await s.create(body)).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });
    expect(await s.count(s.a)).toBe(0);
    expect((await s.create({ ...body, confirmOverlap: true })).status).toBe(200);
  });

  it("A's registration line with a server hostname or extras in B's range requires no confirmation because it is outside `identify`", async () => {
    const s = await scene();
    expect((await s.create({ host: "sip.operadora.example", authMode: "register", username: "conta100", password: "segredo" })).status).toBe(200);
    expect((await s.create({ host: "198.51.100.40", authMode: "register", username: "conta101", password: "segredo", matchExtra: ["203.0.113.4"] })).status).toBe(200);
  });

  it("T4: the 409 omits the ID, name, address, and organization of B's line", async () => {
    const s = await scene();
    const refused = await s.create({ host: "203.0.113.5", authMode: "ip" });
    expect(refused.status).toBe(409);
    for (const secret of [s.bTrunk, s.b, B_NAME, B_LINE, B_RANGE, "203.0.113.0", "Organização B"]) expect(refused.text).not.toContain(secret);
    expect(JSON.parse(refused.text)).toEqual({
      ok: false,
      error: {
        code: "trunk_overlap_unconfirmed",
        message:
          "Another organization of this installation has a line in a range that overlaps this one. If you save, the lines recognized by IP of both stop receiving calls until one of them changes its address.",
      },
    });
  });

  it("T4: the panel displays fixed wording with no name or address placeholder", () => {
    for (const t of [ptBRLine, enLine, esLine]) {
      for (const text of [t.overlapWarning, t.overlapSave, t.overlapBack]) expect(text).not.toMatch(/[{}]/);
    }
    expect(ptBRLine.overlapWarning).toBe(
      "Existe uma linha de outra organização desta instalação numa faixa que cruza esta. Se você salvar, as linhas por IP das duas param de receber chamadas, até uma delas mudar o endereço.",
    );
  });

  it("T6: changing only the name, number, or filter of a line already in a mixed group needs no confirmation", async () => {
    const s = await scene();
    const mine = await s.create({ host: "203.0.113.5", authMode: "ip", confirmOverlap: true });
    const id = (mine.data as { id: string }).id;
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { name: "Novo nome" } })).status).toBe(200);
    // The form sends the whole line back. Unchanged addresses do not prompt.
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { name: "Outro", host: "203.0.113.5", authMode: "ip", matchExtra: [] } })).status).toBe(200);
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personB.cookie, params: { id: s.bTrunk }, body: { name: "Renomeada" } })).status).toBe(200);
    // The inbound filter route does not change addresses and never prompts.
    const reg = await s.create({ host: "203.0.113.6", authMode: "register", username: "conta100", password: "segredo", confirmOverlap: true });
    const filter = await call(switchTrunkFilter, { method: "PATCH", cookie: s.personA.cookie, params: { id: (reg.data as { id: string }).id }, body: { enabled: false } });
    expect(filter.status).toBe(200);
  });

  it("Moving an already disabled line within its mixed group needs no confirmation because no additional line is disabled", async () => {
    const s = await scene();
    const mine = await s.create({ host: "203.0.113.5", authMode: "ip", confirmOverlap: true });
    const id = (mine.data as { id: string }).id;
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { host: "203.0.113.4" } })).status).toBe(200);
    // Leaving the range does not prompt either.
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { host: "198.51.100.9" } })).status).toBe(200);
  });
});

const accountOf = async (userId: string): Promise<string> =>
  (await withSystem(panel.app, (q) => q.one<{ id: string }>("select account_id as id from users where id = $1", [userId])))?.id ?? "";
/** Full `trunk_overlap_refused` event rows for the organization as stored in the database. */
const refusedEvents = (organizationId: string) =>
  withSystem(panel.app, (q) =>
    q.many<{ row: Record<string, unknown> }>("select to_jsonb(e) as row from installation_events e where kind = 'trunk_overlap_refused' and organization_id = $1 order by id", [
      organizationId,
    ]),
  );

/** Full `trunk_overlap_confirmed` event rows for the organization as stored in the database. */
const confirmedEvents = (organizationId: string) =>
  withSystem(panel.app, (q) =>
    q.many<{ row: Record<string, unknown> }>("select to_jsonb(e) as row from installation_events e where kind = 'trunk_overlap_confirmed' and organization_id = $1 order by id", [
      organizationId,
    ]),
  );

describe("Range check auditing and rate limiting", () => {
  it("T7: one 409 records exactly 1 event with the attempting organization and account and no details from the other organization", async () => {
    const s = await scene();
    const tried = "203.0.113.5";
    expect(await s.create({ host: tried, authMode: "ip" })).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });
    expect(await s.count(s.a)).toBe(0);
    const events = await refusedEvents(s.a);
    expect(events).toHaveLength(1);
    const row = events[0]?.row ?? {};
    expect(row).toMatchObject({ kind: "trunk_overlap_refused", organization_id: s.a, actor_account_id: await accountOf(s.personA.id), payload: {} });
    const text = JSON.stringify(row);
    for (const secret of [s.bTrunk, s.b, B_NAME, B_LINE, B_RANGE, "203.0.113", tried, "Organização B", await accountOf(s.personB.id)]) expect(text).not.toContain(secret);
    // No event was created for B.
    expect(await refusedEvents(s.b)).toEqual([]);
  });

  it("T8: installation administrators see the event in the installation audit. An account for A alone gets 403", async () => {
    const s = await scene();
    expect((await s.create({ host: "203.0.113.5", authMode: "ip" })).status).toBe(409);
    const admin = await createUser(panel.app, await createOrganization(panel.app, `Instalação ${randomUUID().slice(0, 8)}`), "owner");
    await withSystem(panel.app, async (q) => q.exec("update accounts set installation_admin_at = $2 where id = $1", [await accountOf(admin.id), NOW]));
    const listed = await call(installationEvents, { cookie: admin.cookie });
    expect(listed.status).toBe(200);
    const mine = (listed.data as Array<{ kind: string; organizationId: string | null }>).filter((event) => event.kind === "trunk_overlap_refused" && event.organizationId === s.a);
    expect(mine).toHaveLength(1);
    expect((await call(installationEvents, { cookie: s.personA.cookie })).status).toBe(403);
  });

  it("T9: A's range check number 11 within the minute returns 429 without saving or creating an event. Checks resume after 60 s", async () => {
    const s = await scene();
    // Checks returning "não" consume an attempt as well: 9 that save and 1 that refuses.
    for (let index = 1; index < TRUNK_OVERLAP_CHECKS_PER_MINUTE; index += 1) {
      expect((await s.create({ name: `Livre ${index}`, host: `198.51.100.${index}`, authMode: "ip" })).status).toBe(200);
    }
    expect((await s.create({ host: "203.0.113.5", authMode: "ip" })).status).toBe(409);
    const before = await s.count(s.a);
    expect(before).toBe(TRUNK_OVERLAP_CHECKS_PER_MINUTE - 1);
    expect(await refusedEvents(s.a)).toHaveLength(1);

    const limited = await s.create({ host: "203.0.113.5", authMode: "ip" });
    expect(JSON.parse(limited.text)).toEqual({ ok: false, error: { code: "too_many_attempts", message: "Too many attempts. Wait a minute and try again." } });
    expect(limited.status).toBe(429);
    // Once the cap is reached, even a request that could save does not run its check.
    expect((await s.create({ name: "Livre 99", host: "198.51.100.99", authMode: "ip" })).status).toBe(429);
    expect(await s.count(s.a)).toBe(before);
    expect(await refusedEvents(s.a)).toHaveLength(1);

    panel.clock.at = new Date(NOW.getTime() + 60_000);
    expect(await s.create({ host: "203.0.113.5", authMode: "ip" })).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });
    expect(await refusedEvents(s.a)).toHaveLength(2);
  });

  it("T10: A reaching its cap leaves B free to check in the same minute", async () => {
    const s = await scene();
    // A has a IP trunk. Its confirmation also counts toward the limit, which is now reached.
    expect((await s.create({ host: "198.51.100.7", authMode: "ip", confirmOverlap: true })).status).toBe(200);
    for (let index = 1; index < TRUNK_OVERLAP_CHECKS_PER_MINUTE; index += 1) expect((await s.create({ host: "203.0.113.5", authMode: "ip" })).status).toBe(409);
    expect((await s.create({ host: "203.0.113.5", authMode: "ip" })).status).toBe(429);
    // B is in A's trunk range and gets the prompt.
    const fromB = await call(createTrunk, { method: "POST", cookie: s.personB.cookie, body: { name: "Outra da B", host: "198.51.100.7", authMode: "ip" } });
    expect(fromB).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });
    expect(await refusedEvents(s.b)).toHaveLength(1);
  });

  it("T11: confirmation uses an attempt too. When A reaches the cap, confirmation returns 429 without a save or an event, while a rename succeeds", async () => {
    const s = await scene();
    const mine = await s.create({ host: "198.51.100.9", authMode: "ip" });
    expect(mine.status).toBe(200);
    const id = (mine.data as { id: string }).id;
    for (let index = 1; index < TRUNK_OVERLAP_CHECKS_PER_MINUTE; index += 1) expect((await s.create({ host: "203.0.113.5", authMode: "ip" })).status).toBe(409);
    expect((await s.create({ host: "203.0.113.5", authMode: "ip" })).status).toBe(429);
    const refused = (await refusedEvents(s.a)).length;

    const limited = await s.create({ host: "203.0.113.5", authMode: "ip", confirmOverlap: true });
    expect(limited).toMatchObject({ status: 429, code: "too_many_attempts" });
    expect(await s.count(s.a)).toBe(1);
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { host: "203.0.113.2", confirmOverlap: true } })).status).toBe(429);
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { name: "Novo nome" } })).status).toBe(200);
    expect(await refusedEvents(s.a)).toHaveLength(refused);
    expect(await confirmedEvents(s.a)).toEqual([]);

    panel.clock.at = new Date(NOW.getTime() + 60 * 1000);
    expect((await s.create({ host: "203.0.113.5", authMode: "ip", confirmOverlap: true })).status).toBe(200);
  });

  it("T12: confirmation that disables another organization's line records 1 event with the saving organization and account and no details about the other organization", async () => {
    const s = await scene();
    const tried = "203.0.113.5";
    const saved = await s.create({ host: tried, authMode: "ip", confirmOverlap: true });
    expect(saved.status).toBe(200);
    const events = await confirmedEvents(s.a);
    expect(events).toHaveLength(1);
    const row = events[0]?.row ?? {};
    expect(row).toMatchObject({ kind: "trunk_overlap_confirmed", organization_id: s.a, actor_account_id: await accountOf(s.personA.id), payload: {} });
    const text = JSON.stringify(row);
    for (const secret of [s.bTrunk, s.b, B_NAME, B_LINE, B_RANGE, "203.0.113", tried, "Organização B", await accountOf(s.personB.id)]) expect(text).not.toContain(secret);
    expect(await confirmedEvents(s.b)).toEqual([]);
    // A confirmed edit that moves another trunk into the range also saves.
    const other = await s.create({ host: "198.51.100.9", authMode: "ip" });
    const id = (other.data as { id: string }).id;
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { host: "203.0.113.6", confirmOverlap: true } })).status).toBe(200);
    expect(await confirmedEvents(s.a)).toHaveLength(2);
    // The installation admin can see the event.
    const admin = await createUser(panel.app, await createOrganization(panel.app, `Instalação ${randomUUID().slice(0, 8)}`), "owner");
    await withSystem(panel.app, async (q) => q.exec("update accounts set installation_admin_at = $2 where id = $1", [await accountOf(admin.id), NOW]));
    const listed = await call(installationEvents, { cookie: admin.cookie });
    const shown = (listed.data as Array<{ kind: string; organizationId: string | null }>).filter((event) => event.kind === "trunk_overlap_confirmed" && event.organizationId === s.a);
    expect(shown).toHaveLength(2);
  });

  it("T13: confirmation that disables no line records no event. The panel confirms only after a warning, and the route checks independently", async () => {
    const s = await scene();
    expect((await s.create({ host: "198.51.100.7", authMode: "ip", confirmOverlap: true })).status).toBe(200);
    expect((await s.create({ host: "203.0.113.5", authMode: "ip", confirmOverlap: false })).status).toBe(409);
    expect(await confirmedEvents(s.a)).toEqual([]);
  });

  it("T14: a confirmed edit rejected by another rule records no event. Moving a registration line without a new password returns 400", async () => {
    const s = await scene();
    const mine = await s.create({ host: "198.51.100.9", authMode: "register", username: "conta100", password: "segredo" });
    expect(mine.status).toBe(200);
    const id = (mine.data as { id: string }).id;
    const refused = await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { host: "203.0.113.5", confirmOverlap: true } });
    expect(refused).toMatchObject({ status: 400, code: "password_required" });
    expect((await withSystem(panel.app, (q) => q.one<{ host: string }>("select host from trunks where id = $1", [id])))?.host).toBe("198.51.100.9");
    expect(await confirmedEvents(s.a)).toEqual([]);
    // A new password lets the line save and records the event.
    const saved = await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { host: "203.0.113.5", password: "nova", confirmOverlap: true } });
    expect(saved.status).toBe(200);
    expect(await confirmedEvents(s.a)).toHaveLength(1);
  });
});

/**
 * A's line is not yet in the group because the voice process omits it from the file. Saving it before B's IP
 * trunk prompts nobody because it does not take another line offline.
 */
async function dormantScene(dormant: Record<string, unknown>) {
  const a = await createOrganization(panel.app, `Organização A ${randomUUID().slice(0, 8)}`);
  const personA = await createUser(panel.app, a, "owner");
  const mine = await call(createTrunk, { method: "POST", cookie: personA.cookie, body: { name: "Linha da A", ...dormant } });
  expect(mine.status).toBe(200);
  const id = (mine.data as { id: string }).id;
  const b = await createOrganization(panel.app, B_NAME);
  const personB = await createUser(panel.app, b, "owner");
  // A's dormant trunk does not take B's offline, so B saves without confirmation.
  const created = await call(createTrunk, { method: "POST", cookie: personB.cookie, body: { name: B_LINE, host: B_RANGE, authMode: "ip" } });
  expect(created.status).toBe(200);
  const edit = (body: Record<string, unknown>) => call(patchTrunk, { method: "PATCH", cookie: personA.cookie, params: { id }, body });
  return { a, b, personA, personB, id, edit };
}

const REGISTER = { host: "203.0.113.5", authMode: "register" };

describe("An edit that makes a line eligible for grouping runs the range check", () => {
  // Each case supplies A's dormant line and an edit that adds it to the group without changing the address.
  const cases: Array<{ name: string; dormant: Record<string, unknown>; wake: Record<string, unknown>; setup?: (id: string) => Promise<void> }> = [
    { name: "a senha da linha por registro sem senha", dormant: { ...REGISTER, username: "conta100" }, wake: { password: "segredo" } },
    { name: "o usuário da linha por registro sem usuário", dormant: { ...REGISTER, password: "segredo" }, wake: { username: "conta100", password: "segredo" } },
    { name: "o usuário que o arquivo não aceita", dormant: { ...REGISTER, username: "joão", password: "segredo" }, wake: { username: "joao", password: "segredo" } },
    { name: "a senha que começa com '>'", dormant: { ...REGISTER, username: "conta100", password: ">segredo" }, wake: { password: "segredo" } },
    { name: "a senha com espaço na borda", dormant: { ...REGISTER, username: "conta100", password: "segredo " }, wake: { password: "segredo" } },
    { name: "o destino de saída que é um bloco", dormant: { host: "203.0.113.5", authMode: "ip", outboundHost: "198.51.100.0/30" }, wake: { outboundHost: null } },
    {
      name: "a senha gravada que não dá para ler",
      dormant: { ...REGISTER, username: "conta100", password: "segredo" },
      wake: { password: "segredo" },
      // Voice omits a trunk when its password cannot be decrypted (`planTrunks`).
      setup: (id) => withSystem(panel.app, (q) => q.exec("update trunks set secret_enc = 'v1:lixo' where id = $1", [id])).then(() => undefined),
    },
  ];

  for (const { name, dormant, wake, setup } of cases) {
    it(`T15: ${name} returns 409 and records 1 refusal event without confirmation. With confirmation, it saves and records 1 confirmation event`, async () => {
      if (setup) {
        // The first trunk starts valid and becomes unreadable only after B's line was saved without a
        // warning.
        const s = await dormantScene({ ...dormant, host: "198.51.100.9" });
        await setup(s.id);
        await withSystem(panel.app, (q) => q.exec("update trunks set host = '203.0.113.5' where id = $1", [s.id]));
        await expectWakeConfers(s, wake);
        return;
      }
      await expectWakeConfers(await dormantScene(dormant), wake);
    });
  }

  async function expectWakeConfers(s: Awaited<ReturnType<typeof dormantScene>>, wake: Record<string, unknown>) {
    const before = (await withSystem(panel.app, (q) => q.one<{ row: unknown }>("select to_jsonb(t) - 'updated_at' as row from trunks t where id = $1", [s.id])))?.row;
    const refused = await s.edit(wake);
    expect(refused).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });
    expect((await withSystem(panel.app, (q) => q.one<{ row: unknown }>("select to_jsonb(t) - 'updated_at' as row from trunks t where id = $1", [s.id])))?.row).toEqual(before);
    expect(await refusedEvents(s.a)).toHaveLength(1);
    expect((await s.edit({ ...wake, confirmOverlap: true })).status).toBe(200);
    expect(await confirmedEvents(s.a)).toHaveLength(1);
    expect(await refusedEvents(s.b)).toEqual([]);
  }

  it("T16: moving a line that remains dormant skips the check and consumes no attempt", async () => {
    const s = await dormantScene({ ...REGISTER, username: "conta100" });
    for (let index = 0; index < TRUNK_OVERLAP_CHECKS_PER_MINUTE + 2; index += 1) {
      expect((await s.edit({ host: `203.0.113.${index % 2 === 0 ? 6 : 5}` })).status).toBe(200);
    }
    expect(await refusedEvents(s.a)).toEqual([]);
  });

  it("T16: a line leaving the group skips the check because removing one line cannot disable another", async () => {
    const s = await scene();
    const mine = await s.create({ host: "203.0.113.5", authMode: "ip", confirmOverlap: true });
    const id = (mine.data as { id: string }).id;
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { outboundHost: "198.51.100.0/30" } })).status).toBe(200);
    expect(await refusedEvents(s.a)).toEqual([]);
  });

  it("T18: creating a line in B's range needs no confirmation while it is outside the group, then asks when an edit makes it join", async () => {
    const s = await scene();
    const mine = await s.create({ ...REGISTER, username: "conta100" });
    expect(mine.status).toBe(200);
    expect(await refusedEvents(s.a)).toEqual([]);
    const id = (mine.data as { id: string }).id;
    expect(await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { password: "segredo" } })).toMatchObject({
      status: 409,
      code: "trunk_overlap_unconfirmed",
    });
  });

  it("T17: a line from an organization pending deletion is excluded, as it already is in the voice process", async () => {
    const c = await createOrganization(panel.app, `Organização C ${randomUUID().slice(0, 8)}`);
    const personC = await createUser(panel.app, c, "owner");
    expect((await call(createTrunk, { method: "POST", cookie: personC.cookie, body: { name: "Linha da C", host: "203.0.113.5", authMode: "ip" } })).status).toBe(200);
    await withSystem(panel.app, (q) => q.exec("update organizations set deleting_at = $2 where id = $1", [c, NOW]));
    // With C outside the group, B's trunk is up until A's registration trunk takes it offline.
    const s = await scene();
    const body = { host: "203.0.113.6", authMode: "register", username: "conta100", password: "segredo" };
    expect(await s.create(body)).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });
  });
});

/** Full `trunk_overlap_many_checks` event rows for the organization as stored in the database. */
const manyChecksEvents = (organizationId: string) =>
  withSystem(panel.app, (q) =>
    q.many<{ row: Record<string, unknown> }>("select to_jsonb(e) as row from installation_events e where kind = 'trunk_overlap_many_checks' and organization_id = $1 order by id", [
      organizationId,
    ]),
  );

const DAY = 24 * 60 * 60 * 1000;

describe("An organization running many range checks in one day appears in the audit", () => {
  /**
   * Run `n` checks returning "não" (IP lines outside all other organizations' ranges) on day `day` after
   * `NOW`. Start one minute after the fixture created B's trunk, then move the clock a minute every
   * `TRUNK_OVERLAP_CHECKS_PER_MINUTE` so the per-minute limiter does not return 429.
   */
  function checker(cookie: string, prefix: string) {
    let done = 0;
    return async (n: number, day = 0): Promise<void> => {
      for (let index = 0; index < n; index += 1) {
        panel.clock.at = new Date(NOW.getTime() + day * DAY + (1 + Math.floor(done / TRUNK_OVERLAP_CHECKS_PER_MINUTE)) * 60_000);
        const octet = (done % 250) + 1;
        const answer = await call(createTrunk, { method: "POST", cookie, body: { name: `Livre ${prefix} ${done}`, host: `${prefix}.${octet}`, authMode: "ip" } });
        // The response is unchanged because the operator does not see the audit count.
        expect(answer.status).toBe(200);
        done += 1;
      }
    };
  }

  it(`T19: ${TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT} "não" checks record nothing. The next records 1 event with just the organization and requester, and later checks record no duplicate`, async () => {
    const s = await scene();
    const check = checker(s.personA.cookie, "198.51.100");
    await check(TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT);
    expect(await manyChecksEvents(s.a)).toEqual([]);

    await check(1);
    const events = await manyChecksEvents(s.a);
    expect(events).toHaveLength(1);
    const row = events[0]?.row ?? {};
    expect(row).toMatchObject({ kind: "trunk_overlap_many_checks", organization_id: s.a, actor_account_id: await accountOf(s.personA.id), payload: {} });
    const text = JSON.stringify(row);
    for (const secret of [s.bTrunk, s.b, B_NAME, B_LINE, B_RANGE, "203.0.113", "198.51.100", "Organização B", await accountOf(s.personB.id)]) expect(text).not.toContain(secret);

    await check(1);
    expect(await manyChecksEvents(s.a)).toHaveLength(1);
    expect(await manyChecksEvents(s.b)).toEqual([]);

    // The installation admin can see the event.
    const admin = await createUser(panel.app, await createOrganization(panel.app, `Instalação ${randomUUID().slice(0, 8)}`), "owner");
    await withSystem(panel.app, async (q) => q.exec("update accounts set installation_admin_at = $2 where id = $1", [await accountOf(admin.id), NOW]));
    const listed = await call(installationEvents, { cookie: admin.cookie });
    const shown = (listed.data as Array<{ kind: string; organizationId: string | null }>).filter((event) => event.kind === "trunk_overlap_many_checks" && event.organizationId === s.a);
    expect(shown).toHaveLength(1);
  });

  it("T20: the counter resets the next day (UTC), and crossing the threshold records one more event", async () => {
    const s = await scene();
    const check = checker(s.personA.cookie, "198.51.100");
    await check(TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT + 2);
    expect(await manyChecksEvents(s.a)).toHaveLength(1);

    const nextDay = checker(s.personA.cookie, "192.0.2");
    await nextDay(TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT, 1);
    expect(await manyChecksEvents(s.a)).toHaveLength(1);
    await nextDay(1, 1);
    expect(await manyChecksEvents(s.a)).toHaveLength(2);
    await nextDay(1, 1);
    expect(await manyChecksEvents(s.a)).toHaveLength(2);
  });

  it("T21: each organization has its own counter", async () => {
    const s = await scene();
    await checker(s.personA.cookie, "198.51.100")(TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT + 1);
    expect(await manyChecksEvents(s.a)).toHaveLength(1);

    // Creating B's fixture line already used one daily check.
    const fromB = checker(s.personB.cookie, "192.0.2");
    await fromB(TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT - 1);
    expect(await manyChecksEvents(s.b)).toEqual([]);
    await fromB(1);
    const events = await manyChecksEvents(s.b);
    expect(events).toHaveLength(1);
    expect(events[0]?.row).toMatchObject({ organization_id: s.b, actor_account_id: await accountOf(s.personB.id) });
    expect(await manyChecksEvents(s.a)).toHaveLength(1);
  });

  it("T22: the audit message includes the count and names only the requester and organization in all three languages", () => {
    for (const t of [ptBRInstallation, enInstallation, esInstallation]) {
      const text = t.audit.kinds.trunk_overlap_many_checks;
      expect(text).toContain(String(TRUNK_OVERLAP_CHECKS_BEFORE_AUDIT));
      expect(text.match(/\{[a-zA-Z]+\}/g)?.sort()).toEqual(["{org}", "{who}"]);
    }
    expect(ptBRInstallation.audit.kinds.trunk_overlap_many_checks).toBe("{who} conferiu faixas de linha em {org} mais de 20 vezes no dia.");
    expect(enInstallation.audit.kinds.trunk_overlap_many_checks).toBe("{who} checked line ranges in {org} more than 20 times in one day.");
    expect(esInstallation.audit.kinds.trunk_overlap_many_checks).toBe("{who} comprobó rangos de línea en {org} más de 20 veces en el día.");
  });
});

describe("Daily range check cap", () => {
  const DAILY = { code: "trunk_overlap_daily_limit", message: `This organization reached the limit of ${TRUNK_OVERLAP_CHECKS_PER_DAY} line range checks in the day (UTC). Try again the next day.` };

  /**
   * Run checks for this person on day `day` after `NOW`, with a body built by `body`. Start one minute after
   * creating B's fixture line and advance the clock one minute each `TRUNK_OVERLAP_CHECKS_PER_MINUTE` so the
   * per-minute limiter does not return 429. Return each check result.
   */
  function counter(cookie: string) {
    let done = 0;
    return async (body: (index: number) => Record<string, unknown>, day = 0) => {
      panel.clock.at = new Date(NOW.getTime() + day * DAY + (1 + Math.floor(done / TRUNK_OVERLAP_CHECKS_PER_MINUTE)) * 60_000);
      done += 1;
      return call(createTrunk, { method: "POST", cookie, body: { name: `Linha ${done}`, authMode: "ip", ...body(done) } });
    };
  }
  const free = (prefix: string) => (index: number) => ({ host: `${prefix}.${(index % 250) + 1}` });
  const inB = () => ({ host: "203.0.113.5" });

  it(`T23: the day's check number ${TRUNK_OVERLAP_CHECKS_PER_DAY} succeeds with "sim" and "não" counted. The next returns 429 without checking, saving, or logging an event`, async () => {
    const s = await scene();
    const check = counter(s.personA.cookie);
    // One check returns "sim" (409) and the others return "não" (200).
    expect((await check(inB)).status).toBe(409);
    for (let index = 2; index <= TRUNK_OVERLAP_CHECKS_PER_DAY; index += 1) expect([index, (await check(free("198.51.100"))).status]).toEqual([index, 200]);
    const saved = await s.count(s.a);
    expect(saved).toBe(TRUNK_OVERLAP_CHECKS_PER_DAY - 1);
    expect(await refusedEvents(s.a)).toHaveLength(1);

    const limited = await check(free("198.51.100"));
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.text)).toEqual({ ok: false, error: DAILY });
    // Both a request that would prompt and one already confirmed are blocked without an event.
    expect(await check(inB)).toMatchObject({ status: 429, code: DAILY.code });
    expect(await check(() => ({ ...inB(), confirmOverlap: true }))).toMatchObject({ status: 429, code: DAILY.code });
    expect(await s.count(s.a)).toBe(saved);
    expect(await refusedEvents(s.a)).toHaveLength(1);
    expect(await confirmedEvents(s.a)).toEqual([]);
  });

  it("T24: a rename that needs no check still saves after the organization reaches its cap", async () => {
    const s = await scene();
    const check = counter(s.personA.cookie);
    const first = await check(free("198.51.100"));
    const id = (first.data as { id: string }).id;
    for (let index = 2; index <= TRUNK_OVERLAP_CHECKS_PER_DAY; index += 1) await check(free("198.51.100"));
    expect((await check(free("198.51.100"))).status).toBe(429);
    expect((await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { name: "Novo nome" } })).status).toBe(200);
    expect(await call(patchTrunk, { method: "PATCH", cookie: s.personA.cookie, params: { id }, body: { host: "198.51.100.251" } })).toMatchObject({ status: 429, code: DAILY.code });
  });

  it("T25: the counter resets the next day (UTC). Again, 60 succeed and the next gets 429", async () => {
    const s = await scene();
    const check = counter(s.personA.cookie);
    for (let index = 1; index <= TRUNK_OVERLAP_CHECKS_PER_DAY; index += 1) await check(free("198.51.100"));
    expect((await check(free("198.51.100"))).status).toBe(429);

    const nextDay = counter(s.personA.cookie);
    expect(await nextDay(inB, 1)).toMatchObject({ status: 409, code: "trunk_overlap_unconfirmed" });
    for (let index = 2; index <= TRUNK_OVERLAP_CHECKS_PER_DAY; index += 1) expect([index, (await nextDay(free("192.0.2"), 1)).status]).toEqual([index, 200]);
    expect(await nextDay(free("192.0.2"), 1)).toMatchObject({ status: 429, code: DAILY.code });
  });

  it("T26: each organization's cap is independent", async () => {
    const s = await scene();
    const fromA = counter(s.personA.cookie);
    for (let index = 1; index <= TRUNK_OVERLAP_CHECKS_PER_DAY; index += 1) await fromA(free("198.51.100"));
    expect((await fromA(free("198.51.100"))).status).toBe(429);

    // Creating B's fixture line used a daily check, leaving 59.
    const fromB = counter(s.personB.cookie);
    for (let index = 2; index <= TRUNK_OVERLAP_CHECKS_PER_DAY; index += 1) expect([index, (await fromB(free("192.0.2"))).status]).toEqual([index, 200]);
    expect(await fromB(free("192.0.2"))).toMatchObject({ status: 429, code: DAILY.code });
    expect(await fromA(free("198.51.100"))).toMatchObject({ status: 429, code: DAILY.code });
  });

  it("T27: the panel message includes the cap and \"no dia\" in all three languages", () => {
    expect(ptBRLine.overlapDailyLimit).toBe("Esta organização chegou ao limite de 60 conferências de faixa no dia. Nada foi salvo. Tente de novo no dia seguinte (UTC).");
    expect(enLine.overlapDailyLimit).toBe("This organization reached the limit of 60 line range checks in the day. Nothing was saved. Try again the next day (UTC).");
    expect(esLine.overlapDailyLimit).toBe("Esta organización llegó al límite de 60 comprobaciones de rango en el día. No se guardó nada. Intenta de nuevo al día siguiente (UTC).");
    for (const t of [ptBRLine, enLine, esLine]) {
      expect(t.overlapDailyLimit).toContain(String(TRUNK_OVERLAP_CHECKS_PER_DAY));
      expect(t.overlapDailyLimit).not.toMatch(/hoje|today|hoy/i);
    }
  });
});
