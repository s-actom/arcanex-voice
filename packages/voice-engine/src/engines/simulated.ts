import { spokenLanguageOf, type SpokenLanguage } from "@deskvoice/core";
import { z } from "zod";
import { SessionEmitter } from "../emitter";
import { UNKNOWN_OUTCOME } from "../outcome";
import type { VoiceEngine, VoiceSession, VoiceSessionConfig, VoiceSessionEvents } from "../types";

/**
 * Simulated engine for tests, CI, and the keyless demo. Runs a script without contacting a provider.
 *
 * Script sources in priority order:
 * 1. `config.instructions` starting with `simulated:` and followed by script JSON. This applies only
 *    to that session and lets an operator configure a demo agent in the panel.
 * 2. A process-wide test script set by `setSimulatedScript(script)`.
 * 3. A short demo script.
 *
 * If present, `config.greeting` plays before the first step, as in real engines. A script that ends
 * without `{ end: true }` leaves the session open until someone calls `close()`. Emit `usage` once
 * at close with seconds of audio spoken and received. The script advances through an injected
 * scheduler (`setImmediate` by default) and does not read the wall clock.
 *
 * `guide` stores text in `guidance` for tests without speaking it. The `{ sayGuided: { guided, unguided } }`
 * step speaks `guided` if guidance arrived since the previous step began. For `expectUserAudio`,
 * that starts when it begins waiting for speech. Otherwise it speaks `unguided`.
 *
 * `mode: "text"` runs agent tests without audio. Script speech emits only `transcript`.
 * `sendUserText` ends an `expectUserAudio` wait as though speech had ended. The transcript uses
 * the supplied text and ignores the step's `text`. Emit `turnDone` when the script waits for new
 * speech or finishes. The script controls tool calls regardless of agent instructions. `audio`
 * mode keeps its usual behavior.
 */
const stepSchema = z.union([
  z.strictObject({ say: z.string() }),
  z.strictObject({ sayGuided: z.strictObject({ guided: z.string(), unguided: z.string() }) }),
  z.strictObject({ expectUserAudio: z.number().positive(), text: z.string().optional() }),
  z.strictObject({ toolCall: z.strictObject({ name: z.string(), args: z.unknown() }) }),
  z.strictObject({ fail: z.string() }),
  z.strictObject({ end: z.literal(true) }),
]);
const scriptSchema = z.array(stepSchema);

export type SimulatedStep =
  | { say: string }
  | { sayGuided: { guided: string; unguided: string } }
  | { expectUserAudio: number; text?: string }
  | { toolCall: { name: string; args?: unknown } }
  | { fail: string }
  | { end: true };
export type SimulatedScript = SimulatedStep[];

export const SIMULATED_PREFIX = "simulated:";

const SAMPLE_RATE = 8000;
const FRAME_SAMPLES = 160; // 20 ms
const MS_PER_CHARACTER = 50;
const TONE_HZ = 200;

let globalScript: SimulatedScript | undefined;

/** Sets or clears (with `undefined`) the script used by future simulated engine sessions. */
export function setSimulatedScript(script: SimulatedScript | undefined): void {
  globalScript = script === undefined ? undefined : scriptSchema.parse(script);
}

const DEMO_SPEECH: Record<SpokenLanguage, { caller: string; agent: string }> = {
  "pt-BR": { caller: "(fala de quem ligou)", agent: "Este é o motor simulado do Arcanex Voice. Cadastre uma chave de IA para falar com um agente de verdade." },
  en: { caller: "(caller speech)", agent: "This is the Arcanex Voice simulator. Add an AI provider key to speak with a live agent." },
  es: { caller: "(habla de la persona que llama)", agent: "Este es el simulador de Arcanex Voice. Añada una clave de un proveedor de IA para hablar con un agente activo." },
};

function resolveScript(config: VoiceSessionConfig): SimulatedScript {
  let script: SimulatedScript;
  if (config.instructions.startsWith(SIMULATED_PREFIX)) {
    script = scriptSchema.parse(JSON.parse(config.instructions.slice(SIMULATED_PREFIX.length)));
  } else {
    const speech = DEMO_SPEECH[spokenLanguageOf(config.language)];
    script = globalScript ?? [
      { expectUserAudio: 1000, text: speech.caller },
      { say: speech.agent },
      { end: true },
    ];
  }
  return config.greeting ? [{ say: config.greeting }, ...script] : script;
}

type Schedule = (task: () => void) => void;
type Waiting = { kind: "audio"; remainingMs: number; text?: string } | { kind: "tool"; id: string };

export class SimulatedSession implements VoiceSession {
  /** Counts requests to end a caller turn (`closeCallerTurn`) so tests can assert them. */
  callerTurnsClosed = 0;
  /** Guidance received by `guide` in arrival order for test assertions. It is never spoken. */
  readonly guidance: string[] = [];
  private guidedSinceStep = false;
  private readonly emitter = new SessionEmitter();
  private index = 0;
  private waiting: Waiting | undefined;
  private finished = false;
  private audioMs = 0;
  private toolCalls = 0;
  private tonePhase = 0;
  /** Text-mode caller speech received before the script started waiting for it. */
  private pendingText: string | undefined;

  constructor(
    private readonly script: SimulatedScript,
    private readonly schedule: Schedule,
    private readonly textMode = false,
  ) {
    // Schedule the first event so the `connect` caller can register its handlers first.
    schedule(() => this.advance());
  }

  on<K extends keyof VoiceSessionEvents>(event: K, handler: VoiceSessionEvents[K]): void {
    this.emitter.on(event, handler);
  }

  sendAudio(pcm16_8k: Buffer): void {
    if (this.finished) return;
    const ms = (pcm16_8k.length / 2 / SAMPLE_RATE) * 1000;
    this.audioMs += ms;
    if (this.waiting?.kind !== "audio") return;
    // The script is playing caller speech, equivalent to transcription signaling speech in real
    // engines.
    this.emitter.emit("callerActivity", { words: true });
    this.waiting.remainingMs -= ms;
    if (this.waiting.remainingMs > 0) return;
    const { text } = this.waiting;
    // The expected speech ended. Signal the end of the caller's turn as provider speech detection
    // would.
    this.emitter.emit("callerTurnEnded", { source: "vad" });
    this.resume(() => {
      if (text) this.emitter.emit("transcript", { speaker: "user", text });
    });
  }

  sendUserText(text: string): void {
    if (this.finished || !this.textMode) return;
    if (this.waiting?.kind === "audio") {
      this.resume(() => this.emitter.emit("transcript", { speaker: "user", text }));
    } else if (this.index <= this.script.length) {
      // The script is still speaking or awaiting a tool and has not reached the speech wait. Buffer
      // the caller's speech until then, and do not send `turnDone` early.
      this.pendingText = text;
    } else {
      // The script is complete. Its simulated model has nothing left to say, so end the empty
      // response immediately.
      this.schedule(() => {
        if (this.finished) return;
        this.emitter.emit("transcript", { speaker: "user", text });
        this.emitter.emit("turnDone");
      });
    }
  }

  sendToolResult(id: string, _result: unknown): void {
    if (this.finished) return;
    if (this.waiting?.kind !== "tool" || this.waiting.id !== id) {
      this.emitter.emit("error", new Error(`simulated: result for a tool call that is not pending: ${id}`));
      return;
    }
    this.resume(() => undefined);
  }

  say(text: string): void {
    this.schedule(() => {
      if (!this.finished) this.speak(text);
    });
  }

  guide(text: string): void {
    if (this.finished) return;
    this.guidance.push(text);
    this.guidedSinceStep = true;
  }

  closeCallerTurn(): void {
    if (!this.finished) this.callerTurnsClosed++;
  }

  close(): Promise<void> {
    this.finish("client");
    return Promise.resolve();
  }

  private resume(before: () => void): void {
    this.waiting = undefined;
    this.schedule(() => {
      if (this.finished) return;
      before();
      this.advance();
    });
  }

  private advance(): void {
    if (this.finished || this.waiting) return;
    const step = this.script[this.index++];
    if (!step) {
      // The script finished without `end`. Keep the session open and end the response in text mode.
      if (this.textMode && this.index === this.script.length + 1) {
        this.pendingText = undefined;
        this.emitter.emit("turnDone");
      }
      return;
    }
    const guided = this.guidedSinceStep;
    this.guidedSinceStep = false;
    if ("say" in step) {
      this.speak(step.say);
      this.schedule(() => this.advance());
    } else if ("sayGuided" in step) {
      this.speak(guided ? step.sayGuided.guided : step.sayGuided.unguided);
      this.schedule(() => this.advance());
    } else if ("expectUserAudio" in step) {
      this.waiting = { kind: "audio", remainingMs: step.expectUserAudio, text: step.text };
      if (this.textMode && this.pendingText !== undefined) {
        const text = this.pendingText;
        this.pendingText = undefined;
        this.resume(() => this.emitter.emit("transcript", { speaker: "user", text }));
      } else if (this.textMode) {
        this.emitter.emit("turnDone");
      }
    } else if ("toolCall" in step) {
      const id = `sim-${++this.toolCalls}`;
      this.waiting = { kind: "tool", id };
      this.emitter.emit("toolCall", { id, name: step.toolCall.name, args: step.toolCall.args });
    } else if ("fail" in step) {
      this.finish("failed", new Error(step.fail));
    } else {
      this.finish("ended");
    }
  }

  private speak(text: string): void {
    this.emitter.emit("transcript", { speaker: "agent", text });
    if (this.textMode) return;
    const frames = Math.max(1, Math.ceil((text.length * MS_PER_CHARACTER) / 20));
    for (let frame = 0; frame < frames; frame++) {
      const pcm = Buffer.allocUnsafe(FRAME_SAMPLES * 2);
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        pcm.writeInt16LE(Math.round(2000 * Math.sin((2 * Math.PI * TONE_HZ * this.tonePhase++) / SAMPLE_RATE)), i * 2);
      }
      this.emitter.emit("audio", pcm);
    }
    this.audioMs += frames * 20;
  }

  private finish(reason: string, error?: Error): void {
    if (this.finished) return;
    this.finished = true;
    this.emitter.emit("usage", { seconds: this.audioMs / 1000 });
    if (error) this.emitter.emit("error", error);
    this.emitter.emit("closed", reason);
  }
}

export function createSimulatedEngine(options: { schedule?: Schedule } = {}): VoiceEngine {
  const schedule = options.schedule ?? ((task) => void setImmediate(task));
  return {
    id: "simulated",
    label: "Simulated (no key required)",
    provider: "none",
    // Runs in this process without contacting a provider, so audio stays inside the installation.
    processingLocation: { kind: "this-server" },
    keyless: true,
    // Runs the agent test. The script responds to caller speech given as text.
    textMode: true,
    pricing: { centsPerMinute: 0, checkedOn: "2026-11-10", source: "simulated engine: no provider calls or charges" },
    async connect(config) {
      return new SimulatedSession(resolveScript(config), schedule, config.mode === "text");
    },
    async classifyOutcome() {
      // The simulated engine has no provider, so it returns `unknown` as the outcome and the panel
      // shows that result. There is no provider cost. It does not declare `analyzes`, and
      // requesting `analyze` still returns no analysis rather than inventing details about the
      // caller.
      return { ok: true, guess: UNKNOWN_OUTCOME, model: "simulated", usage: {}, costCents: 0, costMicrocents: 0 };
    },
    async checkKey() {
      return { result: "not_needed" };
    },
  };
}

export default createSimulatedEngine();
