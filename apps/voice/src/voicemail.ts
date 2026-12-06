import { rm } from "node:fs/promises";
import { enqueueTask, recordEvent, recordingPath, withOrg, type Clock, type Db, type VoicemailLanguage } from "@deskvoice/core";
import { messageOf, silentLogger, type Logger } from "./log";
import { panelNotice } from "./panel-notice";
import { readRecordedSpeech } from "./recorded-speech";
import { MIN_FREE_BYTES_TO_RECORD, freeBytes, startRecording, type Recording, type RecordingFailureReason, type RecordingOutcome } from "./recording";
import { SAMPLE_RATE, realSchedule, type CallTransport, type Schedule } from "./transport";

/**
 * Records a voicemail when nobody can answer (issue #166, decision 0018). Use it for `no_agent` or
 * `agent_disabled` only if voicemail and organization recording are enabled. Voicemail has its own
 * concurrency cap separate from agent calls (`inboundLimitReached`). The caller hears the recorded
 * prompt in the voicemail language, then a beep. Exclude anything the caller says before the prompt
 * finishes. The transport sends 20 ms frames in realtime and its `drained` result tells us when the
 * prompt has played. The voicemail duration cap starts then. Store it as a normal call recording
 * (`recordingPath`) so dashboard playback, retention, and erasure use the existing path. The prompt
 * occupies the agent channel so the recording reflects what the caller heard.
 */
export type VoicemailReason = "no_agent" | "agent_disabled";

/** Data the call carries until AudioSocket connects. */
export interface VoicemailJob {
  reason: VoicemailReason;
  maxSeconds: number;
  language: VoicemailLanguage;
}

/** Silence after the last speech that ends the voicemail. */
export const VOICEMAIL_SILENCE_MS = 4000;
/** Minimum detectable speech for a voicemail so line noise does not create one. */
export const VOICEMAIL_MIN_SPEECH_MS = 500;
/** Peak amplitude required for a frame to count as speech (PCM16, maximum 32767). */
export const SPEECH_PEAK = 1200;
/**
 * Time allowed for answering, opening the file, and playing the prompt, which takes under 10 s in
 * every language (`voicemail.test.ts`), in addition to the voicemail limit. The real transport's
 * `drained` also resolves on a dropped connection. This deadline prevents a hang while setting up
 * the voicemail.
 */
export const BEFORE_MESSAGE_MS = 20_000;

const NOTICE_DIR = new URL("../assets/voicemail-notice/", import.meta.url);

/** Recorded prompt in playable line format (`readRecordedSpeech`). */
export function voicemailNotice(language: VoicemailLanguage): Promise<Buffer> {
  return readRecordedSpeech(NOTICE_DIR, "voicemail notice", language);
}

export interface VoicemailDeps {
  db: Db;
  clock: Clock;
  /** Recordings directory. Without it there is nowhere to save a voicemail, so end the call. */
  recordingsDir?: string;
  schedule?: Schedule;
  log?: Logger;
}

/**
 * Voicemail needs to know when the prompt has played. `drained` resolves after queued `sendAudio`
 * completes or the call drops. The Asterisk transport offers `AudioSocketConnection.drained`. Only
 * phone-line calls use voicemail.
 */
export type VoicemailTransport = CallTransport & { drained(): Promise<void> };

export interface VoicemailInput extends VoicemailJob {
  organizationId: string;
  callId: string;
  transport: VoicemailTransport;
}

export interface VoicemailOutcome {
  status: "completed" | "failed";
  /** Stored call outcome, `voicemail` or `voicemail_failed`. */
  endReason: string;
  /** O que encerrou o recado: `silence`, `max_duration`, `caller_hangup`, `shutdown`, `record_failed`. */
  cause: string;
  /** Sobrou recado de verdade (fala acima de `VOICEMAIL_MIN_SPEECH_MS`). */
  left: boolean;
  /** Seconds of caller audio recorded after the prompt, including silence. */
  recordedSeconds: number;
  /** The saved voicemail file, if any. */
  file: string | null;
}

export interface VoicemailSession {
  /** Resolves when voicemail is finished and all results have been saved. Never rejects. */
  done: Promise<VoicemailOutcome>;
  /** Ends voicemail externally when the process exits. */
  stop(reason: string): void;
}

interface Ending {
  /** Voicemail stop reason for the event. The call's `end_reason` contains its voicemail outcome. */
  cause: string;
  callerGone?: boolean;
  /** When voicemail cannot be recorded, end the call as failed with the reason. */
  failure?: { reason: string; error: string };
}

/**
 * Play a 400 ms beep at 700 Hz just after the prompt to tell the caller to speak. This is distinct
 * from the three 160 ms, 480 Hz tones in `failureTone`.
 */
export function voicemailPrompt(): Buffer {
  const beepMs = 400;
  const samples = (beepMs * SAMPLE_RATE) / 1000;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    pcm.writeInt16LE(Math.round(6000 * Math.sin((2 * Math.PI * 700 * i) / SAMPLE_RATE)), i * 2);
  }
  return pcm;
}

/** Detect speech from PCM16 peak amplitude. */
export function hasSpeech(pcm16_8k: Buffer): boolean {
  for (let i = 0; i + 1 < pcm16_8k.length; i += 2) {
    if (Math.abs(pcm16_8k.readInt16LE(i)) >= SPEECH_PEAK) return true;
  }
  return false;
}

const ms = (bytes: number): number => (bytes / 2 / SAMPLE_RATE) * 1000;

/** The dashboard notice lets someone discover the voicemail without looking through Calls. */
function noticeOf(outcome: Pick<VoicemailOutcome, "status" | "left" | "recordedSeconds">, from: string | null, to: string | null): string {
  const caller = from ?? "a hidden number";
  const line = to ?? "a linha";
  if (outcome.status === "failed") return `Voicemail answered a call from ${caller} to ${line} but could not record the message. Check the server’s free disk space.`;
  if (!outcome.left) return `Voicemail answered a call from ${caller} to ${line}. The caller left no message.`;
  return `New voicemail from ${caller} to ${line} (${Math.round(outcome.recordedSeconds)} s). Listen in Calls.`;
}

export function startVoicemailSession(deps: VoicemailDeps, input: VoicemailInput): VoicemailSession {
  const { db, clock } = deps;
  const schedule = deps.schedule ?? realSchedule;
  const log: Logger = (level, message, fields) => (deps.log ?? silentLogger)(level, message, { callId: input.callId, ...fields });
  const { organizationId, callId, transport } = input;
  const dir = deps.recordingsDir;
  const maxMs = input.maxSeconds * 1000;

  let ending = false;
  // Start recording caller audio only after the prompt has played.
  let listening = false;
  let recordedBytes = 0;
  let speechBytes = 0;
  let recorder: Recording | undefined;
  let cancelSilence: (() => void) | undefined;
  const cancelTimers: Array<() => void> = [];
  let resolveDone: (outcome: VoicemailOutcome) => void = () => undefined;
  const done = new Promise<VoicemailOutcome>((resolve) => (resolveDone = resolve));
  let beginSettled: () => void = () => undefined;
  let openSettled: () => void = () => undefined;
  const begun = new Promise<void>((resolve) => (beginSettled = resolve));
  const opened = new Promise<void>((resolve) => (openSettled = resolve));
  let from: string | null = null;
  let to: string | null = null;

  const leftOf = (): boolean => speechBytes >= (VOICEMAIL_MIN_SPEECH_MS / 1000) * SAMPLE_RATE * 2;

  /**
   * Finalize once for silence, duration cap, caller hang-up, recorder failure, or shutdown. Close
   * the file, record the result, notify the dashboard, queue the summary, and release the line even
   * on database failure.
   */
  async function finish(end: Ending): Promise<void> {
    if (ending) return;
    ending = true;
    cancelSilence?.();
    for (const cancel of cancelTimers) cancel();

    // The call row and recording-open result must exist before finalization, because the caller may
    // hang up immediately on answer.
    await begun;
    await opened;

    const left = leftOf();
    let failure = end.failure;
    let file: string | null = null;
    let saved: RecordingOutcome | false = false;
    if (recorder) {
      try {
        saved = await recorder.finish();
        if (saved && saved.sha256Error !== undefined) log("error", "could not compute the recording fingerprint", { error: saved.sha256Error });
        if (saved && left && dir) file = recordingPath(dir, organizationId, callId);
        // Delete recordings without speech and report that the caller did not speak.
        if (saved && !left && dir) await rm(recordingPath(dir, organizationId, callId), { force: true });
      } catch (error) {
        // A mid-recording write failure or full disk means there is no voicemail.
        failure ??= { reason: "write_failed", error: messageOf(error) };
      }
    }
    const status = failure ? "failed" : "completed";
    // Set the call `end_reason` to `voicemail`. The event records silence, duration cap, or caller
    // hang-up as the voicemail stop reason.
    const endReason = failure ? "voicemail_failed" : "voicemail";
    const recordedSeconds = Math.round(ms(recordedBytes)) / 1000;
    const outcome: VoicemailOutcome = { status, endReason, cause: end.cause, left: left && !failure, recordedSeconds, file: failure ? null : file };

    try {
      await withOrg(db, organizationId, async (q) => {
        await q.exec("update calls set status = $2, end_reason = $3, ended_at = $4 where id = $1", [callId, status, endReason, clock.now()]);
        if (failure) await recordEvent(q, callId, "voicemail_failed", { reason: failure.reason, error: failure.error, refused_for: input.reason }, clock.now());
        // `recorded` says whether audio remains on disk. `left` says whether it contains a
        // voicemail with speech.
        else await recordEvent(q, callId, "voicemail_left", { left, recorded: file !== null, recordedSeconds, file, reason: input.reason, cause: end.cause }, clock.now());
        await recordEvent(q, callId, "call_ended", { status, reason: endReason, costCents: 0, seconds: recordedSeconds }, clock.now());
        await panelNotice(q, clock, callId, noticeOf(outcome, from, to));
        // Use the normal completed-call path. It produces the summary, automatic transcription if
        // enabled using the number agent's key, and notification to the responsible operator.
        const taskId = await enqueueTask(q, { kind: "summarize_call", payload: {}, callId, runAt: clock.now() });
        await recordEvent(q, callId, "task_queued", { taskId, kind: "summarize_call" }, clock.now());
        const reviewId = await enqueueTask(q, { kind: "review_call", payload: {}, callId, runAt: clock.now() });
        await recordEvent(q, callId, "task_queued", { taskId: reviewId, kind: "review_call" }, clock.now());
        // Fingerprint only a retained file. There is nothing to verify after silent audio is
        // removed.
        if (saved && file) await recordEvent(q, callId, "recording_saved", { bytes: saved.bytes, sha256: saved.sha256 }, clock.now());
      });
    } catch (error) {
      log("error", "could not record the end of the voicemail", { error: messageOf(error) });
    }

    // Release the phone line even if the database write failed.
    try {
      if (end.callerGone) await transport.close();
      else await transport.hangup();
    } catch (error) {
      log("error", "could not release the telephony side of the voicemail", { error: messageOf(error) });
    }
    resolveDone(outcome);
  }

  /** Mark the call accepted (`in_progress`) with answer time and event. */
  async function start(): Promise<void> {
    try {
      await withOrg(db, organizationId, async (q) => {
        const call = await q.one<{ from_e164: string | null; to_e164: string | null }>("select from_e164, to_e164 from calls where id = $1", [callId]);
        from = call?.from_e164 ?? null;
        to = call?.to_e164 ?? null;
        await q.exec("update calls set status = 'in_progress', answered_at = $2 where id = $1", [callId, clock.now()]);
        await recordEvent(q, callId, "call_started", { direction: "inbound", from, to, voicemail: input.reason, language: input.language }, clock.now());
      });
    } catch (error) {
      log("error", "could not record the start of the voicemail", { error: messageOf(error) });
    } finally {
      beginSettled();
    }
  }

  /**
   * Open the file and load the prompt. Without a directory, space, or prompt, end with the actual
   * reason before recording anything.
   */
  async function open(): Promise<{ notice: Buffer } | { failure: { reason: string; error: string } }> {
    try {
      if (!dir) return { failure: { reason: "unavailable", error: "RECORDINGS_DIR is not configured" } };
      const free = await freeBytes(dir);
      if (free < MIN_FREE_BYTES_TO_RECORD) return { failure: { reason: "low_disk", error: `${free} bytes free` } };
      const notice = Buffer.concat([await voicemailNotice(input.language), voicemailPrompt()]);
      recorder = await startRecording(recordingPath(dir, organizationId, callId), () => clock.now().getTime(), {
        onFailure: (reason: RecordingFailureReason, error: Error) => {
          log("error", "the voicemail recording failed; the call ends", { reason, error: error.message });
          void finish({ cause: "record_failed", failure: { reason, error: error.message } });
        },
      });
      return { notice };
    } catch (error) {
      return { failure: { reason: "unavailable", error: messageOf(error) } };
    } finally {
      openSettled();
    }
  }

  async function run(): Promise<void> {
    const prepared = await open();
    if ("failure" in prepared) return finish({ cause: "record_failed", failure: prepared.failure });
    // If the caller hung up while the file opened, skip playing the prompt.
    if (ending) return;
    // Record the prompt on the agent channel like agent speech in a conversation.
    recorder?.agent(prepared.notice);
    transport.sendAudio(prepared.notice);
    await transport.drained();
    if (ending) return;
    listening = true;
    // Start the voicemail duration limit after the prompt finishes.
    cancelTimers.push(schedule(() => void finish({ cause: "max_duration" }), maxMs));
    log("info", "voicemail recording started", { reason: input.reason, maxSeconds: input.maxSeconds, language: input.language });
  }

  const ingest = (pcm: Buffer): void => {
    // Before the prompt finishes, do not record caller audio or count it.
    if (ending || !listening || !recorder) return;
    recordedBytes += pcm.length;
    recorder.caller(pcm);
    if (!hasSpeech(pcm)) return;
    speechBytes += pcm.length;
    // Each speech frame resets the silence timer so voicemail does not end in the middle of an
    // utterance.
    cancelSilence?.();
    cancelSilence = schedule(() => void finish({ cause: "silence" }), VOICEMAIL_SILENCE_MS);
  };

  transport.onHangup(() => void finish({ cause: "caller_hangup", callerGone: true }));
  transport.onAudio(ingest);
  // Arm the timeout before any waiting so the call cannot hang.
  cancelTimers.push(schedule(() => void finish({ cause: "max_duration" }), BEFORE_MESSAGE_MS + maxMs));

  void start();
  void run();

  return { done, stop: (reason) => void finish({ cause: reason }) };
}
