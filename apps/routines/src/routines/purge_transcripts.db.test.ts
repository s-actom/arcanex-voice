import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ERASED_TEXT, PURGED_SUMMARY_TEXT, closeFollowUp, createFollowUp, recordingPath, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { createCall, createOrganization, createUser, depsFor, openTestDbs, putSetting, t0, task, tasksOf } from "../../test/helpers";
import purgeTranscripts from "./purge_transcripts";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number): Date => new Date(t0.getTime() - days * DAY_MS);

async function addEvent(org: string, callId: string, kind: string, payload: object, at: Date): Promise<string> {
  const row = await withSystem(app, (q) =>
    q.one<{ id: string }>("insert into call_events (organization_id, call_id, at, kind, payload) values ($1, $2, $3, $4, $5) returning id", [org, callId, at, kind, JSON.stringify(payload)]),
  );
  return row?.id ?? "";
}
const payloadOf = async (id: string): Promise<unknown> => (await withSystem(app, (q) => q.one<{ payload: unknown }>("select payload from call_events where id = $1", [id])))?.payload;
const summaryOf = async (callId: string): Promise<string | null> =>
  (await withSystem(app, (q) => q.one<{ summary: string | null }>("select summary from calls where id = $1", [callId])))?.summary ?? null;
const orgEventsOf = (org: string) =>
  withSystem(app, (q) => q.many<{ kind: string; actor_user_id: string | null; payload: Record<string, unknown> }>("select kind, actor_user_id, payload from organization_events where organization_id = $1 order by id", [org]));
const run = (org: string): Promise<void> => purgeTranscripts.run(task(org, "purge_transcripts"), depsFor(app));

describe("purge_transcripts", () => {
  it("replaces expired speech with the marker, records the count, and schedules tomorrow's run", async () => {
    const org = await createOrganization(app, "purge org");
    const other = await createOrganization(app, "purge other");
    await putSetting(app, org, "transcripts.retention_days", 30, false);
    await putSetting(app, other, "transcripts.retention_days", 30, false);
    const call = await createCall(app, org, daysAgo(40));
    const oldUser = await addEvent(org, call, "transcript_user", { text: "Meu CPF é 000.000.000-00." }, daysAgo(31));
    const oldAgent = await addEvent(org, call, "transcript_agent", { text: "Anotado." }, daysAgo(30.5));
    const oldTool = await addEvent(org, call, "tool_called", { name: "end_call", args: {} }, daysAgo(31));
    const recent = await addEvent(org, call, "transcript_user", { text: "Ainda dentro do prazo." }, daysAgo(29));
    const recentCall = await createCall(app, org, daysAgo(29));
    // The quote that supports the outcome is copied from the transcript and uses its retention
    // period. The outcome remains after the quote is purged.
    await withSystem(app, (q) =>
      q.exec("update calls set outcome = 'booked', outcome_evidence = 'Pode marcar.' where id = any($1::uuid[])", [[call, recentCall]]),
    );
    const foreignCall = await createCall(app, other, daysAgo(40));
    const foreign = await addEvent(other, foreignCall, "transcript_user", { text: "Outra empresa." }, daysAgo(60));
    await withSystem(app, (q) => q.exec("update calls set outcome = 'booked', outcome_evidence = 'Outra empresa.' where id = $1", [foreignCall]));

    await run(org);

    expect(await payloadOf(oldUser)).toEqual({ purged: true });
    expect(await payloadOf(oldAgent)).toEqual({ purged: true });
    // An unrelated event type, an utterance still within retention, or another organization's data
    // stays unchanged.
    expect(await payloadOf(oldTool)).toEqual({ name: "end_call", args: {} });
    expect(await payloadOf(recent)).toEqual({ text: "Ainda dentro do prazo." });
    expect(await payloadOf(foreign)).toEqual({ text: "Outra empresa." });
    const outcomes = await withSystem(app, (q) =>
      q.many<{ id: string; outcome: string; outcome_evidence: string | null }>("select id, outcome, outcome_evidence from calls where id = any($1::uuid[])", [[call, recentCall, foreignCall]]),
    );
    expect(outcomes.find((row) => row.id === call)).toMatchObject({ outcome: "booked", outcome_evidence: null });
    expect(outcomes.find((row) => row.id === recentCall)).toMatchObject({ outcome: "booked", outcome_evidence: "Pode marcar." });
    expect(outcomes.find((row) => row.id === foreignCall)).toMatchObject({ outcome: "booked", outcome_evidence: "Outra empresa." });

    expect(await orgEventsOf(org)).toEqual([
      { kind: "transcripts_purged", actor_user_id: null, payload: { count: 2, retentionDays: 30, before: daysAgo(30).toISOString() } },
    ]);
    expect(await orgEventsOf(other)).toEqual([]);
    expect((await tasksOf(app, org)).map(({ kind, status, run_at }) => ({ kind, status, run_at }))).toEqual([
      { kind: "purge_transcripts", status: "queued", run_at: new Date(t0.getTime() + DAY_MS) },
    ]);
  });

  // The summary is built from utterances and contains "Cliente: ...". When transcript retention
  // expires, the call row stays and the summary text is purged.
  it("marks the expired call summary, keeps the summary still within retention, and counts both kinds of text in the event", async () => {
    const org = await createOrganization(app, "purge summary");
    await putSetting(app, org, "transcripts.retention_days", 30, false);
    const oldCall = await createCall(app, org, daysAgo(40));
    const recentCall = await createCall(app, org, daysAgo(29));
    const erasedCall = await createCall(app, org, daysAgo(45));
    const oldSpeech = "Desfecho: concluída.\nConversa:\nCliente: Meu CPF é 000.000.000-00.\nAgente: Anotado.";
    const recentSpeech = "Desfecho: concluída.\nConversa:\nCliente: Queria saber o horário.\nAgente: Abrimos às nove.";
    await withSystem(app, async (q) => {
      await q.exec("update calls set summary = $2 where id = $1", [oldCall, oldSpeech]);
      await q.exec("update calls set summary = $2 where id = $1", [recentCall, recentSpeech]);
      await q.exec("update calls set summary = $2, erased_at = $3 where id = $1", [erasedCall, ERASED_TEXT, daysAgo(44)]);
    });
    await addEvent(org, oldCall, "transcript_user", { text: "Meu CPF é 000.000.000-00." }, daysAgo(31));

    await run(org);
    await run(org);

    // The expired call's summary no longer contains any speech from the caller. The call row
    // remains.
    expect(await summaryOf(oldCall)).toBe(PURGED_SUMMARY_TEXT);
    expect(await summaryOf(oldCall)).not.toContain("Cliente:");
    // Retains the full summary while it is within the retention period. A marker from data subject
    // erasure is kept as-is.
    expect(await summaryOf(recentCall)).toBe(recentSpeech);
    expect(await summaryOf(erasedCall)).toBe(ERASED_TEXT);
    // A contagem do evento soma a fala trocada e o resumo trocado: 1 + 1.
    expect(await orgEventsOf(org)).toEqual([
      { kind: "transcripts_purged", actor_user_id: null, payload: { count: 2, retentionDays: 30, before: daysAgo(30).toISOString() } },
    ]);
  });

  // Disabling recording for the organization does not remove existing recordings. Retention still
  // applies to them (record 0016).
  it("removes the organization's expired audio even if recording is disabled and counts it in the same event", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "deskvoice-recordings-"));
    try {
      const org = await createOrganization(app, "purge recordings");
      const other = await createOrganization(app, "purge recordings other");
      await putSetting(app, org, "transcripts.retention_days", 30, false);
      const wav = async (organizationId: string, callId: string, age: number): Promise<string> => {
        const file = recordingPath(dir, organizationId, callId);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, "RIFF");
        await utimes(file, daysAgo(age), daysAgo(age));
        return file;
      };
      await wav(org, "11111111-1111-4111-8111-111111111111", 31);
      await wav(org, "22222222-2222-4222-8222-222222222222", 29);
      await wav(other, "33333333-3333-4333-8333-333333333333", 60);

      await purgeTranscripts.run(task(org, "purge_transcripts"), { ...depsFor(app), recordingsDir: dir });

      // Deletes only the expired recording for this organization. The recent recording and the
      // other organization's recording remain.
      expect(await readdir(path.join(dir, org))).toEqual(["22222222-2222-4222-8222-222222222222.wav"]);
      expect(await readdir(path.join(dir, other))).toEqual(["33333333-3333-4333-8333-333333333333.wav"]);
      expect(await orgEventsOf(org)).toEqual([
        { kind: "transcripts_purged", actor_user_id: null, payload: { count: 0, recordings: 1, retentionDays: 30, before: daysAgo(30).toISOString() } },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("removes a follow-up closed before cutoff and its notification, keeps an old open follow-up, and counts followUps", async () => {
    const org = await createOrganization(app, "purge follow-ups");
    await putSetting(app, org, "transcripts.retention_days", 30, false);
    const call = await createCall(app, org, daysAgo(200));
    const person = await createUser(app, org, null);
    const agent = await withSystem(app, (q) => q.one<{ id: string }>("insert into agents (organization_id, name, engine) values ($1, 'Recepção', 'simulated') returning id", [org]));
    const open = (title: string) => withOrg(app, org, (q) => createFollowUp(q, { callId: call, agentId: agent?.id ?? "", title, details: "", dueAt: daysAgo(199) }, daysAgo(200)));
    const old = await open("Fechada há 40 dias");
    const recent = await open("Fechada há 10 dias");
    const stillOpen = await open("Aberta há 200 dias");
    const close = (id: string, at: Date) => withOrg(app, org, (q) => closeFollowUp(q, id, { status: "done", note: "Feito.", closedBy: person }, at));
    await close(old.id, daysAgo(40));
    await close(recent.id, daysAgo(10));
    // The bell notification points to the follow-up and is removed with it.
    for (const id of [old.id, stillOpen.id]) {
      await withSystem(app, (q) => q.exec("insert into notifications (organization_id, follow_up_id, channel, body, status, created_at) values ($1, $2, 'panel', 'Pendência para agora', 'sent', $3)", [org, id, daysAgo(199)]));
    }

    await run(org);

    const left = await withSystem(app, (q) => q.many<{ id: string }>("select id from follow_ups where organization_id = $1 order by created_at, id", [org]));
    expect(left.map((row) => row.id).sort()).toEqual([recent.id, stillOpen.id].sort());
    const notices = await withSystem(app, (q) => q.many<{ follow_up_id: string }>("select follow_up_id from notifications where organization_id = $1", [org]));
    expect(notices).toEqual([{ follow_up_id: stillOpen.id }]);
    expect(await orgEventsOf(org)).toEqual([
      { kind: "transcripts_purged", actor_user_id: null, payload: { count: 0, followUps: 1, retentionDays: 30, before: daysAgo(30).toISOString() } },
    ]);
  });

  it("keeps closed follow-ups indefinitely when no retention period is saved", async () => {
    const org = await createOrganization(app, "purge follow-ups forever");
    const call = await createCall(app, org, daysAgo(4000));
    const person = await createUser(app, org, null);
    const agent = await withSystem(app, (q) => q.one<{ id: string }>("insert into agents (organization_id, name, engine) values ($1, 'Recepção', 'simulated') returning id", [org]));
    const { id } = await withOrg(app, org, (q) => createFollowUp(q, { callId: call, agentId: agent?.id ?? "", title: "Antiga", details: "", dueAt: daysAgo(4000) }, daysAgo(4000)));
    await withOrg(app, org, (q) => closeFollowUp(q, id, { status: "canceled", note: "Desistiu.", closedBy: person }, daysAgo(3999)));

    await run(org);

    expect(await withSystem(app, (q) => q.one("select 1 as kept from follow_ups where id = $1", [id]))).toEqual({ kept: 1 });
    expect(await orgEventsOf(org)).toEqual([]);
  });

  it("on rerun, does not count again, emit a new event, or start a second chain", async () => {
    const org = await createOrganization(app, "purge twice");
    await putSetting(app, org, "transcripts.retention_days", 30, false);
    const call = await createCall(app, org, daysAgo(90));
    const old = await addEvent(org, call, "transcript_user", { text: "Antiga." }, daysAgo(90));

    await run(org);
    await run(org);

    expect(await payloadOf(old)).toEqual({ purged: true });
    expect((await orgEventsOf(org)).map((event) => event.payload.count)).toEqual([1]);
    expect((await tasksOf(app, org)).filter((queued) => queued.status === "queued")).toHaveLength(1);
  });

  it("with no saved period, keeps data indefinitely and stops scheduling purge tasks", async () => {
    const org = await createOrganization(app, "purge forever");
    const call = await createCall(app, org, daysAgo(4000));
    const ancient = await addEvent(org, call, "transcript_user", { text: "De muito tempo atrás." }, daysAgo(4000));

    await run(org);

    expect(await payloadOf(ancient)).toEqual({ text: "De muito tempo atrás." });
    expect(await orgEventsOf(org)).toEqual([]);
    expect(await tasksOf(app, org)).toEqual([]);
  });

  it("deletes nothing when the saved period is below the minimum", async () => {
    const org = await createOrganization(app, "purge below floor");
    await putSetting(app, org, "transcripts.retention_days", 1, false);
    const call = await createCall(app, org, daysAgo(10));
    const tenDays = await addEvent(org, call, "transcript_agent", { text: "Dez dias." }, daysAgo(10));

    await run(org);

    expect(await payloadOf(tenDays)).toEqual({ text: "Dez dias." });
    expect(await tasksOf(app, org)).toEqual([]);
  });
});
