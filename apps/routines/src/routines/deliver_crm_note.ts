import { CRM_CALL_NOTE_SETTING, MAX_TASK_ATTEMPTS, enqueueTask, recordEvent, spokenLanguageOf, withOrg, type OrgQuery, type SpokenLanguage } from "@deskvoice/core";
import { DESKCOMM_NOTE_MAX, loadWhatsAppConnector, postCallNoteToDeskcomm, type CallNoteFailure, type WhatsAppConnector } from "@deskvoice/tools";
import type { Routine } from "../types";

/**
 * Sends the call summary as an internal DeskcommCRM note (issue #330, slice 3). The default for
 * `deskcomm.call_note` is off. When enabled with a `deskcomm` connector pointing to the CRM
 * (`crmUrl`), each summarized call adds a note to the caller's CRM conversation. The note includes
 * only the direction, time, duration, and summary already shown above the call in the dashboard. It
 * does not include the transcript or recording.
 */

/**
 * Enqueues the call note inside the `summarize_call` transaction after the summary is saved. The
 * task or its timeline outcome prevents a second note for the same call. The 7-day cleanup removes
 * completed tasks but retains the outcome event.
 */
export async function enqueueCrmNote(q: OrgQuery, callId: string, at: Date): Promise<void> {
  const enabled = await q.one<{ value: unknown }>("select value from settings where key = $1", [CRM_CALL_NOTE_SETTING]);
  if (enabled?.value !== true) return;
  const call = await q.one<{ ready: boolean }>("select erased_at is null and summary is not null as ready from calls where id = $1", [callId]);
  if (!call?.ready) return;
  const already = await q.one<{ n: number }>(
    `select (select count(*) from tasks where call_id = $1 and kind = 'deliver_crm_note')
          + (select count(*) from call_events where call_id = $1 and kind in ('crm_note_sent', 'crm_note_failed', 'crm_note_skipped')) as n`,
    [callId],
  );
  if (Number(already?.n ?? 0) > 0) return;
  const taskId = await enqueueTask(q, { kind: "deliver_crm_note", payload: {}, callId });
  await recordEvent(q, callId, "task_queued", { taskId, kind: "deliver_crm_note" }, at);
}

/** As palavras da primeira linha da nota, no idioma do agente que atendeu. */
const HEADER: Record<SpokenLanguage, { inbound: string; outbound: string; minutes: (n: number) => string; title: string }> = {
  "pt-BR": { title: "Ligação pelo Arcanex Voice", inbound: "recebida", outbound: "feita", minutes: (n) => `${n} min` },
  en: { title: "Arcanex Voice call", inbound: "inbound", outbound: "outbound", minutes: (n) => `${n} min` },
  es: { title: "Llamada por Arcanex Voice", inbound: "recibida", outbound: "realizada", minutes: (n) => `${n} min` },
};

interface NoteRow {
  direction: "inbound" | "outbound";
  from_e164: string | null;
  to_e164: string | null;
  started_at: Date;
  ended_at: Date | null;
  summary: string | null;
  language: string | null;
  erased: boolean;
}

/**
 * Formats the note as it appears in the CRM: a header line and the summary. The time includes the
 * UTC zone.
 */
export function noteBody(row: Pick<NoteRow, "direction" | "started_at" | "ended_at" | "summary" | "language">): string {
  const words = HEADER[spokenLanguageOf(row.language)];
  const minutes = row.ended_at ? Math.max(1, Math.round((row.ended_at.getTime() - row.started_at.getTime()) / 60000)) : null;
  const when = `${row.started_at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const header = [words.title, row.direction === "inbound" ? words.inbound : words.outbound, when, ...(minutes === null ? [] : [words.minutes(minutes)])].join(" · ");
  return `${header}\n\n${row.summary ?? ""}`.slice(0, DESKCOMM_NOTE_MAX);
}

/**
 * Writes a note to the CRM. Each attempt adds `crm_note_sent` or `crm_note_failed` with its reason
 * to the timeline. Retry only transient failures that cannot create a duplicate note. An
 * `uncertain` failure might already have written the note and is never retried. When the connector
 * is no longer `deskcomm` with a CRM target, treat the setting as off and emit `crm_note_skipped` .
 * The dashboard exposes the switch only with that connector, so a hidden setting must not produce a
 * failure card for every call. The saved setting becomes visible and applies again when the CRM
 * connector returns.
 */
const routine: Routine = {
  kind: "deliver_crm_note",
  async run(task, deps) {
    if (!task.callId) throw new Error("deliver_crm_note needs a task with callId");
    const callId = task.callId;
    const attempt = task.attempts;
    const record = (outcome: { ok: true; status: number } | { ok: false; reason: CallNoteFailure | "off" | "erased" | "no_number"; status?: number; retrying: boolean }): Promise<void> =>
      withOrg(deps.db, task.organizationId, (q) =>
        recordEvent(
          q,
          callId,
          outcome.ok ? "crm_note_sent" : "crm_note_failed",
          outcome.ok ? { status: outcome.status, attempt } : { reason: outcome.reason, status: outcome.status ?? null, attempt, retrying: outcome.retrying },
          deps.clock.now(),
        ),
      );

    type Ready = { refused: "off" | "erased" | "no_number" } | { connector: WhatsAppConnector | null; phone: string; body: string };
    const ready = await withOrg(deps.db, task.organizationId, async (q): Promise<Ready> => {
      const enabled = await q.one<{ value: unknown }>("select value from settings where key = $1", [CRM_CALL_NOTE_SETTING]);
      if (enabled?.value !== true) return { refused: "off" };
      const row = await q.one<NoteRow>(
        `select c.direction, c.from_e164, c.to_e164, c.started_at, c.ended_at, c.summary, a.language, c.erased_at is not null as erased
           from calls c left join agents a on a.id = c.agent_id where c.id = $1`,
        [callId],
      );
      if (!row) throw new Error(`Call ${callId} not found in this organization`);
      if (row.erased) return { refused: "erased" };
      const phone = row.direction === "inbound" ? row.from_e164 : row.to_e164;
      if (!phone || !row.summary) return { refused: "no_number" };
      return { connector: await loadWhatsAppConnector(q, deps.secretKey), phone, body: noteBody(row) };
    });
    if ("refused" in ready) return record({ ok: false, reason: ready.refused, retrying: false });

    const result = await postCallNoteToDeskcomm(ready.connector, { phoneE164: ready.phone, body: ready.body }, deps);
    if (result.ok) return record({ ok: true, status: result.status });
    if (result.reason === "no_crm") return withOrg(deps.db, task.organizationId, (q) => recordEvent(q, callId, "crm_note_skipped", { reason: "no_crm" }, deps.clock.now()));
    const retrying = result.retry && attempt < MAX_TASK_ATTEMPTS;
    await record({ ok: false, reason: result.reason, ...(result.status !== undefined && { status: result.status }), retrying });
    if (retrying) throw new Error(`The CRM did not take the call note: ${result.reason}${result.status !== undefined ? ` HTTP ${result.status}` : ""}`);
  },
};

export default routine;
