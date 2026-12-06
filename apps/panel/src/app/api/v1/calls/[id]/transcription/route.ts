import { readFile, stat } from "node:fs/promises";
import { DEFAULT_SPOKEN_LANGUAGE, SPEND_CAP_REACHED, TRANSCRIPT_RETENTION_SETTING, decryptSecret, enqueueTask, lockCall, recordEvent, recordingPath, spendCapReached, transcriptRetentionOf, type OrgQuery } from "@deskvoice/core";
// Import by file path because the package index loads directory discovery, which Next does not support.
import { MICROCENTS_PER_CENT } from "@deskvoice/voice-engine/pricing";
import { recordingSideEstimate, splitRecording } from "@deskvoice/voice-engine/transcription";
import { TRANSCRIPTION_SETTING, transcriptionEnabledOf, type RecordingTranscriber, type TranscribeResult } from "@deskvoice/voice-engine/types";
import { ApiError, handle, notFound } from "../../../../../../server/context";
import { engineKeySetting, listEngines } from "../../../../../../server/pieces";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Use the recording's duration in the provider request-limit error. Use the same wording whether the limit
 * is determined from file size alone or after separating the channels.
 */
const tooLong = (transcriber: RecordingTranscriber, sideBytes: number, seconds: number): ApiError =>
  new ApiError(409, "transcription_too_long", `The recording is longer than the provider accepts in one request (about ${Math.floor((transcriber.maxAudioBytes / sideBytes) * (seconds / 60))} minutes).`);

type Speaker = "user" | "agent";
interface Turn {
  speaker: Speaker;
  text: string;
}
interface Reply {
  cached: boolean;
  turns: Turn[];
}
interface Pending {
  engineId: string;
  transcriber: RecordingTranscriber;
  /** The key is encrypted at rest. The plaintext exists only in memory during the request. */
  stored: string;
  sides: Array<{ speaker: Speaker; audio: Uint8Array }>;
  seconds: number;
  language: string;
  /** Timestamp utterances at the call's end so retention removes the transcript with the rest of the call. */
  at: Date;
}

const KIND: Record<Speaker, "transcript_user" | "transcript_agent"> = { user: "transcript_user", agent: "transcript_agent" };

/**
 * Check whether the call can receive a transcript before calling the provider and again in the write
 * transaction, locking the row with `lockCall`. This makes the write honor any deletion or retention cutoff
 * that occurred while waiting for the provider.
 */
async function refusal(q: OrgQuery, callId: string, startedAt: Date, now: Date): Promise<ApiError | null> {
  if ((await lockCall(q, callId)).erased) return new ApiError(409, "transcription_call_erased", "This call was erased at the data subject's request and gets no new text.");
  const retention = transcriptRetentionOf((await q.one<{ value: unknown }>("select value from settings where key = $1", [TRANSCRIPT_RETENTION_SETTING]))?.value);
  // Use the purge cutoff (`purge_transcripts`). Calls started before it have already lost their transcript.
  if (retention !== null && startedAt.getTime() < now.getTime() - retention * DAY_MS) {
    return new ApiError(409, "transcription_outside_retention", "This call is older than the transcript retention period and gets no new text.");
  }
  return null;
}

/** The call's transcribed utterances and whether each came from this route (`source: "stt"`). */
const spokenOf = (q: OrgQuery, callId: string) =>
  q.many<{ kind: string; text: string; stt: boolean }>(
    `select kind, payload->>'text' as text, coalesce(payload->>'source' = 'stt', false) as stt from call_events
      where call_id = $1 and kind in ('transcript_user', 'transcript_agent') and coalesce(payload->>'text', '') <> '' order by id`,
    [callId],
  );

const turnsOf = (rows: Array<{ kind: string; text: string }>): Turn[] => rows.map((row) => ({ speaker: row.kind === "transcript_user" ? "user" : "agent", text: row.text }));

/**
 * Transcribe a call recording that has no transcript, such as voicemail or a call with a missing or failed
 * engine. Process one side at a time. The caller channel becomes `transcript_user` and the agent channel
 * becomes `transcript_agent`, both with `source: "stt"`.
 *
 * Off by default (`calls.transcription_enabled`) and restricted to users with configuration access. The
 * audio goes to the engine's provider and the request incurs a charge using the organization's key.
 * Repeating the request returns the existing transcript without calling the provider. The charge counts
 * toward the ledger, call cost, and agent cap.
 */
export const POST = handle(
  {
    configure: true,
    after: async (pending: Pending | Reply, { params, deps, org }): Promise<Reply> => {
      if (!("transcriber" in pending)) return pending;
      const callId = params.id ?? "";
      const apiKey = decryptSecret(pending.stored, deps.secretKey);
      // Run outside the transaction. The provider takes seconds, and a database connection should not wait
      // for it.
      const results: Array<{ speaker: Speaker; result: TranscribeResult }> = [];
      for (const side of pending.sides) {
        results.push({ speaker: side.speaker, result: await pending.transcriber.transcribe(apiKey, { audio: side.audio, seconds: pending.seconds, language: pending.language }, { fetch: deps.fetch }) });
      }

      const now = deps.clock.now();
      const outcome = await org(async (q): Promise<Reply | ApiError> => {
        const input = results.reduce((sum, { result }) => sum + (result.usage.inputTokens ?? 0) + (result.usage.textInputTokens ?? 0) + (result.usage.cachedInputTokens ?? 0), 0);
        const output = results.reduce((sum, { result }) => sum + (result.usage.outputTokens ?? 0) + (result.usage.textOutputTokens ?? 0), 0);
        const cents = results.reduce((sum, { result }) => sum + result.costCents, 0);
        // Always do this, even for zero cost. `update` locks the call row until commit. A concurrent request
        // waits here and then sees the transcript written by the first request, as checked below.
        await q.exec("update calls set cost_cents = cost_cents + $2 where id = $1", [callId, cents]);
        // Record the provider's charge in the ledger even when no transcript was produced.
        if (input > 0 || output > 0 || cents > 0) {
          await q.exec("insert into usage_ledger (organization_id, call_id, engine, input_tokens, output_tokens, cost_cents, cost_microcents, at) values ($1, $2, $3, $4, $5, $6, $7, $8)", [
            q.organizationId,
            callId,
            pending.engineId,
            input,
            output,
            cents,
            // The transcription price arrives in whole cents. Its equivalent in microcents lets the ledger
            // use the same precise unit as other charges and keeps fractions in classification.
            Math.round(cents * MICROCENTS_PER_CENT),
            now,
          ]);
        }
        // On failure, record a timeline event with the reason and without audio or utterances. The ledger
        // records the charge, and the timeline records why no transcript was produced. A call deleted at the
        // data subject's request gets no new records, even ones without personal data.
        const failed = results.find(({ result }) => !result.ok)?.result;
        if (failed && !failed.ok) {
          if (!(await lockCall(q, callId)).erased) {
            await recordEvent(q, callId, "transcription_failed", { reason: failed.failure, status: failed.status, engine: pending.engineId, model: pending.transcriber.model }, now);
          }
          return new ApiError(502, "transcription_failed", `The provider did not transcribe the recording (${failed.failure}${failed.status === null ? "" : `, HTTP ${failed.status}`}).`);
        }

        const call = await q.one<{ started_at: Date }>("select started_at from calls where id = $1", [callId]);
        if (!call) return notFound();
        const refused = await refusal(q, callId, call.started_at, now);
        if (refused) return refused;

        // Another request wrote a transcript while this one waited for the provider. Use the existing
        // transcript.
        const already = await spokenOf(q, callId);
        if (already.some((row) => row.stt)) return { cached: true, turns: turnsOf(already.filter((row) => row.stt)) };
        if (already.length > 0) return new ApiError(409, "transcription_has_text", "This call already has a transcript.");

        const turns = results.flatMap(({ speaker, result }) => (result.ok && result.text !== "" ? [{ speaker, text: result.text }] : []));
        if (turns.length === 0) return new ApiError(422, "transcription_no_speech", "The provider found no speech in the recording.");
        for (const turn of turns) {
          await recordEvent(q, callId, KIND[turn.speaker], { text: turn.text, source: "stt", engine: pending.engineId, model: pending.transcriber.model, transcribedAt: now.toISOString() }, pending.at);
        }
        // The summary was generated without any utterances. Regenerate it with the new transcript, then
        // regenerate the outcome if enabled.
        await enqueueTask(q, { kind: "summarize_call", payload: {}, callId });
        return { cached: false, turns };
      });
      if (outcome instanceof ApiError) throw outcome;
      return outcome;
    },
  },
  async ({ q, params, deps }): Promise<Pending | Reply> => {
    const callId = params.id ?? "";
    const enabled = await q.one<{ value: unknown }>("select value from settings where key = $1", [TRANSCRIPTION_SETTING]);
    if (!transcriptionEnabledOf(enabled?.value)) {
      throw new ApiError(409, "transcription_disabled", "Recording transcription is off. Turn it on in Settings → Outcome, analysis and transcription.");
    }

    const call = await q.one<{ engine: string | null; agent_id: string | null; started_at: Date; ended_at: Date | null; cost_cents: number }>(
      "select engine, agent_id, started_at, ended_at, cost_cents from calls where id = $1",
      [callId],
    );
    if (!call) throw notFound();
    const now = deps.clock.now();
    const refused = await refusal(q, callId, call.started_at, now);
    if (refused) throw refused;

    const spoken = await spokenOf(q, callId);
    const done = spoken.filter((row) => row.stt);
    if (done.length > 0) return { cached: true, turns: turnsOf(done) };
    if (spoken.length > 0) throw new ApiError(409, "transcription_has_text", "This call already has a transcript.");

    const engine = (await listEngines()).find((candidate) => candidate.id === call.engine);
    const transcriber = engine?.transcription;
    if (!engine || !transcriber) throw new ApiError(409, "transcription_engine_unsupported", "The voice engine of this call does not transcribe recordings.");
    const stored = await q.one<{ value: unknown }>("select value from settings where key = $1", [engineKeySetting(engine.id)]);
    if (typeof stored?.value !== "string") throw new ApiError(409, "engine_not_configured", "The voice engine of this call has no key.");

    const agent = call.agent_id ? await q.one<{ cost_ceiling_cents: number; language: string }>("select cost_ceiling_cents, language from agents where id = $1", [call.agent_id]) : null;
    // Use the same cap as voice and call outcome processing. Zero means "sem teto". A call that reaches the
    // cap incurs no further charges. ponytail: check spend to date without estimating the per-minute
    // transcription charge.
    if (agent && agent.cost_ceiling_cents > 0 && call.cost_cents >= agent.cost_ceiling_cents) {
      throw new ApiError(409, "transcription_cost_ceiling", "This call already reached the agent's cost ceiling.");
    }
    // Enforce the organization's monthly cap through the same gate as calls. Do not send the request once at
    // the cap.
    if ((await spendCapReached(q, now)).reached) {
      throw new ApiError(409, SPEND_CAP_REACHED, "This organization reached its monthly spending cap. The installation administration can change the cap.");
    }

    const recording = recordingPath(deps.recordingsDir, q.organizationId, callId);
    // Use the file size to check whether the recording fits in a provider request. Check before `readFile`
    // to avoid loading a recording that will be rejected.
    const fileBytes = await stat(recording).then((info) => info.size).catch(() => null);
    if (fileBytes === null) throw new ApiError(404, "transcription_no_recording", "This call has no recording.");
    const estimate = recordingSideEstimate(fileBytes);
    if (estimate && estimate.sideBytes > transcriber.maxAudioBytes) throw tooLong(transcriber, estimate.sideBytes, estimate.seconds);
    const wav = await readFile(recording).catch(() => null);
    if (!wav) throw new ApiError(404, "transcription_no_recording", "This call has no recording.");
    const sides = splitRecording(new Uint8Array(wav));
    if (!sides) throw new ApiError(422, "transcription_unreadable", "The recording is not the stereo file the recorder writes.");
    // Check the limit again after separating the actual channels. A WAV outside the recorder's canonical
    // format can pass the size check and be rejected here.
    if (sides.sideBytes > transcriber.maxAudioBytes) throw tooLong(transcriber, sides.sideBytes, sides.seconds);
    const audio = [
      { speaker: "user" as const, audio: sides.caller },
      { speaker: "agent" as const, audio: sides.agent },
    ].flatMap((side) => (side.audio ? [{ speaker: side.speaker, audio: side.audio }] : []));
    if (audio.length === 0) throw new ApiError(422, "transcription_no_speech", "The recording is silent.");

    return { engineId: engine.id, transcriber, stored: stored.value, sides: audio, seconds: sides.seconds, language: agent?.language ?? DEFAULT_SPOKEN_LANGUAGE, at: call.ended_at ?? call.started_at };
  },
);
