import { CRM_CALL_NOTE_SETTING, MAX_TASK_ATTEMPTS, enqueueTask, recordEvent, spokenLanguageOf, withOrg, type OrgQuery, type SpokenLanguage } from "@deskvoice/core";
import { DESKCOMM_NOTE_MAX, loadWhatsAppConnector, postCallNoteToDeskcomm, type CallNoteFailure, type WhatsAppConnector } from "@deskvoice/tools";
import type { Routine } from "../types";

/**
 * O resumo da ligação como nota interna no DeskcommCRM (issue #330, fatia 3).
 *
 * Desligado de fábrica (`deskcomm.call_note`). Ligado, e com o conector `deskcomm` apontando para o
 * CRM (`crmUrl`), cada ligação com resumo deixa uma nota na conversa de quem ligou, no CRM. Vai só o
 * que o painel já mostra no topo da ligação: direção, hora, duração e o resumo. A transcrição e a
 * gravação não saem.
 */

/**
 * Põe na fila a nota da ligação, dentro da transação de `summarize_call`, depois de o resumo ser
 * gravado. Uma vez por ligação: a tarefa, ou o desfecho dela na linha do tempo, é a marca. A tarefa
 * concluída sai na faxina de 7 dias; o evento fica.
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

/** A nota como o CRM vai mostrar: uma linha de cabeçalho e o resumo. Hora em UTC, com o fuso escrito. */
export function noteBody(row: Pick<NoteRow, "direction" | "started_at" | "ended_at" | "summary" | "language">): string {
  const words = HEADER[spokenLanguageOf(row.language)];
  const minutes = row.ended_at ? Math.max(1, Math.round((row.ended_at.getTime() - row.started_at.getTime()) / 60000)) : null;
  const when = `${row.started_at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const header = [words.title, row.direction === "inbound" ? words.inbound : words.outbound, when, ...(minutes === null ? [] : [words.minutes(minutes)])].join(" · ");
  return `${header}\n\n${row.summary ?? ""}`.slice(0, DESKCOMM_NOTE_MAX);
}

/**
 * Grava a nota no CRM. Cada tentativa deixa `crm_note_sent` ou `crm_note_failed` na linha do tempo,
 * com o motivo. Só a falha que pode passar sozinha, e que não arrisca nota duplicada, volta à fila.
 * A que pode ter gravado a nota (`uncertain`) não é repetida.
 *
 * O conector que deixou de ser o `deskcomm` com o CRM conta como opção desligada: a tela só mostra o
 * interruptor com esse conector, e a opção ligada por baixo não pode virar um cartão de falha em toda
 * ligação, sem lugar para desligar. Fica `crm_note_skipped`, que não é falha. A chave continua
 * gravada e volta a valer, à vista, quando o conector do CRM voltar.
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
