import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../test/helpers";
import { createDb } from "./db";
import { runMigrations } from "./migrate";
import type { Db } from "./types";

const REAL_MIGRATIONS = path.resolve(import.meta.dirname, "../../../db/migrations");

// Create a dedicated database for each test. The runner changes `schema_migrations` and example tables,
// which must stay out of the schema used by other files.
const { app, owner } = openTestDbs();
let db: Db;
let dbName: string;
let dir: string;

beforeAll(() => app.close());
afterAll(() => owner.close());

beforeEach(async () => {
  dbName = `migrate_${randomUUID().replaceAll("-", "")}`;
  await owner.pool.query(`create database ${dbName}`);
  const url = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
  url.pathname = `/${dbName}`;
  db = createDb(url.toString());
  dir = await mkdtemp(path.join(tmpdir(), "deskvoice-migrations-"));
});

afterEach(async () => {
  await db.close();
  await owner.pool.query(`drop database ${dbName} with (force)`);
  await rm(dir, { recursive: true });
});

const write = (name: string, sql: string): Promise<void> => writeFile(path.join(dir, name), sql);
const applied = async (): Promise<string[]> =>
  (await db.pool.query<{ name: string }>("select name from schema_migrations order by name")).rows.map((row) => row.name);

describe("runMigrations", () => {
  it("applies in name order and is a no-op the second time", async () => {
    await write("20260102T000000_second.sql", "insert into first_table values (2);");
    await write("20260101T000000_first.sql", "create table first_table (n int); insert into first_table values (1);");

    expect(await runMigrations(db, dir)).toEqual(["20260101T000000_first.sql", "20260102T000000_second.sql"]);
    expect(await runMigrations(db, dir)).toEqual([]);

    expect((await db.pool.query("select n from first_table order by n")).rows).toEqual([{ n: 1 }, { n: 2 }]);
    const ledger = await db.pool.query<{ name: string; sha256: string; applied_at: Date }>("select * from schema_migrations order by name");
    expect(ledger.rows.map((row) => row.name)).toEqual(["20260101T000000_first.sql", "20260102T000000_second.sql"]);
    expect(ledger.rows[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ledger.rows[0]?.applied_at).toBeInstanceOf(Date);
  });

  it("applies only what is new", async () => {
    await write("20260101T000000_first.sql", "create table a (n int);");
    await runMigrations(db, dir);
    await write("20260103T000000_third.sql", "create table c (n int);");
    expect(await runMigrations(db, dir)).toEqual(["20260103T000000_third.sql"]);
  });

  it("refuses a file that changed after it was applied, naming it", async () => {
    await write("20260101T000000_first.sql", "create table a (n int);");
    await runMigrations(db, dir);
    await write("20260101T000000_first.sql", "create table a (n int, extra text);");
    await write("20260102T000000_second.sql", "create table b (n int);");

    await expect(runMigrations(db, dir)).rejects.toThrow(/20260101T000000_first\.sql.*changed after/);
    expect(await applied()).toEqual(["20260101T000000_first.sql"]);
  });

  it.each(["0001_initial.sql", "20260101_first.sql", "20260101T000000-first.sql", "20260101T000000_First.sql", "20260101T000000_first.sql.bak", "notes.md"])(
    "refuses the file name %s before applying anything",
    async (name) => {
      await write("20250101T000000_valid.sql", "create table a (n int);");
      await write(name, "select 1;");
      await expect(runMigrations(db, dir)).rejects.toThrow(new RegExp(`${name.replaceAll(".", "\\.")}.*AAAAMMDDTHHMMSS_slug\\.sql`));
      expect((await db.pool.query("select to_regclass('a') as a, to_regclass('schema_migrations') as ledger")).rows).toEqual([{ a: null, ledger: null }]);
    },
  );

  it("rolls back a failing file whole and keeps the ones before it", async () => {
    await write("20260101T000000_first.sql", "create table a (n int);");
    await write("20260102T000000_broken.sql", "create table b (n int); select * from table_that_does_not_exist;");

    await expect(runMigrations(db, dir)).rejects.toThrow(/20260102T000000_broken\.sql/);
    expect(await applied()).toEqual(["20260101T000000_first.sql"]);
    expect((await db.pool.query("select to_regclass('b') as b")).rows).toEqual([{ b: null }]);
  });

  it("applies once when two processes start together", async () => {
    await write("20260101T000000_first.sql", "create table a (n int);");
    const results = await Promise.all([runMigrations(db, dir), runMigrations(db, dir)]);
    expect(results.flat()).toEqual(["20260101T000000_first.sql"]);
  });

  it("installs the real schema on an empty database, and again without changing anything", async () => {
    const first = await runMigrations(db, REAL_MIGRATIONS);
    expect(first).toContain("20261110T230000_foundation.sql");
    expect(await runMigrations(db, REAL_MIGRATIONS)).toEqual([]);
    expect(await applied()).toEqual(first);
  });

  it("changes future agent and menu defaults to English without rewriting existing languages", async () => {
    const migration = (await readdir(REAL_MIGRATIONS)).find((name) => name.endsWith("_english_language_defaults.sql"));
    if (!migration) throw new Error("English language defaults migration is missing");
    for (const name of await readdir(REAL_MIGRATIONS)) {
      if (name < migration) await copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
    }
    await runMigrations(db, dir);
    const organization = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('Language defaults') returning id")).rows[0];
    if (!organization) throw new Error("Organization insert failed");
    const addAgent = (name: string) => db.pool.query("insert into agents (organization_id, name, engine) values ($1, $2, 'simulated')", [organization.id, name]);
    const addMenu = (name: string) => db.pool.query("insert into ivr_menus (organization_id, name, created_at, updated_at) values ($1, $2, now(), now())", [organization.id, name]);
    await addAgent("Before");
    await addMenu("Before");
    await db.pool.query("insert into agents (organization_id, name, engine, language) values ($1, 'Spanish', 'simulated', 'es-MX')", [organization.id]);

    await copyFile(path.join(REAL_MIGRATIONS, migration), path.join(dir, migration));
    expect(await runMigrations(db, dir)).toEqual([migration]);
    await addAgent("After");
    await addMenu("After");
    const beforeAndAfter = [{ name: "After", language: "en" }, { name: "Before", language: "pt-BR" }];
    expect((await db.pool.query("select name, language from agents order by name")).rows).toEqual([...beforeAndAfter, { name: "Spanish", language: "es-MX" }]);
    expect((await db.pool.query("select name, language from ivr_menus order by name")).rows).toEqual(beforeAndAfter);
  });

  it("restores the missing ninth digit in the stored connected number and leaves the rest intact", async () => {
    const NINTH = "20261113T190000_whatsapp_nono_digito_gravado.sql";
    for (const name of await readdir(REAL_MIGRATIONS)) if (name !== NINTH) await copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
    await runMigrations(db, dir);
    // Use one session type per organization, with three organizations for the three cases.
    const orgs = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('A'), ('B'), ('C') returning id")).rows.map((row) => row.id);
    await db.pool.query("insert into whatsapp_sessions (organization_id, session_name, phone_e164) values ($1, 'qr', '+553188887777')", [orgs[0]]);
    await db.pool.query(
      "insert into whatsapp_call_sessions (organization_id, session_name, phone_e164) values ($1, 'calls-old', '+551176543210'), ($2, 'calls-fixed', '+553132221111'), ($3, 'calls-new', '+5531988887777')",
      orgs,
    );
    await copyFile(path.join(REAL_MIGRATIONS, NINTH), path.join(dir, NINTH));
    expect(await runMigrations(db, dir)).toEqual([NINTH]);
    const phones = async (table: string) => (await db.pool.query<{ session_name: string; phone_e164: string }>(`select session_name, phone_e164 from ${table} order by session_name`)).rows;
    expect(await phones("whatsapp_sessions")).toEqual([{ session_name: "qr", phone_e164: "+5531988887777" }]);
    expect(await phones("whatsapp_call_sessions")).toEqual([
      { session_name: "calls-fixed", phone_e164: "+553132221111" },
      { session_name: "calls-new", phone_e164: "+5531988887777" },
      { session_name: "calls-old", phone_e164: "+5511976543210" },
    ]);
  });

  it("existing calls inherit the event's channel, simulated calls use the simulated channel, other calls use the line channel, and the column loses its default", async () => {
    const CHANNEL = "20261114T014000_canal_da_chamada.sql";
    for (const name of await readdir(REAL_MIGRATIONS)) if (name < CHANNEL) await copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
    await runMigrations(db, dir);
    const org = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('A') returning id")).rows[0]?.id;
    const call = async (event: object | null, row: { engine?: string; to?: string } = {}): Promise<string> => {
      const id = (
        await db.pool.query<{ id: string }>("insert into calls (organization_id, direction, status, engine, to_e164, started_at) values ($1, 'inbound', 'completed', $2, $3, now()) returning id", [
          org,
          row.engine ?? null,
          row.to ?? null,
        ])
      ).rows[0]?.id ?? "";
      if (event) await db.pool.query("insert into call_events (organization_id, call_id, at, kind, payload) values ($1, $2, now(), 'call_started', $3)", [org, id, event]);
      return id;
    };
    const whatsapp = await call({ direction: "inbound", channel: "whatsapp" });
    const web = await call({ direction: "inbound", channel: "web", userId: "u" });
    const phone = await call({ direction: "inbound" });
    const silent = await call(null);
    // The simulated call from the button had no source channel. It had a simulated engine and no dialed
    // number.
    const simulated = await call({ direction: "inbound" }, { engine: "simulated" });
    // A phone-line call using a simulated engine retains the line channel because it has a dialed number.
    const lineWithSimulatedEngine = await call({ direction: "inbound" }, { engine: "simulated", to: "+553132221100" });
    // For a browser call using a simulated engine, the event supplies its source channel.
    const webWithSimulatedEngine = await call({ direction: "inbound", channel: "web" }, { engine: "simulated" });
    await copyFile(path.join(REAL_MIGRATIONS, CHANNEL), path.join(dir, CHANNEL));
    expect(await runMigrations(db, dir)).toEqual([CHANNEL]);
    const channels = new Map((await db.pool.query<{ id: string; channel: string }>("select id, channel from calls")).rows.map((row) => [row.id, row.channel]));
    expect([whatsapp, web, phone, silent, simulated, lineWithSimulatedEngine, webWithSimulatedEngine].map((id) => channels.get(id))).toEqual([
      "whatsapp",
      "web",
      "phone",
      "phone",
      "simulated",
      "phone",
      "web",
    ]);
    // Drop the default after backfill so each caller that creates a call supplies its channel.
    await expect(db.pool.query("insert into calls (organization_id, direction, status, started_at) values ($1, 'inbound', 'completed', now())", [org])).rejects.toThrow(/channel/);
  });

  it("existing agents and new agents without the column get an empty term list, and the list rejects null", async () => {
    const VOCABULARY = "20261114T063000_vocabulario_do_agente.sql";
    for (const name of await readdir(REAL_MIGRATIONS)) if (name < VOCABULARY) await copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
    await runMigrations(db, dir);
    const org = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('A') returning id")).rows[0]?.id;
    await db.pool.query("insert into agents (organization_id, name, engine) values ($1, 'Antes', 'simulated')", [org]);
    await copyFile(path.join(REAL_MIGRATIONS, VOCABULARY), path.join(dir, VOCABULARY));
    expect(await runMigrations(db, dir)).toEqual([VOCABULARY]);
    await db.pool.query("insert into agents (organization_id, name, engine) values ($1, 'Depois', 'simulated')", [org]);
    const rows = (await db.pool.query<{ name: string; vocabulary: string[] }>("select name, vocabulary from agents order by name")).rows;
    expect(rows).toEqual([
      { name: "Antes", vocabulary: [] },
      { name: "Depois", vocabulary: [] },
    ]);
    await expect(db.pool.query("insert into agents (organization_id, name, engine, vocabulary) values ($1, 'Nulo', 'simulated', null)", [org])).rejects.toThrow(/vocabulary/);
  });

  it("existing agents and new agents without the column get normal ambience, and the column accepts only normal or noisy", async () => {
    const ENVIRONMENT = "20261114T094134_agents_listening_environment.sql";
    for (const name of await readdir(REAL_MIGRATIONS)) if (name < ENVIRONMENT) await copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
    await runMigrations(db, dir);
    const org = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('A') returning id")).rows[0]?.id;
    await db.pool.query("insert into agents (organization_id, name, engine) values ($1, 'Antes', 'simulated')", [org]);
    await copyFile(path.join(REAL_MIGRATIONS, ENVIRONMENT), path.join(dir, ENVIRONMENT));
    expect(await runMigrations(db, dir)).toEqual([ENVIRONMENT]);
    await db.pool.query("insert into agents (organization_id, name, engine) values ($1, 'Depois', 'simulated')", [org]);
    await db.pool.query("insert into agents (organization_id, name, engine, listening_environment) values ($1, 'Obra', 'simulated', 'noisy')", [org]);
    const rows = (await db.pool.query<{ name: string; listening_environment: string }>("select name, listening_environment from agents order by name")).rows;
    expect(rows).toEqual([
      { name: "Antes", listening_environment: "normal" },
      { name: "Depois", listening_environment: "normal" },
      { name: "Obra", listening_environment: "noisy" },
    ]);
    await expect(db.pool.query("insert into agents (organization_id, name, engine, listening_environment) values ($1, 'Alto', 'simulated', 'loud')", [org])).rejects.toThrow(/listening_environment/);
    await expect(db.pool.query("insert into agents (organization_id, name, engine, listening_environment) values ($1, 'Nulo', 'simulated', null)", [org])).rejects.toThrow(/listening_environment/);
  });
  it("existing agents and new agents without the column have dropped-call follow-up disabled, and the mode accepts only the four supported values", async () => {
    const DROP = "20261116T222817_drop_follow_up.sql";
    for (const name of await readdir(REAL_MIGRATIONS)) if (name < DROP) await copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
    await runMigrations(db, dir);
    const org = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('A') returning id")).rows[0]?.id;
    await db.pool.query("insert into agents (organization_id, name, engine) values ($1, 'Antes', 'simulated')", [org]);
    await copyFile(path.join(REAL_MIGRATIONS, DROP), path.join(dir, DROP));
    expect(await runMigrations(db, dir)).toEqual([DROP]);
    await db.pool.query("insert into agents (organization_id, name, engine) values ($1, 'Depois', 'simulated')", [org]);
    for (const mode of ["task", "whatsapp", "call_back"]) await db.pool.query("insert into agents (organization_id, name, engine, drop_follow_up) values ($1, $2, 'simulated', $2)", [org, mode]);
    const rows = (await db.pool.query<{ name: string; drop_follow_up: string }>("select name, drop_follow_up from agents")).rows;
    expect(Object.fromEntries(rows.map((row) => [row.name, row.drop_follow_up]))).toEqual({ Antes: "off", Depois: "off", task: "task", whatsapp: "whatsapp", call_back: "call_back" });
    await expect(db.pool.query("insert into agents (organization_id, name, engine, drop_follow_up) values ($1, 'Outro', 'simulated', 'sms')", [org])).rejects.toThrow(/drop_follow_up/);
    await expect(db.pool.query("insert into agents (organization_id, name, engine, drop_follow_up) values ($1, 'Nulo', 'simulated', null)", [org])).rejects.toThrow(/drop_follow_up/);
  });
  it("existing alerts go to the team, existing agents get no text, and both accept only the values in the design", async () => {
    const WHATSAPP = "20261117T032318_drop_follow_up_whatsapp.sql";
    for (const name of await readdir(REAL_MIGRATIONS)) if (name < WHATSAPP) await copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
    await runMigrations(db, dir);
    const org = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('A') returning id")).rows[0]?.id;
    await db.pool.query("insert into agents (organization_id, name, engine) values ($1, 'Antes', 'simulated')", [org]);
    await db.pool.query("insert into notifications (organization_id, channel, target, body) values ($1, 'whatsapp', '+5531977776666', 'Aviso de antes')", [org]);
    await copyFile(path.join(REAL_MIGRATIONS, WHATSAPP), path.join(dir, WHATSAPP));
    expect(await runMigrations(db, dir)).toEqual([WHATSAPP]);
    expect((await db.pool.query("select drop_follow_up, drop_follow_up_message from agents")).rows).toEqual([{ drop_follow_up: "off", drop_follow_up_message: null }]);
    expect((await db.pool.query("select audience, target from notifications")).rows).toEqual([{ audience: "team", target: "+5531977776666" }]);

    await db.pool.query("insert into notifications (organization_id, channel, audience, target, body) values ($1, 'whatsapp', 'caller', '+5531988887777', 'Olá')", [org]);
    await expect(db.pool.query("insert into notifications (organization_id, channel, audience, body) values ($1, 'panel', 'everyone', 'x')", [org])).rejects.toThrow(/audience/);
    await expect(db.pool.query("insert into notifications (organization_id, channel, audience, body) values ($1, 'panel', null, 'x')", [org])).rejects.toThrow(/audience/);
    await db.pool.query("update agents set drop_follow_up_message = $1", ["x".repeat(300)]);
    await expect(db.pool.query("update agents set drop_follow_up_message = $1", ["x".repeat(301)])).rejects.toThrow(/drop_follow_up_message/);
    await expect(db.pool.query("update agents set drop_follow_up_message = ''")).rejects.toThrow(/drop_follow_up_message/);
  });
  it("removes handoff destinations pointing to previously deleted agents while preserving their order in each organization", async () => {
    const CLEANUP = "20261116T032848_apagar_agente_tira_destino.sql";
    for (const name of await readdir(REAL_MIGRATIONS)) if (name < CLEANUP) await copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
    await runMigrations(db, dir);
    const agent = async (org: string, name: string): Promise<string> =>
      (await db.pool.query<{ id: string }>("insert into agents (organization_id, name, engine) values ($1, $2, 'simulated') returning id", [org, name])).rows[0]?.id ?? "";
    const orgA = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('A') returning id")).rows[0]?.id ?? "";
    const orgB = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('B') returning id")).rows[0]?.id ?? "";
    const [recepcao, vendas, agenda, suporte] = [await agent(orgA, "Recepção"), await agent(orgA, "Vendas"), await agent(orgA, "Agenda"), await agent(orgA, "Suporte")];
    const [outra, apagada] = [await agent(orgB, "Outra"), await agent(orgB, "Apagada")];
    await db.pool.query("update agents set agent_handoff_targets = $2 where id = $1", [recepcao, [suporte, agenda, vendas]]);
    await db.pool.query("update agents set agent_handoff_targets = $2 where id = $1", [outra, [apagada]]);
    await db.pool.query("update agents set agent_handoff_targets = $2 where id = $1", [vendas, [agenda]]);
    // Before this change, deletion left the ID in the lists.
    await db.pool.query("delete from agents where id = any($1::uuid[])", [[agenda, apagada]]);
    expect((await db.pool.query("select agent_handoff_targets from agents where id = $1", [recepcao])).rows[0]).toEqual({ agent_handoff_targets: [suporte, agenda, vendas] });

    await copyFile(path.join(REAL_MIGRATIONS, CLEANUP), path.join(dir, CLEANUP));
    expect(await runMigrations(db, dir)).toEqual([CLEANUP]);
    const targets = async (id: string): Promise<string[]> => (await db.pool.query<{ agent_handoff_targets: string[] }>("select agent_handoff_targets from agents where id = $1", [id])).rows[0]?.agent_handoff_targets ?? [];
    expect(await targets(recepcao)).toEqual([suporte, vendas]);
    expect(await targets(vendas)).toEqual([]);
    expect(await targets(outra)).toEqual([]);
    expect(await targets(suporte)).toEqual([]);
    // Editing the agent invokes the validation trigger again.
    await db.pool.query("update agents set name = 'Recepção 2', agent_handoff_targets = agent_handoff_targets where id = $1", [recepcao]);
  });
  it("stores addresses from the name separately, subtracts added addresses from the named registration line's set using canonical forms, and leaves other lines empty", async () => {
    const FROM_NAME = "20261116T161909_enderecos_do_nome_a_parte.sql";
    for (const name of await readdir(REAL_MIGRATIONS)) if (name < FROM_NAME) await copyFile(path.join(REAL_MIGRATIONS, name), path.join(dir, name));
    await runMigrations(db, dir);
    const org = (await db.pool.query<{ id: string }>("insert into organizations (name) values ('A') returning id")).rows[0]?.id ?? "";
    const trunk = async (host: string, authMode: string, matchExtra: string[], allowed: string[]): Promise<string> =>
      (
        await db.pool.query<{ id: string }>(
          "insert into trunks (organization_id, name, host, auth_mode, match_extra, inbound_allowed, inbound_resolved_at) values ($1, 'L', $2, $3, $4, $5, now()) returning id",
          [org, host, authMode, matchExtra, allowed],
        )
      ).rows[0]?.id ?? "";
    // Original entries include leading zeros, host bits, uppercase letters, a port, brackets, and IPv4
    // written as mapped IPv6. Slice 1 canonicalizes the set. If an address appears under the host name and
    // as an explicit extra, omit it from the host-name set. The extra keeps it allowed. Removing the extra
    // lets it return on the next resolution.
    const named = await trunk(
      "sip.operadora.example:5060",
      "register",
      ["198.051.100.001", "54.172.60.1/30", "2001:DB8::9", "[2001:db8::8]:5060", "::ffff:198.51.100.7", "203.0.113.200:5080"],
      ["203.0.113.7", "203.0.113.9", "198.51.100.1", "54.172.60.0/30", "2001:db8::9", "2001:db8::8", "198.51.100.7", "203.0.113.200"],
    );
    const withoutExtras = await trunk("sip.outra.example", "register", [], ["203.0.113.30", "2001:db8::30"]);
    const numeric = await trunk("203.0.113.40", "register", [], ["203.0.113.40"]);
    const byIp = await trunk("198.51.100.50", "ip", ["198.51.100.51"], ["198.51.100.50", "198.51.100.51"]);
    const neverResolved = await trunk("sip.nunca.example", "register", ["198.51.100.60"], ["198.51.100.60"]);
    const brokenExtra = await trunk("sip.lixo.example", "register", ["nome.example", "1.2.3"], ["203.0.113.70"]);

    await copyFile(path.join(REAL_MIGRATIONS, FROM_NAME), path.join(dir, FROM_NAME));
    expect(await runMigrations(db, dir)).toEqual([FROM_NAME]);
    const fromName = async (id: string): Promise<string[] | undefined> =>
      (await db.pool.query<{ inbound_from_name: string[] }>("select inbound_from_name from trunks where id = $1", [id])).rows[0]?.inbound_from_name;
    expect(await fromName(named)).toEqual(["203.0.113.7", "203.0.113.9"]);
    expect(await fromName(withoutExtras)).toEqual(["203.0.113.30", "2001:db8::30"]);
    expect(await fromName(numeric)).toEqual([]);
    expect(await fromName(byIp)).toEqual([]);
    expect(await fromName(neverResolved)).toEqual([]);
    expect(await fromName(brokenExtra)).toEqual(["203.0.113.70"]);
    // Mark each resolved host address as seen when slice 1 stored the set. The 24-hour window starts then. A
    // line with no resolved addresses keeps no timestamp.
    const seen = async (id: string): Promise<{ seen: Record<string, string>; at: Date } | undefined> =>
      (await db.pool.query<{ seen: Record<string, string>; at: Date }>("select inbound_from_name_seen as seen, inbound_resolved_at as at from trunks where id = $1", [id])).rows[0];
    const namedSeen = await seen(named);
    expect(Object.keys(namedSeen?.seen ?? {}).sort()).toEqual(["203.0.113.7", "203.0.113.9"]);
    for (const at of Object.values(namedSeen?.seen ?? {})) expect(Date.parse(at)).toBe(namedSeen?.at.getTime());
    expect((await seen(neverResolved))?.seen).toEqual({});
    expect((await seen(byIp))?.seen).toEqual({});
    // The migration helper is local to its session and does not persist in the database.
    expect((await db.pool.query("select 1 from pg_proc where proname = 'endereco_canonico'")).rowCount).toBe(0);
    // A new line starts with an empty list.
    const fresh = await trunk("sip.nova.example", "register", [], []);
    expect(await fromName(fresh)).toEqual([]);
    // Inbound filtering (contract 11): existing registration lines start disabled, whether `host` is a name
    // or an IP. Existing IP lines enable immediately. New lines enable by default in both modes.
    const filter = async (id: string): Promise<boolean | undefined> =>
      (await db.pool.query<{ inbound_filter: boolean }>("select inbound_filter from trunks where id = $1", [id])).rows[0]?.inbound_filter;
    for (const id of [named, withoutExtras, numeric, neverResolved, brokenExtra]) expect(await filter(id)).toBe(false);
    expect(await filter(byIp)).toBe(true);
    expect(await filter(fresh)).toBe(true);
    expect(await filter(await trunk("198.51.100.80", "ip", [], []))).toBe(true);
  });
});
