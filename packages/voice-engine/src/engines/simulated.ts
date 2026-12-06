import { spokenLanguageOf, type SpokenLanguage } from "@deskvoice/core";
import { z } from "zod";
import { SessionEmitter } from "../emitter";
import { UNKNOWN_OUTCOME } from "../outcome";
import type { VoiceEngine, VoiceSession, VoiceSessionConfig, VoiceSessionEvents } from "../types";

/**
 * Motor simulado: executa um roteiro em vez de falar com um provedor. Serve a testes, CI e
 * demonstração sem chave.
 *
 * De onde vem o roteiro, nesta ordem:
 *   1. `config.instructions` começando com `simulated:` seguido do JSON do roteiro (vale só para
 *      aquela sessão; é o caminho para um agente de demonstração cadastrado no painel);
 *   2. o roteiro definido por `setSimulatedScript(script)` (global do processo; para testes);
 *   3. um roteiro de demonstração curto.
 *
 * `config.greeting`, quando presente, é falado antes do primeiro passo, como nos motores reais.
 * O roteiro que termina sem `{ end: true }` deixa a sessão aberta até alguém chamar `close()`.
 * `usage` sai uma vez, no encerramento, com os segundos de áudio falados e recebidos.
 * Nada aqui olha o relógio: o roteiro avança por um agendador injetável (`setImmediate` por padrão).
 *
 * Orientação (`guide`): a sessão guarda o texto (`guidance`, para o teste conferir) e nunca o fala.
 * O passo `{ sayGuided: { guided, unguided } }` fala `guided` se chegou orientação desde que o passo
 * anterior começou (um `expectUserAudio` começa quando passa a esperar a fala), e `unguided` se não.
 *
 * Modo texto (`mode: "text"`, o teste do agente): não sai áudio, e a fala do roteiro vira só
 * `transcript`. `sendUserText` encerra a espera de um `expectUserAudio` como se a fala tivesse
 * acabado, e a transcrição de quem ligou é o texto recebido (o `text` do passo não vale). `turnDone`
 * sai quando o roteiro para numa espera nova de fala ou termina. A ferramenta continua vindo do
 * roteiro: no teste, quem decide é ele, e não as instruções. Em `audio`, nada disso muda.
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

/** Define (ou limpa, com `undefined`) o roteiro usado pelas próximas sessões do motor simulado. */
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
  /** Quantas vezes alguém pediu o fim do turno de quem ligou (`closeCallerTurn`), para o teste conferir. */
  callerTurnsClosed = 0;
  /** As orientações recebidas por `guide`, na ordem, para o teste conferir. Nenhuma vira fala. */
  readonly guidance: string[] = [];
  private guidedSinceStep = false;
  private readonly emitter = new SessionEmitter();
  private index = 0;
  private waiting: Waiting | undefined;
  private finished = false;
  private audioMs = 0;
  private toolCalls = 0;
  private tonePhase = 0;
  /** Modo texto: a fala de quem liga que chegou antes de o roteiro esperar por ela. */
  private pendingText: string | undefined;

  constructor(
    private readonly script: SimulatedScript,
    private readonly schedule: Schedule,
    private readonly textMode = false,
  ) {
    // Agendado, e não imediato, para quem chamou `connect` ter tempo de registrar os handlers.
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
    // O roteiro está fazendo quem ligou falar: é o sinal que os motores reais dão com a transcrição.
    this.emitter.emit("callerActivity", { words: true });
    this.waiting.remainingMs -= ms;
    if (this.waiting.remainingMs > 0) return;
    const { text } = this.waiting;
    // A fala esperada acabou: é o fim da vez de quem ligou, como a detecção de fala de um provedor.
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
      // O roteiro ainda não chegou à espera da fala (está falando ou esperando ferramenta): a fala
      // fica guardada e é ouvida quando ele chegar, sem `turnDone` antes.
      this.pendingText = text;
    } else {
      // O roteiro já acabou: o "modelo" não tem o que dizer, e a resposta vazia acaba na hora.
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
      // O roteiro terminou sem `end`: a sessão fica aberta, e no modo texto a resposta acabou.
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
    // Roda neste processo: não chama provedor, então o áudio não sai da instalação.
    processingLocation: { kind: "this-server" },
    keyless: true,
    // Roda o teste do agente: a fala de quem liga chega em texto, e o roteiro responde.
    textMode: true,
    pricing: { centsPerMinute: 0, checkedOn: "2026-11-10", source: "simulated engine: no provider calls or charges" },
    async connect(config) {
      return new SimulatedSession(resolveScript(config), schedule, config.mode === "text");
    },
    async classifyOutcome() {
      // O motor simulado não chama provedor. Classificar aqui seria inventar sobre o cliente: o
      // desfecho honesto de uma instalação sem provedor é `unknown`, e é o que a tela mostra. Sem
      // provedor, sem custo. Pelo mesmo motivo ele não declara `analyzes`: inventar uma análise
      // seria inventar sobre o cliente, e com `analyze` a resposta continua sem análise.
      return { ok: true, guess: UNKNOWN_OUTCOME, model: "simulated", usage: {}, costCents: 0, costMicrocents: 0 };
    },
    async checkKey() {
      return { result: "not_needed" };
    },
  };
}

export default createSimulatedEngine();
