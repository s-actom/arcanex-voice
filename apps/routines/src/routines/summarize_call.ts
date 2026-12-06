import { enqueueTask, withOrg, type CallStatus, type OrgQuery } from "@deskvoice/core";
import { hasWhatsAppConnector } from "@deskvoice/tools";
import {
  ANALYSIS_SETTING,
  AUTO_TRANSCRIPTION_SETTING,
  OUTCOME_SETTING,
  TRANSCRIPTION_SETTING,
  analysisEnabledOf,
  autoTranscriptionEnabledOf,
  outcomeEnabledOf,
  transcriptionEnabledOf,
} from "@deskvoice/voice-engine";
import type { Routine } from "../types";
import { enqueueCrmNote } from "./deliver_crm_note";
import { enqueueCallReports } from "./deliver_webhook";
import { hasSpeech } from "./transcribe_call";

export interface CallDigest {
  status: CallStatus;
  endReason: string | null;
  turns: { speaker: "user" | "agent"; text: string }[];
  toolsUsed: string[];
}

const OUTCOME: Record<CallStatus, string> = {
  ringing: "still ringing",
  in_progress: "still in progress",
  transferred: "transferred to a person",
  completed: "completed",
  failed: "failed",
  refused: "refused",
};
const EDGE_TURNS = 3;
const MAX_TURN_CHARS = 200;

const line = (turn: CallDigest["turns"][number]): string => {
  const text = turn.text.length > MAX_TURN_CHARS ? `${turn.text.slice(0, MAX_TURN_CHARS)}…` : turn.text;
  return `${turn.speaker === "user" ? "Caller" : "Agent"}: ${text}`;
};

/**
 * Deterministic extractive summary of the outcome, opening and closing utterances, and used tools.
 * To add an LLM-written summary, select a separate `(digest) => text` function from organization
 * configuration. `CallDigest` already contains its inputs.
 */
export function extractiveSummary(digest: CallDigest): string {
  const parts = [`Outcome: ${OUTCOME[digest.status]}${digest.endReason ? ` (${digest.endReason})` : ""}.`];
  if (digest.turns.length === 0) {
    parts.push("No speech was transcribed.");
  } else if (digest.turns.length <= EDGE_TURNS * 2) {
    parts.push("Conversation:", ...digest.turns.map(line));
  } else {
    parts.push("Beginning of the conversation:", ...digest.turns.slice(0, EDGE_TURNS).map(line));
    parts.push(`End of the conversation (${digest.turns.length} turns total):`, ...digest.turns.slice(-EDGE_TURNS).map(line));
  }
  if (digest.toolsUsed.length > 0) parts.push(`Tools used: ${digest.toolsUsed.join(", ")}.`);
  return parts.join("\n");
}

/**
 * The owner or first admin with a saved WhatsApp number can receive the summary. A support
 * membership cannot.
 */
async function ownerToNotify(q: OrgQuery): Promise<string | null> {
  const row = await q.one<{ whatsapp_e164: string }>(
    `select whatsapp_e164 from users
      where kind = 'member' and role in ('owner', 'admin') and whatsapp_e164 is not null
      order by case when role = 'owner' then 0 else 1 end, created_at
      limit 1`,
  );
  return row?.whatsapp_e164 ?? null;
}

// Enables the notification in Settings → WhatsApp. It is off when the setting is absent.
export const OWNER_NOTICE_SETTING = "whatsapp.notify_owner_on_call_end";
// WhatsApp is external to the installation. Use a fixed body without caller speech or number, like
// `WHATSAPP_BODY` in `follow_up.ts` . The summary stays in the dashboard.
export const OWNER_NOTICE_BODY = "A call ended. Read the summary in Arcanex Voice.";

/**
 * Notifies the operator on WhatsApp that a call ended. Requires the dashboard setting to be on, a
 * configured connector, and a recipient with a saved number. Otherwise the summary stays in the
 * dashboard. The conditional `update` of `owner_notified_at` lets only its winner create the
 * notification when the queue reruns `summarize_call` . A duplicate WhatsApp message cannot be
 * undone.
 */
async function notifyOwner(q: OrgQuery, callId: string, now: Date): Promise<void> {
  const enabled = await q.one<{ value: unknown }>("select value from settings where key = $1", [OWNER_NOTICE_SETTING]);
  if (enabled?.value !== true || !(await hasWhatsAppConnector(q))) return;
  const target = await ownerToNotify(q);
  if (target === null) return;
  const claimed = await q.one<{ id: string }>("update calls set owner_notified_at = $2 where id = $1 and owner_notified_at is null returning id", [callId, now]);
  if (!claimed) return;
  const notification = await q.one<{ id: string }>(
    "insert into notifications (organization_id, call_id, channel, target, body, created_at) values ($1, $2, 'whatsapp', $3, $4, $5) returning id",
    [q.organizationId, callId, target, OWNER_NOTICE_BODY, now],
  );
  if (!notification) throw new Error(`Notification for call ${callId} was not created`);
  await enqueueTask(q, { kind: "deliver_notification", payload: { notificationId: notification.id }, callId, runAt: now });
}

const routine: Routine = {
  kind: "summarize_call",
  async run(task, deps) {
    const { callId } = task;
    if (callId === null) throw new Error("summarize_call needs a task with callId");
    await withOrg(deps.db, task.organizationId, async (q) => {
      const call = await q.one<{ status: CallStatus; end_reason: string | null }>("select status, end_reason from calls where id = $1", [callId]);
      if (!call) throw new Error(`Call ${callId} not found`);
      const events = await q.many<{ kind: string; text: string | null; name: string | null }>(
        `select kind, payload->>'text' as text, payload->>'name' as name from call_events
          where call_id = $1 and kind in ('transcript_user', 'transcript_agent', 'tool_called') order by id`,
        [callId],
      );
      const turns = events.flatMap((event) =>
        event.kind !== "tool_called" && event.text ? [{ speaker: event.kind === "transcript_user" ? ("user" as const) : ("agent" as const), text: event.text }] : [],
      );
      const toolsUsed = [...new Set(events.flatMap((event) => (event.kind === "tool_called" && event.name ? [event.name] : [])))];
      const summary = extractiveSummary({ status: call.status, endReason: call.end_reason, turns, toolsUsed });
      // A call erased at the data subject's request gets no summary, notification, or outcome. The
      // `update` locks the row, so it writes nothing if erasure committed after the transcript was
      // read.
      const written = await q.exec("update calls set summary = $2 where id = $1 and erased_at is null", [callId, summary]);
      if (written === 0) return;
      const settings = await q.many<{ key: string; value: unknown }>("select key, value from settings where key = any($1)", [
        [OUTCOME_SETTING, ANALYSIS_SETTING, TRANSCRIPTION_SETTING, AUTO_TRANSCRIPTION_SETTING],
      ]);
      const valueOf = (key: string): unknown => settings.find((row) => row.key === key)?.value;
      // If the call ended with no speech and automatic transcription is enabled, with permission
      // for audio to leave (`calls.transcription_enabled`), queue the recording now. Outcome
      // classification and notification wait. Transcription enqueues this summary again so both
      // happen on the second pass with the text. Classifying now would pay for an empty
      // conversation. Notifying now would send the owner to an empty summary. The existing
      // transcription task marks that the recording was already requested and prevents an endless
      // queue cycle. The mark lasts until the runner's 7-day cleanup removes the completed task.
      // Only transcription requests this summary again, so nothing asks for it after cleanup.
      if (transcriptionEnabledOf(valueOf(TRANSCRIPTION_SETTING)) && autoTranscriptionEnabledOf(valueOf(AUTO_TRANSCRIPTION_SETTING))) {
        const asked = await q.one<{ n: number }>("select count(*)::int as n from tasks where call_id = $1 and kind = 'transcribe_call'", [callId]);
        if ((asked?.n ?? 0) === 0 && !(await hasSpeech(q, callId))) {
          await enqueueTask(q, { kind: "transcribe_call", payload: {}, callId });
          return;
        }
      }
      await notifyOwner(q, callId, deps.clock.now());
      // Creates the CRM note when enabled by the organization. It includes the summary and can be
      // queued before analysis.
      await enqueueCrmNote(q, callId, deps.clock.now());
      // The agent engine processes outcome classification and analysis in one paid request. Queue
      // the routine separately so summarization can finish without a provider. Nothing queues if
      // both settings are off, which is the default.
      const outcomeOn = outcomeEnabledOf(valueOf(OUTCOME_SETTING));
      const analysisOn = analysisEnabledOf(valueOf(ANALYSIS_SETTING));
      // Webhook reports are queued after analysis if it runs, or from here if it does not.
      if (outcomeOn || analysisOn) await enqueueTask(q, { kind: "classify_call_outcome", payload: {}, callId });
      else await enqueueCallReports(q, callId, deps.clock.now());
    });
  },
};

export default routine;
