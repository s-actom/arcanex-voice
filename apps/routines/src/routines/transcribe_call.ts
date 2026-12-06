import { readFile, stat } from "node:fs/promises";
import {
  MAX_TASK_ATTEMPTS,
  TRANSCRIPT_RETENTION_SETTING,
  decryptSecret,
  enqueueTask,
  lockCall,
  recordEvent,
  recordingPath,
  SPEND_CAP_REACHED,
  spendCapReached,
  transcriptRetentionOf,
  withOrg,
  type ClaimedTask,
  type OrgQuery,
} from "@deskvoice/core";
import {
  AUTO_TRANSCRIPTION_SETTING,
  MICROCENTS_PER_CENT,
  TRANSCRIPTION_SETTING,
  autoTranscriptionEnabledOf,
  loadEngines,
  transcriptionEnabledOf,
  type RecordingTranscriber,
  type TranscribeResult,
} from "@deskvoice/voice-engine";
// Load by file path as the dashboard does. The package entry point discovers components from the
// directory.
import { recordingSideEstimate, splitRecording } from "@deskvoice/voice-engine/transcription";
import type { Routine, RoutineDeps } from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Uses the same rejection code as the manual button so the timeline uses the same explanation. */
const TOO_LONG = "transcription_too_long";
type Speaker = "caller" | "agent";
const KIND: Record<Speaker, "transcript_user" | "transcript_agent"> = {
  caller: "transcript_user",
  agent: "transcript_agent",
};

/**
 * The call already has speech in the timeline from some source. Use the same rule as the manual
 * transcription endpoint's `spokenOf` . Empty text does not count.
 */
export async function hasSpeech(q: OrgQuery, callId: string): Promise<boolean> {
  const row = await q.one<{ n: number }>(
    "select count(*)::int as n from call_events where call_id = $1 and kind in ('transcript_user', 'transcript_agent') and coalesce(payload->>'text', '') <> ''",
    [callId],
  );
  return (row?.n ?? 0) > 0;
}

interface Pending {
  engineId: string;
  transcriber: RecordingTranscriber;
  /** The encrypted key as stored in the database. Plaintext is held in memory only at request time. */
  stored: string;
  sides: Array<{ speaker: Speaker; audio: Uint8Array }>;
  seconds: number;
  language: string;
  /** Timestamp utterances at the call's end so retention rules apply to the text. */
  at: Date;
}

/**
 * Transcribes a recording for a call that ended without text, such as a voicemail, a call where the
 * realtime engine missed speech, or a call that dropped. `summarize_call` queues this routine
 * before completing summarization so the summary, outcome, and owner notification can use the text.
 * Without it, the dashboard displays an audio recording and an empty transcript. Off by default.
 * Requires both `calls.auto_transcription_enabled` and `calls.transcription_enabled` , which
 * permits sending audio to the provider. Each transcription costs money. Without both settings,
 * pass the task along. Do not throw on provider failure, since retrying would pay again for the
 * same audio. Record the reason in the timeline without speech or audio.
 */
const routine: Routine = {
  kind: "transcribe_call",
  async run(task, deps) {
    try {
      await transcribe(task, deps);
    } catch (cause) {
      // If retries run out without queuing a summary, the owner notification and classification
      // waiting on that second pass never run. On the final attempt, queue the summary even without
      // text. Before that, wait because a later attempt could transcribe the audio and send a
      // notification with the finished summary.
      if (task.attempts >= MAX_TASK_ATTEMPTS && task.callId !== null) {
        const callId = task.callId;
        await withOrg(deps.db, task.organizationId, (q) => enqueueTask(q, { kind: "summarize_call", payload: {}, callId, runAt: deps.clock.now() }));
      }
      throw cause;
    }
  },
};

async function transcribe(task: ClaimedTask, deps: RoutineDeps): Promise<void> {
  const callId = task.callId;
  if (callId === null) throw new Error("transcribe_call needs a task with callId");
  const engines = await loadEngines();

  const pending = await withOrg(deps.db, task.organizationId, async (q): Promise<Pending | null> => {
    const settings = await q.many<{ key: string; value: unknown }>("select key, value from settings where key = any($1)", [
      [TRANSCRIPTION_SETTING, AUTO_TRANSCRIPTION_SETTING, TRANSCRIPT_RETENTION_SETTING],
    ]);
    // Both flags start disabled. Recheck them in case the task was queued before someone turned one
    // off.
    const valueOf = (key: string): unknown => settings.find((row) => row.key === key)?.value;
    if (!transcriptionEnabledOf(valueOf(TRANSCRIPTION_SETTING)) || !autoTranscriptionEnabledOf(valueOf(AUTO_TRANSCRIPTION_SETTING))) return null;

    const call = await q.one<{ agent_id: string | null; started_at: Date; ended_at: Date | null; cost_cents: number }>(
      "select agent_id, started_at, ended_at, cost_cents from calls where id = $1",
      [callId],
    );
    if (!call) throw new Error(`Call ${callId} not found in this organization`);
    if (call.agent_id === null) return null;

    const now = deps.clock.now();
    const retention = transcriptRetentionOf(valueOf(TRANSCRIPT_RETENTION_SETTING));
    // Use the purge cutoff. A call outside retention must not gain text that should already be
    // erased.
    if (retention !== null && call.started_at.getTime() < now.getTime() - retention * DAY_MS) return null;

    // Speech from any source already exists. Realtime speech has no `source` and recorded
    // transcription uses `stt` . Reprocessing would pay again for a transcript already shown in the
    // timeline.
    if (await hasSpeech(q, callId)) return null;

    const agent = await q.one<{ engine: string; cost_ceiling_cents: number; language: string }>(
      "select engine, cost_ceiling_cents, language from agents where id = $1",
      [call.agent_id],
    );
    if (!agent) return null;

    const transcriber = engines.get(agent.engine)?.transcription;
    if (!transcriber) {
      await recordEvent(q, callId, "transcription_failed", { reason: "engine_cannot_transcribe", engine: agent.engine }, now);
      return null;
    }
    // Apply the same spending cap as the rest of the product so this task respects the owner's
    // limit.
    if (agent.cost_ceiling_cents > 0 && call.cost_cents >= agent.cost_ceiling_cents) {
      await recordEvent(q, callId, "transcription_failed", { reason: "cost_ceiling", engine: agent.engine }, now);
      return null;
    }
    // Check the organization monthly cap through the same gate as call entry. At the cap, skip the
    // provider.
    const cap = await spendCapReached(q, now);
    if (cap.reached) {
      await recordEvent(q, callId, "transcription_failed", { reason: SPEND_CAP_REACHED, engine: agent.engine, capCents: cap.capCents }, now);
      return null;
    }

    const stored = await q.one<{ value: unknown }>("select value from settings where key = $1", [`engine.${agent.engine}.api_key`]);
    if (typeof stored?.value !== "string" || stored.value === "") {
      await recordEvent(q, callId, "transcription_failed", { reason: "no_key", engine: agent.engine }, now);
      return null;
    }

    if (deps.recordingsDir === undefined) return null;
    const recording = recordingPath(deps.recordingsDir, task.organizationId, callId);
    // Without a recording there is nothing to transcribe. An unrecorded call is expected.
    const fileBytes = await stat(recording).then((info) => info.size).catch(() => null);
    if (fileBytes === null) return null;
    // Use the same size check as manual transcription before `readFile` . This job runs
    // automatically on calls without text, so never load recordings larger than a provider request
    // into memory.
    const estimate = recordingSideEstimate(fileBytes);
    if (estimate && estimate.sideBytes > transcriber.maxAudioBytes) {
      await recordEvent(q, callId, "transcription_failed", { reason: TOO_LONG, engine: agent.engine }, now);
      return null;
    }
    const wav = await readFile(recording).catch(() => null);
    if (wav === null) return null;
    const sides = splitRecording(wav);
    if (sides === null || sides.caller === null || sides.agent === null) {
      await recordEvent(q, callId, "transcription_failed", { reason: "unreadable_recording", engine: agent.engine }, now);
      return null;
    }
    // Uses one provider request per channel. If either would exceed the limit, no request is sent.
    if (sides.sideBytes > transcriber.maxAudioBytes) {
      await recordEvent(q, callId, "transcription_failed", { reason: TOO_LONG, engine: agent.engine }, now);
      return null;
    }

    if (await lockCall(q, callId).then((row) => row.erased)) return null;

    return {
      engineId: agent.engine,
      transcriber,
      stored: stored.value,
      sides: [
        { speaker: "caller", audio: sides.caller },
        { speaker: "agent", audio: sides.agent },
      ],
      seconds: sides.seconds,
      language: agent.language,
      at: call.ended_at ?? call.started_at,
    };
  });

  if (pending !== null) {
    // Run outside the transaction. A provider can take up to 30 seconds, and keeping the
    // transaction open would hold up the queue.
    const apiKey = decryptSecret(pending.stored, deps.secretKey);
    const results: Array<{ speaker: Speaker; result: TranscribeResult }> = [];
    for (const side of pending.sides) {
      results.push({
        speaker: side.speaker,
        result: await pending.transcriber.transcribe(apiKey, { audio: side.audio, seconds: pending.seconds, language: pending.language }, { fetch: deps.fetch }),
      });
    }

    await withOrg(deps.db, task.organizationId, async (q) => {
      const now = deps.clock.now();
      // Apagamento a pedido do titular que confirmou durante a espera: nada de texto novo.
      if ((await lockCall(q, callId)).erased) return;

      // Include usage in the ledger even when no text was returned because the provider charged.
      // Erased calls were already skipped.
      const input = results.reduce((sum, { result }) => sum + (result.usage.inputTokens ?? 0) + (result.usage.textInputTokens ?? 0) + (result.usage.cachedInputTokens ?? 0), 0);
      const output = results.reduce((sum, { result }) => sum + (result.usage.outputTokens ?? 0) + (result.usage.textOutputTokens ?? 0), 0);
      const cents = results.reduce((sum, { result }) => sum + result.costCents, 0);
      if (input > 0 || output > 0 || cents > 0) {
        await q.exec(
          "insert into usage_ledger (organization_id, call_id, engine, input_tokens, output_tokens, cost_cents, cost_microcents, at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
          [q.organizationId, callId, pending.engineId, input, output, cents, Math.round(cents * MICROCENTS_PER_CENT), now],
        );
        await q.exec("update calls set cost_cents = cost_cents + $2 where id = $1", [callId, cents]);
      }

      const spoken = results.filter((row): row is { speaker: Speaker; result: Extract<TranscribeResult, { ok: true }> } => row.result.ok && row.result.text !== "");
      if (spoken.length === 0) {
        const failed = results.find(({ result }) => !result.ok)?.result;
        const payload = failed && !failed.ok
          ? { reason: failed.failure, status: failed.status, engine: pending.engineId, model: pending.transcriber.model }
          : { reason: "no_speech", engine: pending.engineId, model: pending.transcriber.model };
        await recordEvent(q, callId, "transcription_failed", payload, now);
        return;
      }
      for (const turn of spoken) {
        await recordEvent(q, callId, KIND[turn.speaker], { text: turn.result.text, source: "stt", engine: pending.engineId, model: pending.transcriber.model, transcribedAt: now.toISOString() }, pending.at);
      }
    });
  }

  // Run summarization after the transcript exists, followed by outcome and owner notification.
  // Without any text, run the standard summary the system would have produced without
  // transcription.
  await withOrg(deps.db, task.organizationId, (q) => enqueueTask(q, { kind: "summarize_call", payload: {}, callId, runAt: deps.clock.now() }));
}

export default routine;
