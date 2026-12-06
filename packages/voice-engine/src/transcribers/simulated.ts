import { spokenLanguageOf, type SpokenLanguage } from "@deskvoice/core";
import { z } from "zod";
import { KEY_CHECK_RESULTS, TranscriberOpenError, type StreamingTranscriber, type StreamingTranscription, type StreamingTranscriptionEvents, type TranscriptPiece } from "../types";

/**
 * Simulated transcriber for tests, CI, and the keyless demo. Plays a script of transcript segments
 * without calling a service. Received audio is its clock. A segment emits after `afterAudioMs` of
 * audio with that `endMs` and with `startMs` at the previous final segment's end. `{ fail }` ends
 * the stream with `error` and `closed`. The `refuse` option rejects startup. Emit `usage` once at
 * close for seconds of audio received. Use the script from `createSimulatedTranscriber` first, then
 * the process-wide test script from `setSimulatedTranscriptScript`, then the short demo script. An
 * injected scheduler (`setImmediate` by default) emits segments without reading the wall clock.
 */
const stepSchema = z.union([
  z.strictObject({
    afterAudioMs: z.number().nonnegative(),
    text: z.string(),
    final: z.boolean().optional(),
    alternatives: z.array(z.string()).optional(),
  }),
  z.strictObject({ afterAudioMs: z.number().nonnegative(), fail: z.string() }),
]);
const scriptSchema = z.array(stepSchema);
const refuseSchema = z.enum(KEY_CHECK_RESULTS).exclude(["accepted", "not_needed"]);

export type SimulatedTranscriptStep = z.infer<typeof stepSchema>;
export type SimulatedTranscriptScript = SimulatedTranscriptStep[];
type Refusal = z.infer<typeof refuseSchema>;
type Schedule = (task: () => void) => void;

const SAMPLE_RATE = 8000;

let globalScript: SimulatedTranscriptScript | undefined;

/** Sets or clears (with `undefined`) the script for future simulated transcriptions. */
export function setSimulatedTranscriptScript(script: SimulatedTranscriptScript | undefined): void {
  globalScript = script === undefined ? undefined : scriptSchema.parse(script);
}

const DEMO_TEXT: Record<SpokenLanguage, readonly [string, string]> = {
  "pt-BR": ["(fala", "(fala de quem ligou)"],
  en: ["(caller", "(caller speech)"],
  es: ["(habla", "(habla de la persona que llama)"],
};

type AnyHandler = (...args: unknown[]) => void;

export class SimulatedTranscription implements StreamingTranscription {
  /** Received audio bytes, for tests to verify that each chunk arrived. */
  audioBytes = 0;
  private readonly handlers = new Map<keyof StreamingTranscriptionEvents, AnyHandler[]>();
  private index = 0;
  private audioMs = 0;
  private segmentStartMs = 0;
  private finished = false;

  constructor(
    private readonly script: SimulatedTranscriptScript,
    private readonly schedule: Schedule,
  ) {}

  on<K extends keyof StreamingTranscriptionEvents>(event: K, handler: StreamingTranscriptionEvents[K]): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler as AnyHandler]);
  }

  sendAudio(pcm16_8k: Buffer): void {
    if (this.finished) return;
    this.audioBytes += pcm16_8k.length;
    this.audioMs += (pcm16_8k.length / 2 / SAMPLE_RATE) * 1000;
    // Emit the segment asynchronously like a real service, outside the audio sender's call.
    const due: SimulatedTranscriptStep[] = [];
    for (let step = this.script[this.index]; step && step.afterAudioMs <= this.audioMs; step = this.script[++this.index]) due.push(step);
    if (due.length > 0) this.schedule(() => this.deliver(due));
  }

  close(): Promise<void> {
    this.finish("client");
    return Promise.resolve();
  }

  private deliver(steps: SimulatedTranscriptStep[]): void {
    for (const step of steps) {
      if (this.finished) return;
      if ("fail" in step) return this.finish("failed", new Error(step.fail));
      const piece: TranscriptPiece = { text: step.text, final: step.final ?? false, alternatives: step.alternatives ?? [], startMs: this.segmentStartMs, endMs: step.afterAudioMs };
      if (piece.final) this.segmentStartMs = step.afterAudioMs;
      this.emit("piece", piece);
    }
  }

  private finish(reason: string, error?: Error): void {
    if (this.finished) return;
    this.finished = true;
    this.emit("usage", { seconds: this.audioMs / 1000 });
    if (error) this.emit("error", error);
    this.emit("closed", reason);
  }

  private emit<K extends keyof StreamingTranscriptionEvents>(event: K, ...args: Parameters<StreamingTranscriptionEvents[K]>): void {
    for (const handler of this.handlers.get(event) ?? []) {
      try {
        handler(...args);
      } catch (cause) {
        // A listener exception must not break the stream. If the error handler itself fails, there
        // is no other handler to notify.
        if (event !== "error") this.emit("error", cause instanceof Error ? cause : new Error(String(cause)));
      }
    }
  }
}

export interface SimulatedTranscriberOptions {
  script?: SimulatedTranscriptScript;
  /** Refuses startup with this reason, like a service that is offline or rejects its key. */
  refuse?: Refusal;
  schedule?: Schedule;
  /** Opened streams for tests to inspect the audio they received. */
  onSession?: (session: SimulatedTranscription) => void;
}

export function createSimulatedTranscriber(options: SimulatedTranscriberOptions = {}): StreamingTranscriber {
  const schedule = options.schedule ?? ((task) => void setImmediate(task));
  const script = options.script === undefined ? undefined : scriptSchema.parse(options.script);
  const refuse = options.refuse === undefined ? undefined : refuseSchema.parse(options.refuse);
  return {
    id: "simulated",
    label: "Simulated transcriber (no key required)",
    provider: "none",
    // Runs in this process and keeps audio inside the installation.
    processingLocation: { kind: "this-server" },
    keyless: true,
    maxVocabulary: 100,
    pricing: { centsPerMinute: 0, checkedOn: "2026-11-15", source: "simulated transcriber: no service calls or charges" },
    async connect(config) {
      if (refuse) throw new TranscriberOpenError(refuse, `simulated transcriber: refused to open (${refuse})`);
      const [partial, final] = DEMO_TEXT[spokenLanguageOf(config.language)];
      const session = new SimulatedTranscription(script ?? globalScript ?? [
        { afterAudioMs: 500, text: partial },
        { afterAudioMs: 1000, text: final, final: true },
      ], schedule);
      options.onSession?.(session);
      return session;
    },
    async checkKey() {
      return { result: "not_needed" };
    },
  };
}

export default createSimulatedTranscriber();
