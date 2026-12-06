import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createOrganization, openTestDbs } from "../test/helpers";
import {
  CALLER_MEMORY_MAX_CHARS,
  CALLER_MEMORY_MAX_FOLLOW_UPS,
  CALLER_MEMORY_MAX_NOTES,
  CALLER_NOTES_RETENTION_SETTING,
  deleteCallerNote,
  fitCallerMemory,
  forgetCaller,
  loadCallerMemory,
} from "./caller-memory";
import { eraseCaller } from "./erasures";
import { rememberedBlock } from "./remembered-text";
import { TRANSCRIPT_RETENTION_SETTING } from "./retention";
import { withOrg, withSystem } from "./with-org";

/**
 * The agent receives unexpired notes and titles of open follow-ups for that number (November 13 design,
 * slice 6, record 0020 item 4). Exclude simulated calls, summaries, speech, and all other organizations.
 * Limit the result to 1,500 characters.
 */
const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const PHONE = "+5531922221111";
const LINE = "+553133331111";
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date(Date.UTC(2026, 5, 1, 12, 0));
const daysAgo = (days: number, minutes = 0): Date => new Date(NOW.getTime() - days * DAY_MS + minutes * 60_000);

async function callOf(
  organizationId: string,
  input: { at: Date; direction?: "inbound" | "outbound"; from?: string | null; to?: string | null; channel?: "phone" | "simulated"; summary?: string },
): Promise<string> {
  const id = randomUUID();
  await withSystem(app, (q) =>
    q.exec("insert into calls (id, organization_id, direction, channel, status, from_e164, to_e164, summary, started_at, ended_at) values ($1, $2, $3, $4, 'completed', $5, $6, $7, $8, $8)", [
      id,
      organizationId,
      input.direction ?? "inbound",
      input.channel ?? "phone",
      input.from ?? null,
      input.to ?? null,
      input.summary ?? null,
      input.at,
    ]),
  );
  return id;
}
async function noteOf(organizationId: string, callId: string, text: string, at: Date, phone = PHONE): Promise<string> {
  const row = await withSystem(app, (q) =>
    q.one<{ id: string }>("insert into caller_notes (organization_id, call_id, caller_e164, text, created_at) values ($1, $2, $3, $4, $5) returning id", [organizationId, callId, phone, text, at]),
  );
  return row?.id ?? "";
}
async function followUpOf(organizationId: string, callId: string | null, title: string, at: Date, extra: { status?: "open" | "done"; details?: string; phone?: string } = {}): Promise<string> {
  const closed = extra.status === "done";
  const row = await withSystem(app, (q) =>
    q.one<{ id: string }>(
      "insert into follow_ups (organization_id, call_id, caller_e164, title, details, due_at, status, closed_at, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $6) returning id",
      [organizationId, callId, extra.phone ?? PHONE, title, extra.details ?? "", at, extra.status ?? "open", closed ? at : null],
    ),
  );
  return row?.id ?? "";
}
const setting = (organizationId: string, key: string, value: unknown) =>
  withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, false, $4)", [organizationId, key, JSON.stringify(value), NOW]));
const load = (organizationId: string, callId: string) => withOrg(app, organizationId, (q) => loadCallerMemory(q, { callId, now: NOW }));

describe("loadCallerMemory: the number and the content it includes", () => {
  it("uses from_e164 for inbound calls and to_e164 for outbound calls, returning the same block in both directions", async () => {
    const org = await createOrganization(app, "load direcoes");
    const old = await callOf(org, { at: daysAgo(3), from: PHONE, to: LINE });
    const note = await noteOf(org, old, "Prefere de manhã.", daysAgo(3));
    const task = await followUpOf(org, old, "Confirmar o horário", daysAgo(3));

    const inbound = await callOf(org, { at: NOW, from: PHONE, to: LINE });
    const outbound = await callOf(org, { at: NOW, direction: "outbound", from: LINE, to: PHONE });
    const expected = {
      items: [
        { label: "note", text: "Prefere de manhã." },
        { label: "follow-up", text: "Confirmar o horário" },
      ],
      noteIds: [note],
      followUpIds: [task],
      chars: rememberedBlock([
        { label: "note", text: "Prefere de manhã." },
        { label: "follow-up", text: "Confirmar o horário" },
      ]).length,
      notes: [{ id: note, text: "Prefere de manhã." }],
      followUps: [{ id: task, title: "Confirmar o horário" }],
    };
    expect(await load(org, inbound)).toEqual(expected);
    expect(await load(org, outbound)).toEqual(expected);

    // Company line and caller number differ. An outbound call to another number contributes nothing.
    const other = await callOf(org, { at: NOW, direction: "outbound", from: PHONE, to: "+5531911110000" });
    expect(await load(org, other)).toBeNull();
  });

  it("returns no block without a number or without a note or open follow-up", async () => {
    const org = await createOrganization(app, "load vazio");
    const old = await callOf(org, { at: daysAgo(1), from: PHONE });
    await followUpOf(org, old, "Já resolvido", daysAgo(1), { status: "done" });
    expect(await load(org, await callOf(org, { at: NOW, from: null }))).toBeNull();
    expect(await load(org, await callOf(org, { at: NOW, from: PHONE }))).toBeNull();
  });

  it("excludes summaries, speech, follow-up details, and closed follow-ups", async () => {
    const org = await createOrganization(app, "load sem resumo");
    const old = await callOf(org, { at: daysAgo(2), from: PHONE, summary: "RESUMO-SECRETO do exame alterado" });
    await withSystem(app, (q) => q.exec("insert into call_events (organization_id, call_id, kind, payload, at) values ($1, $2, 'transcript_user', $3, $4)", [org, old, { text: "FALA-SECRETA" }, daysAgo(2)]));
    await followUpOf(org, old, "Retornar", daysAgo(2), { details: "DETALHE-SECRETO" });
    await followUpOf(org, old, "FECHADA-SECRETA", daysAgo(2), { status: "done" });
    const memory = await load(org, await callOf(org, { at: NOW, from: PHONE }));
    expect(memory?.items).toEqual([{ label: "follow-up", text: "Retornar" }]);
    expect(JSON.stringify(memory)).not.toMatch(/SECRET/);
  });

  it("excludes notes and follow-ups created during a simulated call, but includes follow-ups without a call", async () => {
    const org = await createOrganization(app, "load simulada");
    const simulated = await callOf(org, { at: daysAgo(1), from: PHONE, channel: "simulated" });
    await noteOf(org, simulated, "NOTA-SIMULADA", daysAgo(1));
    await followUpOf(org, simulated, "PENDENCIA-SIMULADA", daysAgo(1));
    const manual = await followUpOf(org, null, "Criada pela tela", daysAgo(1));
    const memory = await load(org, await callOf(org, { at: NOW, from: PHONE }));
    expect(memory?.items).toEqual([{ label: "follow-up", text: "Criada pela tela" }]);
    expect(memory?.followUpIds).toEqual([manual]);
    expect(memory?.noteIds).toEqual([]);
  });

  it("masks numbers in the supervisor's follow-up title as `this number` for the caller and `[number]` for other numbers", async () => {
    const org = await createOrganization(app, "load sem numero no titulo");
    const old = await callOf(org, { at: daysAgo(1), from: PHONE });
    // Match the `reviewTitle` format in apps/routines/src/routines/review_call.ts:
    // `Retornar para <número>: <o caso>`.
    const own = await followUpOf(org, old, `Retornar para ${PHONE}: a ligação caiu antes do fim`, daysAgo(1));
    const other = await followUpOf(org, old, "Avisar +5531900001111 do retorno", daysAgo(1, 1));
    const memory = await load(org, await callOf(org, { at: NOW, from: PHONE }));
    expect(memory?.items).toEqual([
      { label: "follow-up", text: "Avisar [number] do retorno" },
      { label: "follow-up", text: "Retornar para this number: a ligação caiu antes do fim" },
    ]);
    expect(memory?.followUpIds).toEqual([other, own]);
    expect(JSON.stringify(memory)).not.toContain(PHONE);
    expect(JSON.stringify(memory)).not.toContain("+5531900001111");
    expect(memory?.chars).toBe(rememberedBlock(memory?.items ?? []).length);
    // Keep the number in the table for the owner’s screen.
    const stored = await withSystem(app, (q) => q.one<{ title: string }>("select title from follow_ups where id = $1", [own]));
    expect(stored?.title).toBe(`Retornar para ${PHONE}: a ligação caiu antes do fim`);
  });

  it("keeps the latest 10 notes and 5 follow-ups, with notes ordered newest first", async () => {
    const org = await createOrganization(app, "load limites");
    const old = await callOf(org, { at: daysAgo(20), from: PHONE });
    for (let i = 0; i < CALLER_MEMORY_MAX_NOTES + 2; i += 1) await noteOf(org, old, `n${i}`, daysAgo(20 - i));
    for (let i = 0; i < CALLER_MEMORY_MAX_FOLLOW_UPS + 2; i += 1) await followUpOf(org, old, `p${i}`, daysAgo(20 - i));
    const memory = await load(org, await callOf(org, { at: NOW, from: PHONE }));
    expect(memory?.items.map((item) => item.text)).toEqual(["n11", "n10", "n9", "n8", "n7", "n6", "n5", "n4", "n3", "n2", "p6", "p5", "p4", "p3", "p2"]);
  });
});

describe("loadCallerMemory: isolamento, prazo e apagamento", () => {
  it("the same number in two organizations never shows the other organization's note or follow-up", async () => {
    const a = await createOrganization(app, "load isolamento a");
    const b = await createOrganization(app, "load isolamento b");
    await noteOf(a, await callOf(a, { at: daysAgo(1), from: PHONE }), "NOTA-DA-A", daysAgo(1));
    await followUpOf(a, null, "PENDENCIA-DA-A", daysAgo(1));
    await noteOf(b, await callOf(b, { at: daysAgo(1), from: PHONE }), "Nota da B", daysAgo(1));
    const memory = await load(b, await callOf(b, { at: NOW, from: PHONE }));
    expect(memory?.items).toEqual([{ label: "note", text: "Nota da B" }]);
    expect(JSON.stringify(memory)).not.toMatch(/DA-A/);
    // Reject system transactions because RLS does not constrain them.
    await expect(withSystem(app, (q) => loadCallerMemory(q, { callId: randomUUID(), now: NOW }))).rejects.toThrow(/withOrg/);
  });

  it("excludes expired notes before cleanup runs and uses the shorter retention period", async () => {
    const org = await createOrganization(app, "load prazo");
    const old = await callOf(org, { at: daysAgo(100), from: PHONE });
    await noteOf(org, old, "VENCIDA-DE-FABRICA", daysAgo(90, -1));
    await noteOf(org, old, "Dentro dos 90", daysAgo(90, 1));
    const current = await callOf(org, { at: NOW, from: PHONE });
    expect((await load(org, current))?.items.map((item) => item.text)).toEqual(["Dentro dos 90"]);

    // Transcript retention is 30 days, so the effective limit is 30 days without waiting for the routine.
    await setting(org, TRANSCRIPT_RETENTION_SETTING, 30);
    await noteOf(org, old, "Dentro dos 30", daysAgo(30, 1));
    expect((await load(org, current))?.items.map((item) => item.text)).toEqual(["Dentro dos 30"]);

    // Honor a stored memory retention period shorter than the transcript retention period.
    await withSystem(app, (q) => q.exec("delete from settings where organization_id = $1", [org]));
    await setting(org, CALLER_NOTES_RETENTION_SETTING, 30);
    expect((await load(org, current))?.items.map((item) => item.text)).toEqual(["Dentro dos 30"]);
  });

  it("excludes notes deleted in the panel, through \"Forget this number\", or at the data subject's request", async () => {
    const org = await createOrganization(app, "load apagamento");
    const old = await callOf(org, { at: daysAgo(1), from: PHONE });
    const deleted = await noteOf(org, old, "APAGADA-PELA-TELA", daysAgo(1));
    await noteOf(org, old, "Fica", daysAgo(1, 1));
    const current = await callOf(org, { at: NOW, from: PHONE });
    await withOrg(app, org, (q) => deleteCallerNote(q, deleted));
    expect((await load(org, current))?.items).toEqual([{ label: "note", text: "Fica" }]);

    await withOrg(app, org, (q) => forgetCaller(q, PHONE));
    expect(await load(org, current)).toBeNull();

    await noteOf(org, old, "APAGADA-A-PEDIDO", daysAgo(1));
    await followUpOf(org, old, "PENDENCIA-APAGADA-A-PEDIDO", daysAgo(1));
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-memoria-agente-"));
    try {
      // The data subject requests erasure and then calls again.
      expect(await withOrg(app, org, (q) => eraseCaller(q, { dir, phoneE164: PHONE, now: NOW }))).toMatchObject({ notes: 1 });
      const again = await callOf(org, { at: NOW, from: PHONE });
      expect(await load(org, again)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the 1,500-character cap", () => {
  const notes = (count: number, text: (i: number) => string) => Array.from({ length: count }, (_, i) => ({ id: `n${i}`, text: text(i) }));
  const followUps = (count: number, title: (i: number) => string) => Array.from({ length: count }, (_, i) => ({ id: `p${i}`, title: title(i) }));

  it("drops the oldest note first, then the oldest title, counting escaped literals", async () => {
    // Order notes newest first, as `loadCallerMemory` reads them.
    const allNotes = notes(10, (i) => `${i}`.padEnd(300, "x"));
    const allFollowUps = followUps(5, (i) => `${i}`.padEnd(60, "y"));
    const fitted = fitCallerMemory(allNotes, allFollowUps);
    expect(fitted?.chars).toBeLessThanOrEqual(CALLER_MEMORY_MAX_CHARS);
    expect(fitted?.chars).toBe(rememberedBlock(fitted?.items ?? []).length);
    // Keep the newest notes and every title. Another note would exceed the cap, and pruning starts with
    // notes.
    const kept = fitted?.noteIds.length ?? 0;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(10);
    expect(fitted?.noteIds).toEqual(allNotes.slice(0, kept).map((note) => note.id));
    expect(fitted?.followUpIds).toEqual(["p0", "p1", "p2", "p3", "p4"]);
    const oneMore = [...allNotes.slice(0, kept + 1).map((note) => ({ label: "note", text: note.text })), ...allFollowUps.map((item) => ({ label: "follow-up", text: item.title }))];
    expect(rememberedBlock(oneMore).length).toBeGreaterThan(CALLER_MEMORY_MAX_CHARS);

    // Each escaped `<` takes six characters. A note with 300 such characters exceeds the cap on its own and
    // is removed. Prune titles afterward, oldest first.
    const escaped = fitCallerMemory(notes(1, () => "<".repeat(300)), followUps(5, (i) => `${i}`.padEnd(80, "<")));
    expect(escaped?.noteIds).toEqual([]);
    expect(escaped?.followUpIds.length).toBeGreaterThan(0);
    expect(escaped?.followUpIds.length).toBeLessThan(5);
    expect(escaped?.followUpIds).toEqual(["p0", "p1", "p2", "p3", "p4"].slice(0, escaped?.followUpIds.length));
    expect(escaped?.chars).toBeLessThanOrEqual(CALLER_MEMORY_MAX_CHARS);
  });

  it("returns no block if nothing fits", async () => {
    expect(fitCallerMemory(notes(1, () => "<".repeat(300)), [])).toBeNull();
  });
});
