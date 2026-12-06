import { spokenLanguageOf, type Clock, type SpokenLanguage } from "@deskvoice/core";
import type { BrainChat, BrainChatMessage, BrainFailure, BrainToolCall } from "../brain";
import { isAgreementOnly } from "../agreement";
import { SessionEmitter } from "../emitter";
import { estimateCostMicrocents } from "../pricing";
import { prepareFixedSpeech, type FixedSpeechCache } from "../synthesis";
import {
  PipelineOpenError,
  PipelinePieceError,
  SynthesizerOpenError,
  TranscriberOpenError,
  type KeyCheckResult,
  type PipelineConnectOptions,
  type PipelineOpening,
  type PipelinePieceKind,
  type PipelineEngine,
  type PipelinePieces,
  type PieceUsageLine,
  type PipelineVoiceSession,
  type Speech,
  type StreamingTranscription,
  type TranscriptPiece,
  type Usage,
  type VoiceSessionConfig,
  type VoiceSessionEvents,
} from "../types";

/**
 * O motor de voz em pipeline (R5, fatia 3a): transcrição, cérebro e voz em série, cada um uma peça
 * escolhida à parte. Desenho: `docs/specs/2026-11-17-motor-de-voz-em-pipeline.md`, seções 3.3 e 3.4.
 *
 * **As peças chegam injetadas** em `PipelineConnectOptions.pieces`: este arquivo só conhece os
 * contratos (`types.ts`, `brain.ts`), nunca uma peça concreta. A cerca
 * `fences/engines-do-not-import-pieces.test.ts` reprova a importação de `transcribers/`,
 * `synthesizers/` ou `brains/` daqui e de `engines/`.
 *
 * **Na pasta `engines/` desde a fatia 5b-1**, com `default`, e marcado `assembled`: `loadEngines()` e o
 * painel o listam, mas ele nunca é o `engine` de um agente. A sessão o abre só pela coluna
 * `agents.pipeline`, e o painel o mostra desligado enquanto a pasta não tiver transcrição real.
 *
 * O laço de um turno (3.3):
 *   1. o áudio de quem ligou vai à transcrição; texto novo é `callerActivity({ words: true })`;
 *   2. o fim do turno é o trecho `final`; na falta dele, `closeCallerTurn` usa o último parcial;
 *   3. a fala final vai ao cérebro (`chat`), com as instruções, o histórico e as ferramentas;
 *   4. cada pedaço de texto vai à voz na hora (`push`), com `flush` no fim de frase;
 *   5. ferramenta: `toolCall` → `sendToolResult` → o cérebro é chamado de novo;
 *   6. `say(text)` vai direto à voz, sem o cérebro;
 *   7. `guide(text)` entra como mensagem `system` no próximo pedido ao cérebro.
 *
 * **A fala aberta e parada (o `inactivity_timeout` de 20 s da ElevenLabs).** A escolha desta fatia é a
 * primeira saída do desenho: a fala abre só quando o cérebro manda o primeiro texto, e fecha
 * (`end`) quando ele termina. Ela nunca fica aberta esperando quem ligou ou uma ferramenta. O prazo
 * padrão do pedido ao cérebro (`BRAIN_TIMEOUT_MS`, 15 s) é menor que os 20 s: um cérebro que para no
 * meio cai pelo prazo dele antes de a voz cair por inatividade. O custo é abrir a fala a cada
 * resposta, depois do primeiro texto, o que pesa em `voiceFirstAudioMs` (**não medido**).
 *
 * **As falas fixas** (a fala de falha da 3.4 e as que quem abre pedir em `fixedSpeech`, as despedidas
 * do teto) são sintetizadas no `connect`, por `prepareFixedSpeech`, com o cache por processo que não
 * atravessa organizações. Tocam por `say(text)` com o mesmo texto, sem gasto novo.
 *
 * **A falha (3.4).** Peça que cai nunca deixa a sessão muda: a voz ou a transcrição no meio da
 * ligação tocam a fala de falha já pronta e viram `error` (`PipelinePieceError`, fatal) e `closed`.
 * O cérebro que falha um pedido pede para repetir e vira `error` não fatal; duas vezes seguidas, é
 * fatal. O motivo vai no vocabulário fechado, e o texto do provedor só na mensagem, para o log.
 *
 * **O `error` da transcrição sozinho não é fatal** (o contrato de `StreamingTranscriptionEvents`: ele
 * vem "seguido de `closed` quando é fatal"). Vira `error` não fatal, e a conversa segue. Só o `closed`
 * derruba a sessão, com o motivo do último `error` quando ele veio tipado (`TranscriberOpenError`).
 *
 * **O pior caso antes de cada pedido ao cérebro** (3.3, fatia 3b-2). Com `ceiling`, o motor soma a
 * entrada estimada (um token por byte do que vai em `messages` e `tools`) e o teto de saída
 * (`PIPELINE_BRAIN_MAX_TOKENS`), pelo preço do modelo. Passou do que sobra do teto, o pedido não sai, e
 * quem abriu toca a despedida pronta (`ceiling.reached`). Sem preço conhecido, o pior caso não tem
 * conta: com teto, o pedido também não sai (a sessão já recusa abrir assim; isto é a rede de proteção).
 *
 * **A latência por turno** (3.5, fatia 3c-1). Com `clock` (o da sessão, convenção 10), cada turno
 * respondido emite `pipelineTurnLatency`, uma vez, no primeiro áudio da resposta entregue a quem abriu.
 * O fim da fala é o `endMs` do trecho final, somado à hora do primeiro áudio mandado à transcrição (o
 * zero do fluxo, para o serviço); sem `endMs`, vale a chegada, com `endFromArrival`. A marca `tool`
 * sai da origem do texto que deu o primeiro áudio (fatia 3c-2): `true` quando ele veio de um pedido
 * feito **depois** de uma ferramenta (o que reabriu o cérebro), e aí o `totalMs` inclui a ferramenta e
 * o `brainFirstTextMs` é o desse pedido. O cérebro que falou antes de pedir a ferramenta deu o primeiro
 * áudio com essa fala: `tool: false`, qualquer que seja a ordem entre o áudio e o fim da rodada. O
 * turno que não toca a resposta (o
 * cérebro que falhou, o teto, a ligação que acabou, a resposta vazia) não emite: o "pode repetir?" e
 * as falas fixas não são resposta. Sem `clock`, nada é medido.
 *
 * **A nota da abertura** (a nota da chave, fatia 3c-1). Com `clock`, a sessão aberta traz em `opening`
 * quanto levou a transcrição abrindo (o que prova a chave dela), as falas prontas e, quando alguma veio
 * do cache, a conferência da chave da voz (`checkKey`); sem cache, a síntese provou a chave, e a
 * conferência não roda. A chave do cérebro não é conferida na abertura: ela se prova no primeiro pedido.
 *
 * **A interrupção** (fatia 4). Texto novo de quem ligou com a resposta do cérebro saindo (a primeira da
 * fila) emite `interrupted`, cancela a voz e o pedido aberto, e corta a resposta no `spoken` do áudio já
 * entregue, na transcrição e no histórico: o próximo pedido leva o que quem ligou ouviu. Só texto
 * interrompe (a transcrição não tem sinal de início de fala; vale também com `noisy`). O `say` e as falas
 * prontas não se interrompem. A fala do agente vai à transcrição quando acaba de sair, ou cortada.
 *
 * **A concordância não corta** (fatia 6, R-lista, `agreement.ts`). Com a resposta saindo, o trecho que só
 * tem palavras de concordância do idioma do agente ("aham", "sim", "tá") não interrompe; a primeira
 * palavra de fora da lista, sim. O `final` dele (ou o parcial que a guarda fecha) entra na transcrição e
 * no histórico, mas não abre pedido ao cérebro. Fora da resposta, "sim" é resposta, e vira turno.
 *
 * **A recusa de abertura** é `PipelineOpenError`: a peça, o motivo e o que a abertura já gastou (as
 * falas fixas sintetizadas antes de a outra peça recusar), para o custo entrar no extrato da tentativa.
 */

/*
 * As três falas do motor vão no idioma do agente (`config.language`, escolhido por `spokenLanguageOf`,
 * como `HANDOFF_GREETINGS` da sessão): aqui o texto vai à voz como veio, sem cérebro no meio que
 * traduza (DESA-517).
 */
/** A fala de falha da seção 3.4, no padrão de `FAREWELL`. */
export const PIPELINE_FAILURE_SPEECH: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Estou com um problema técnico e não vou conseguir continuar. Se puder, ligue de novo em alguns minutos. Obrigado.",
  en: "I'm having a technical problem and won't be able to continue. If you can, please call again in a few minutes. Thank you.",
  es: "Tengo un problema técnico y no voy a poder continuar. Si puede, vuelva a llamar en unos minutos. Gracias.",
};
/**
 * A fala de transferência da seção 3.4 (fatia 3c-2): toca no lugar da fala de falha quando quem abriu
 * a ligação vai transferir depois da queda (`transferOnFailure`, o agente com `transfer_to_e164`).
 */
export const PIPELINE_TRANSFER_SPEECH: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Estou com um problema técnico e não vou conseguir continuar. Vou transferir você para uma pessoa da equipe. Um instante, por favor.",
  en: "I'm having a technical problem and won't be able to continue. I'm going to transfer you to someone on the team. One moment, please.",
  es: "Tengo un problema técnico y no voy a poder continuar. Voy a transferirlo con una persona del equipo. Un momento, por favor.",
};
/** O que quem ligou ouve quando um pedido ao cérebro falha, e a conversa segue (seção 3.4). */
export const PIPELINE_BRAIN_RETRY_SPEECH: Readonly<Record<SpokenLanguage, string>> = {
  "pt-BR": "Desculpe, não consegui responder agora. Pode repetir, por favor?",
  en: "Sorry, I couldn't answer just now. Could you repeat that, please?",
  es: "Disculpe, no pude responder ahora. ¿Puede repetir, por favor?",
};
/** Prazo de um pedido ao cérebro. Menor que o `inactivity_timeout` de 20 s da ElevenLabs, de propósito. */
export const BRAIN_TIMEOUT_MS = 15_000;
/**
 * O teto de saída de cada pedido ao cérebro (`BrainChatRequest.maxTokens`, decisão (a) da DESA-420).
 * Uma fala de ligação cabe com folga, e o pior caso do pedido fica pequeno o bastante para não
 * recusar à toa um pedido perto do teto de custo. **Não medido:** se corta alguma resposta real.
 */
export const PIPELINE_BRAIN_MAX_TOKENS = 4096;
/** Prazo para a transcrição fechar (e entregar o último consumo) quando outra peça derrubou a sessão. */
export const TRANSCRIBER_CLOSE_MS = 2_000;
/** Falhas seguidas do cérebro que encerram a ligação (seção 3.4). */
const BRAIN_FAILURES_TO_GIVE_UP = 2;

/** Fim de frase: é onde a voz recebe `flush`, para gerar o que já chegou sem esperar mais texto. */
const SENTENCE_END = /[.!?…:;]["'”»)\]]*\s*$/;

type Failure = Exclude<KeyCheckResult, "accepted" | "not_needed">;
type Defer = (task: () => void) => void;

export interface PipelineEngineOptions {
  /** O cache das falas fixas. Padrão: o do processo, de `prepareFixedSpeech`. */
  fixedSpeechCache?: FixedSpeechCache;
  /** Agenda o que sai logo depois do `connect` (para quem chamou registrar os handlers). Padrão: `setImmediate`. */
  defer?: Defer;
  /** O `fetch` do cérebro (testes apontam para um servidor falso). */
  fetch?: typeof fetch;
  /** Prazo de um pedido ao cérebro. Padrão: `BRAIN_TIMEOUT_MS`. */
  brainTimeoutMs?: number;
}

/** O texto que vai ao cérebro como resultado de uma ferramenta. */
const toolContent = (result: unknown): string => (typeof result === "string" ? result : (JSON.stringify(result) ?? "null"));

/** O `args` do cérebro é texto; quem executa a ferramenta valida com zod. Texto que não é JSON vai como veio. */
const toolArgs = (args: string): unknown => {
  try {
    return JSON.parse(args) as unknown;
  } catch {
    return args;
  }
};

const failureOf = (error: unknown): Failure => {
  if (error instanceof SynthesizerOpenError) return error.reason;
  if (error instanceof TranscriberOpenError) return error.result;
  return "unreachable";
};

/** Um token por byte UTF-8: a regra do Jev, a mesma de `brain-http.ts`, para o pedido sem consumo declarado. */
const bytesOf = (value: unknown): number => Buffer.byteLength(typeof value === "string" ? value : (JSON.stringify(value) ?? ""), "utf8");

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Uma resposta do cérebro que vai à voz: o texto de uma rodada, a mensagem dela no histórico (quando a
 * rodada terminou) e se ela já foi à transcrição. É o que a interrupção corta (fatia 4).
 */
interface Reply {
  text: string;
  message?: BrainChatMessage;
  settled: boolean;
}

/** Uma fala na fila de saída: a viva, aberta na voz, ou a fixa, já pronta. */
interface Utterance {
  /** Áudio que chegou antes de esta fala ser a primeira da fila. */
  held: Buffer[];
  /** A resposta de um turno: o primeiro áudio dela entregue fecha a latência do turno. */
  turn?: Turn;
  /** A resposta do cérebro que esta fala diz. Só ela se interrompe; `say` e as falas prontas, não. */
  reply?: Reply;
  /** Caracteres (pontos de código) cujo áudio já foi entregue a quem abriu: o `spoken` do que saiu. */
  heard: number;
  /** O `spoken` do áudio que ainda espera na fila: vira `heard` quando esse áudio sai. */
  heldSpoken?: number;
  finished: boolean;
  readonly cancelled: boolean;
  push(text: string, flush: boolean): void;
  end(): void;
  cancel(): void;
}

/** A fala fixa: o áudio já está pronto, e não há nada a mandar à voz. */
const readyUtterance = (audio: Buffer): Utterance => ({
  held: [audio],
  heard: 0,
  finished: true,
  cancelled: false,
  push: () => undefined,
  end: () => undefined,
  cancel: () => undefined,
});

/**
 * O que o `final` diz além do parcial `said` (o começo dele), a partir de uma fronteira de palavra.
 * O parcial cortado no meio de uma palavra ("Quero falar co", com o final "Quero falar com a Ana.")
 * não manda meia palavra ao cérebro: o resto volta ao começo da palavra cortada ("com a Ana."). Letra
 * é `\p{L}`, com o acento à parte (`\p{M}`) e o número; o hífen e o apóstrofo entre letras
 * ("guarda-chuva", "d'água") são da palavra. Espaço e pontuação na fronteira já a separam, e a
 * pontuação que fecha a frase de antes (vírgula, ponto, travessão) não abre o resto; a que abre
 * (aspas, "¿", "¡") fica. Se o final só completa a palavra cortada, com ou sem pontuação depois
 * ("Quero marca" e "Quero marcar."), o resto é vazio: não sai turno novo.
 */
export const restAfterPartial = (said: string, text: string): string => {
  const after = text.slice(said.length);
  const cut = WORD_END.test(said) && WORD_START.test(after);
  const from = cut ? said.length - (WORD_TAIL.exec(said)?.[0].replace(LEADING_JOINERS, "").length ?? 0) : said.length;
  const rest = text.slice(from);
  // O final que só completa a palavra cortada ("Quero marca" e "Quero marcar.") não diz nada novo: o
  // cérebro já respondeu ao parcial, e a palavra sozinha não vira turno.
  if (cut && ONLY_PUNCTUATION.test(rest.slice(WORD_HEAD.exec(rest)?.[0].length ?? 0))) return "";
  return rest.replace(BOUNDARY_PUNCTUATION, "").trim();
};
/** A palavra que termina em `said`: letra, acento ou número, ou um hífen ou apóstrofo logo depois de um deles. */
const WORD_END = /[\p{L}\p{M}\p{N}]['’-]?$/u;
/** A palavra que continua no resto: letra, acento ou número, ou um hífen ou apóstrofo antes de um deles. */
const WORD_START = /^['’-]?[\p{L}\p{M}\p{N}]/u;
const WORD_TAIL = /[\p{L}\p{M}\p{N}'’-]+$/u;
const LEADING_JOINERS = /^['’-]+/u;
/** A palavra no começo do resto, com o hífen e o apóstrofo entre letras. */
const WORD_HEAD = /^[\p{L}\p{M}\p{N}'’-]+/u;
/** Nada além de espaço e pontuação. */
const ONLY_PUNCTUATION = /^[\s\p{P}]*$/u;
const BOUNDARY_PUNCTUATION = /^[\s,;:.!?…\-–—]+/u;

/** Os primeiros `chars` pontos de código de `text`, como a voz conta (`countCharacters`). */
const firstCharacters = (text: string, chars: number): string => [...text].slice(0, Math.max(0, chars)).join("");

/** Uma fala viva. O texto que chega antes de a voz abrir espera, e vai na ordem quando ela abre. */
class LiveUtterance implements Utterance {
  held: Buffer[] = [];
  turn?: Turn;
  reply?: Reply;
  heard = 0;
  heldSpoken?: number;
  finished = false;
  private speech: Speech | undefined;
  private readonly queued: Array<{ text: string; flush: boolean }> = [];
  private ended = false;
  private wasCancelled = false;

  get cancelled(): boolean {
    return this.wasCancelled;
  }

  /** A voz abriu: manda o que esperava. Depois do `cancel`, a fala que abriu tarde é cancelada. */
  opened(speech: Speech): void {
    if (this.wasCancelled) return speech.cancel();
    this.speech = speech;
    for (const { text, flush } of this.queued.splice(0)) speech.push(text, { flush });
    if (this.ended) speech.end();
  }

  push(text: string, flush: boolean): void {
    if (this.speech) this.speech.push(text, { flush });
    else this.queued.push({ text, flush });
  }

  end(): void {
    this.ended = true;
    this.speech?.end();
  }

  /** O texto que esperava a voz abrir nunca vai ao provedor: não é cobrado. */
  cancel(): void {
    this.wasCancelled = true;
    this.queued.length = 0;
    this.speech?.cancel();
  }
}

/**
 * As marcas de um turno de quem ligou, em ms do `clock` (3.5). `askedAt` é o pedido em curso ao
 * cérebro; `firstTextAt`, `textAskedAt` e `firstPushAt` são os da resposta que tocou.
 */
interface Turn {
  endAt: number;
  arrivedAt: number;
  endFromArrival: boolean;
  tool: boolean;
  askedAt?: number;
  textAskedAt?: number;
  firstTextAt?: number;
  firstPushAt?: number;
  emitted: boolean;
}

class PipelineSession implements PipelineVoiceSession {
  private readonly emitter = new SessionEmitter();
  private readonly history: BrainChatMessage[] = [];
  /** O que entra no histórico quando a rodada em curso acabar (o histórico não se intercala com ferramenta). */
  private readonly waiting: BrainChatMessage[] = [];
  private readonly guidance: string[] = [];
  private readonly output: Utterance[] = [];
  private chat: BrainChat | undefined;
  /** Uma rodada do cérebro em curso: o pedido, ou a espera das ferramentas dele. */
  private busy = false;
  private pendingTools: { calls: BrainToolCall[]; results: Map<string, string> } | undefined;
  private brainFailures = 0;
  private lastPartial: string | undefined;
  /** O parcial que `closeCallerTurn` já usou: o `final` dele, se vier depois, não vira outro turno. */
  private forcedPartial: string | undefined;
  private lastHeard = "";
  /** O trecho em curso começou como concordância com a resposta saindo (fatia 6): o `final` dele também é. */
  private agreementSegment = false;
  /** As concordâncias no histórico: a que esperava a rodada acabar não reabre o cérebro sozinha. */
  private readonly agreements = new WeakSet<BrainChatMessage>();
  /** O último `error` da transcrição: explica o `closed` que vier depois dele. */
  private transcriptionError: unknown;
  private finished = false;
  /** O zero do fluxo da transcrição, no `clock`: a hora do primeiro áudio mandado a ela. */
  private streamStartedAt: number | undefined;
  /** O endMs do último parcial, para o turno fechado à força por `closeCallerTurn`. */
  private lastPartialEndMs: number | undefined;
  /** O fim da fala que ainda não foi ao cérebro (vale o último), e o turno da rodada em curso. */
  private pendingTurn: Turn | undefined;
  private roundTurn: Turn | undefined;
  /** Quem ligou interrompeu com uma ferramenta em curso: a volta dela espera a fala nova (fatia 4). */
  private toolsInterrupted = false;
  /** O que a abertura sintetizou e ainda não foi ao extrato. */
  private openingUsage: { characters: number; costMicrocents?: number } | undefined;

  constructor(
    private readonly config: VoiceSessionConfig,
    private readonly pieces: PipelinePieces,
    private readonly transcription: StreamingTranscription,
    private readonly fixedAudio: Map<string, Buffer>,
    /** O que toca quando uma peça cai: a fala de falha, ou a de transferência (`transferOnFailure`). */
    private readonly failureSpeech: string,
    fixedUsage: { characters: number; costMicrocents?: number },
    private readonly options: { fetch?: typeof fetch; brainTimeoutMs: number; schedule?: PipelineConnectOptions["schedule"]; ceiling?: PipelineConnectOptions["ceiling"]; clock?: Clock },
    defer: Defer,
    readonly opening?: PipelineOpening,
  ) {
    if (config.instructions !== "") this.history.push({ role: "system", content: config.instructions });
    transcription.on("piece", (piece) => this.heard(piece));
    transcription.on("usage", (usage) => this.transcriberUsage(usage));
    // O `error` sozinho não é fatal: vai a quem abriu (log e painel), e a conversa segue. Ele explica o `closed`, se vier.
    transcription.on("error", (error) => this.transcriberError(error));
    transcription.on("closed", (reason) => {
      const last = this.transcriptionError;
      const detail = last === undefined ? "" : `: ${messageOf(last)}`;
      this.fail("transcriber", pieces.transcriber.piece.id, last === undefined ? "unreachable" : failureOf(last), `the transcriber closed during the call (${reason})${detail}`);
    });
    this.openingUsage = fixedUsage.characters > 0 ? fixedUsage : undefined;
    // Agendado: quem chamou `connect` registra os handlers antes do primeiro evento.
    defer(() => {
      if (this.finished) return;
      this.chargeOpening();
      if (config.greeting) this.say(config.greeting);
    });
  }

  /**
   * O custo das falas fixas entra no extrato da ligação que as sintetizou (o que veio do cache, zero
   * caractere), uma vez. A sessão que fecha antes de entrar na linha (o fim da ligação durante ou logo
   * depois da abertura) também o emite, antes do `closed`: o custo que saiu do provedor aparece (3c-2).
   */
  private chargeOpening(): void {
    const spent = this.openingUsage;
    this.openingUsage = undefined;
    if (spent) this.synthesizerUsage(spent.characters, spent.costMicrocents);
  }

  on<K extends keyof VoiceSessionEvents>(event: K, handler: VoiceSessionEvents[K]): void {
    this.emitter.on(event, handler);
  }

  sendAudio(pcm16_8k: Buffer): void {
    if (this.finished) return;
    this.streamStartedAt ??= this.now();
    this.transcription.sendAudio(pcm16_8k);
  }

  sendToolResult(id: string, result: unknown): void {
    if (this.finished) return;
    const pending = this.pendingTools;
    if (!pending?.calls.some((call) => call.id === id) || pending.results.has(id)) {
      this.emitter.emit("error", new Error(`pipeline: result for a tool call that is not pending: ${id}`));
      return;
    }
    pending.results.set(id, toolContent(result));
    if (pending.results.size < pending.calls.length) return;
    this.pendingTools = undefined;
    // Na ordem das chamadas e depois de todas elas: o Gemini recusa intercalar (seção 3.2).
    for (const call of pending.calls) this.history.push({ role: "tool", toolCallId: call.id, content: pending.results.get(call.id) ?? "" });
    if (this.toolsInterrupted) {
      // Quem ligou falou por cima durante a ferramenta: a rodada acaba aqui, e o próximo pedido é o da
      // fala nova, com o resultado e com a fala cortada no histórico. Sem fala nova ainda, espera por ela.
      this.toolsInterrupted = false;
      this.roundOver();
      return;
    }
    this.ask();
  }

  say(text: string): void {
    if (this.finished || text.trim() === "") return;
    const fixed = this.fixedAudio.get(text);
    this.emitter.emit("transcript", { speaker: "agent", text });
    this.remember({ role: "assistant", content: text });
    if (fixed) {
      // Já pronta na abertura: toca sem pedir nada à voz, e sem custo novo.
      this.enqueue(readyUtterance(fixed));
      return;
    }
    const utterance = this.openUtterance();
    utterance.push(text, true);
    utterance.end();
  }

  guide(text: string): void {
    if (!this.finished && text.trim() !== "") this.guidance.push(text);
  }

  closeCallerTurn(): boolean {
    if (this.finished) return false;
    const partial = this.lastPartial;
    if (partial === undefined || partial.trim() === "") return false;
    this.lastPartial = undefined;
    this.forcedPartial = partial;
    // A guarda que fecha uma concordância não abre pedido: ela vai ao histórico, como o `final` dela iria.
    if (this.isAgreement(partial.trim())) {
      this.agreed(partial);
      return true;
    }
    this.turnEnded(this.lastPartialEndMs);
    this.userTurn(partial);
    return true;
  }

  async close(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.stopTalking();
    this.chargeOpening();
    await this.transcription.close().catch(() => undefined);
    this.emitter.emit("closed", "client");
  }

  // ---- 1 e 2: o ouvido ----

  private heard(piece: TranscriptPiece): void {
    if (this.finished) return;
    const text = piece.text.trim();
    if (text !== "" && text !== this.lastHeard) {
      this.emitter.emit("callerActivity", { words: true });
      // Texto novo de quem ligou por cima da resposta do agente: interrompe (fatia 4). Só texto
      // interrompe, nos dois ambientes: a transcrição não tem sinal de início de fala, e o trecho sem
      // palavra (o ruído, com `listeningEnvironment: "noisy"` ou não) não corta o agente (lição da R11).
      // A concordância curta ("aham", "sim") não corta (fatia 6, R-lista): o trecho passa a ser dela, e
      // corta na primeira palavra de fora da lista, se ela vier com a resposta ainda saindo.
      if (this.output[0]?.reply) {
        if (isAgreementOnly(text, this.config.language)) this.agreementSegment = true;
        else this.interrupt();
      }
    }
    this.lastHeard = text;
    if (!piece.final) {
      this.lastPartial = piece.text;
      this.lastPartialEndMs = piece.endMs;
      return;
    }
    this.lastPartial = undefined;
    this.lastHeard = "";
    const forced = this.forcedPartial;
    this.forcedPartial = undefined;
    const agreement = this.isAgreement(text);
    this.agreementSegment = false;
    // O trecho que a transcrição descartou (o eco do vocabulário) não vira turno nem fim de vez: fica só
    // o registro, sem o texto.
    if (piece.discarded) return void this.emitter.emit("transcriptDiscarded", piece.discarded);
    if (text === "") return;
    // O `final` do trecho que a guarda já fechou não vira um segundo turno. Se ele estende o parcial
    // usado, só o resto vira turno: o que quem ligou disse depois do parcial não se perde.
    const said = forced?.trim();
    if (said !== undefined && text.startsWith(said)) {
      const rest = restAfterPartial(said, text);
      if (rest === "") return;
      if (agreement) return this.agreed(rest);
      this.emitter.emit("callerTurnEnded", { source: "transcript" });
      this.userTurn(rest);
      return;
    }
    if (agreement) return this.agreed(piece.text);
    this.emitter.emit("callerTurnEnded", { source: "transcript" });
    this.turnEnded(piece.endMs);
    this.userTurn(piece.text);
  }

  /**
   * O trecho é concordância que não cortou: só palavras da lista, dito com a resposta do agente saindo
   * (ou começado enquanto ela saía).
   */
  private isAgreement(text: string): boolean {
    return (this.agreementSegment || this.output[0]?.reply !== undefined) && isAgreementOnly(text, this.config.language);
  }

  /**
   * A concordância que não cortou (fatia 6, R-lista) entra na transcrição e no histórico, e vai ao cérebro
   * no próximo pedido, mas não abre pedido sozinha, e não é fim de vez de quem ligou.
   */
  private agreed(text: string): void {
    this.emitter.emit("transcript", { speaker: "user", text });
    const message: BrainChatMessage = { role: "user", content: text };
    this.agreements.add(message);
    this.remember(message);
  }

  // ---- 3.5: a latência por turno ----

  /** A hora do `clock`, em ms. Sem `clock`, `undefined`: nada é medido. */
  private now(): number | undefined {
    return this.options.clock?.now().getTime();
  }

  /**
   * O fim da fala de quem ligou: o `endMs` da peça no relógio do pipeline, ou a chegada. Vale o último
   * antes do pedido ao cérebro. O `endMs` que cairia depois da chegada (o relógio do serviço adiantado)
   * não vira número negativo: vale a chegada, com `endFromArrival`.
   */
  private turnEnded(endMs: number | undefined): void {
    const arrivedAt = this.now();
    if (arrivedAt === undefined) return;
    const fromStream = endMs === undefined || this.streamStartedAt === undefined ? undefined : this.streamStartedAt + endMs;
    const endFromArrival = fromStream === undefined || fromStream > arrivedAt;
    this.pendingTurn = { endAt: endFromArrival ? arrivedAt : fromStream, arrivedAt, endFromArrival, tool: false, emitted: false };
  }

  /** O primeiro áudio da resposta foi entregue: o turno sai, uma vez. */
  private delivered(utterance: Utterance): void {
    const turn = utterance.turn;
    if (!turn || turn.emitted) return;
    turn.emitted = true;
    const at = this.now();
    if (at === undefined || turn.textAskedAt === undefined || turn.firstTextAt === undefined || turn.firstPushAt === undefined) return;
    this.emitter.emit("pipelineTurnLatency", {
      endpointMs: turn.arrivedAt - turn.endAt,
      brainFirstTextMs: turn.firstTextAt - turn.textAskedAt,
      voiceFirstAudioMs: at - turn.firstPushAt,
      totalMs: at - turn.endAt,
      endFromArrival: turn.endFromArrival,
      tool: turn.tool,
    });
  }

  private transcriberError(error: unknown): void {
    if (this.finished) return;
    this.transcriptionError = error;
    const { id } = this.pieces.transcriber.piece;
    this.emitter.emit("error", new PipelinePieceError("transcriber", id, failureOf(error), false, `transcriber: ${messageOf(error)}`));
  }

  private userTurn(text: string): void {
    this.emitter.emit("transcript", { speaker: "user", text });
    if (this.busy) {
      // A rodada em curso não foi interrompida (a ferramenta, ou a resposta atrás de um `say`): a fala espera ela acabar.
      this.waiting.push({ role: "user", content: text });
      return;
    }
    this.history.push({ role: "user", content: text });
    this.ask();
  }

  private remember(message: BrainChatMessage): void {
    if (this.busy) this.waiting.push(message);
    else this.history.push(message);
  }

  // ---- 3 a 5 e 7: o cérebro ----

  private ask(): void {
    if (this.finished) return;
    const { piece: brain, apiKey, model } = this.pieces.brain;
    if (!brain.chat) return this.fail("brain", brain.id, "unexpected_response", "the language model does not support chat");
    for (const text of this.guidance.splice(0)) this.history.push({ role: "system", content: text });
    const messages = [...this.history];
    const inputTokens = bytesOf(messages) + (this.config.tools.length > 0 ? bytesOf(this.config.tools) : 0);
    // O turno novo é o fim de fala que esperava; a volta depois de uma ferramenta continua o mesmo turno.
    // Com a rodada em curso, este pedido é o que reabre o cérebro depois de uma ferramenta.
    const afterTool = this.busy;
    if (!this.busy) {
      this.roundTurn = this.pendingTurn;
      this.pendingTurn = undefined;
    }
    if (this.overCeiling(inputTokens)) return;
    this.busy = true;
    const turn = this.roundTurn;
    if (turn) turn.askedAt = this.now();
    const chat = brain.chat(
      apiKey,
      { model, messages, tools: this.config.tools, timeoutMs: this.options.brainTimeoutMs, maxTokens: PIPELINE_BRAIN_MAX_TOKENS },
      { fetch: this.options.fetch },
    );
    this.chat = chat;
    const reply: Reply = { text: "", settled: false };
    const calls: BrainToolCall[] = [];
    let utterance: Utterance | undefined;
    let usage: { usage: Usage; estimated: boolean } | undefined;
    let end: { ok: true } | { ok: false; status: number | null } | { cancelled: true } | undefined;
    // O que saiu e o que voltou, para estimar o pedido que terminou sem consumo declarado.
    const sent = (): Usage => ({
      inputTokens,
      outputTokens: bytesOf(reply.text) + calls.reduce((sum, call) => sum + bytesOf(call.args), 0),
    });
    const charge = (): void => {
      if (usage && end) this.brainUsage(usage.usage, usage.estimated, end, sent);
    };
    chat.on("usage", (value, estimated) => {
      usage = { usage: value, estimated };
      if (this.chat !== chat) end ??= { cancelled: true };
      charge();
    });
    chat.on("text", (delta) => {
      if (this.chat !== chat || this.finished || delta === "") return;
      reply.text += delta;
      // A fala abre no primeiro texto, e não antes: não fica aberta esperando (o `inactivity_timeout`).
      if (!utterance) {
        utterance = this.openUtterance(reply);
        if (turn && turn.firstTextAt === undefined) {
          // A marca sai da origem do texto que dá o primeiro áudio (3.5, fatia 3c-2), e não da ordem
          // entre o áudio e o fim da rodada: a fala antes da ferramenta é `tool: false`.
          turn.tool = afterTool;
          turn.textAskedAt = turn.askedAt;
          turn.firstTextAt = this.now();
          turn.firstPushAt = turn.firstTextAt;
          utterance.turn = turn;
        }
      }
      utterance.push(delta, SENTENCE_END.test(delta));
    });
    chat.on("toolCall", (call) => {
      if (this.chat === chat) calls.push(call);
    });
    chat.on("done", () => {
      if (this.chat !== chat) return;
      end = { ok: true };
      charge();
      this.chat = undefined;
      utterance?.end();
      this.answered(reply, calls);
    });
    chat.on("error", (failure, status) => {
      if (this.chat !== chat) return;
      end = { ok: false, status };
      charge();
      this.chat = undefined;
      utterance?.end();
      this.brainFailed(reply, failure, status);
    });
  }

  /**
   * O pior caso do pedido contra o que sobra do teto (3.3): entrada estimada + `maxTokens` × preço.
   * Passou, o pedido não sai, e quem abriu toca a despedida pronta. Sem preço, não há conta: com teto,
   * o pedido também não sai. Sem `ceiling` ou sem teto, nada é conferido.
   */
  private overCeiling(inputTokens: number): boolean {
    const remaining = this.options.ceiling?.remainingMicrocents();
    if (remaining === undefined) return false;
    const { price } = this.pieces.brain;
    const worst = price === undefined ? undefined : estimateCostMicrocents(price, { inputTokens, outputTokens: PIPELINE_BRAIN_MAX_TOKENS });
    if (worst !== undefined && worst <= remaining) return false;
    // A rodada acaba aqui, sem pedido: o que esperava entra no histórico, e a despedida vem depois dele.
    this.busy = false;
    this.history.push(...this.waiting.splice(0));
    this.options.ceiling?.reached(worst);
    return true;
  }

  private answered(reply: Reply, calls: BrainToolCall[]): void {
    if (this.finished) return;
    this.brainFailures = 0;
    const { text } = reply;
    // A fala vai à transcrição quando acaba de sair, ou cortada na interrupção (`settle`); sem texto, nada.
    if (text === "") reply.settled = true;
    if (text !== "" || calls.length > 0) {
      reply.message = calls.length > 0 ? { role: "assistant", content: text, toolCalls: calls } : { role: "assistant", content: text };
      this.history.push(reply.message);
    }
    if (calls.length > 0) {
      this.pendingTools = { calls, results: new Map() };
      for (const call of calls) this.emitter.emit("toolCall", { id: call.id, name: call.name, args: toolArgs(call.args) });
      return;
    }
    this.roundOver();
  }

  private brainFailed(reply: Reply, failure: BrainFailure, status: number | null): void {
    if (this.finished) return;
    const { id } = this.pieces.brain.piece;
    this.brainFailures += 1;
    if (this.brainFailures >= BRAIN_FAILURES_TO_GIVE_UP) return this.fail("brain", id, failure, `the language model failed ${this.brainFailures} times in a row (${failure}, ${status ?? "no response"})`);
    // O que já foi falado fica no histórico (e vai à transcrição quando sai); a ferramenta de uma volta que falhou não é executada.
    if (reply.text === "") reply.settled = true;
    else {
      reply.message = { role: "assistant", content: reply.text };
      this.history.push(reply.message);
    }
    this.emitter.emit("error", new PipelinePieceError("brain", id, failure, false, `the language model request failed (${failure}, ${status ?? "no response"})`));
    this.roundOver();
    this.say(PIPELINE_BRAIN_RETRY_SPEECH[spokenLanguageOf(this.config.language)]);
  }

  private roundOver(): void {
    this.busy = false;
    const waiting = this.waiting.splice(0);
    this.history.push(...waiting);
    if (waiting.some((message) => message.role === "user" && !this.agreements.has(message))) this.ask();
  }

  // ---- 4 e 6: a voz ----

  private openUtterance(reply?: Reply): Utterance {
    const { piece: synthesizer, apiKey, voiceId, model } = this.pieces.synthesizer;
    const utterance = new LiveUtterance();
    if (reply) utterance.reply = reply;
    this.enqueue(utterance);
    synthesizer.speak({ voiceId, language: this.config.language, ...(model === undefined ? {} : { model }) }, apiKey, { schedule: this.options.schedule }).then(
      (speech) => {
        if (this.finished) return speech.cancel();
        // Os handlers antes do texto que esperava: o consumo sai no envio, e nenhum fica sem dono.
        speech.on("audio", (pcm) => this.play(utterance, pcm));
        speech.on("spoken", (chars) => this.spoken(utterance, chars));
        // O consumo sai no envio, e o que já foi enviado é cobrado mesmo depois do `cancel` da interrupção.
        speech.on("usage", (usage) => this.synthesizerUsage(usage.characters, usage.costMicrocents));
        speech.on("done", () => this.utteranceDone(utterance));
        speech.on("error", (error) => {
          // A fala cortada pela interrupção já não é de ninguém: o erro dela não derruba a ligação.
          if (!utterance.cancelled) this.fail("synthesizer", synthesizer.id, failureOf(error), `synthesizer: ${messageOf(error)}`);
        });
        utterance.opened(speech);
      },
      (error: unknown) => this.fail("synthesizer", synthesizer.id, failureOf(error), `the synthesizer failed to open during the call: ${messageOf(error)}`),
    );
    return utterance;
  }

  /** As falas saem uma depois da outra: a de trás guarda o áudio até a da frente acabar. */
  private enqueue(utterance: Utterance): void {
    this.output.push(utterance);
    if (this.output[0] === utterance) this.drain();
  }

  private play(utterance: Utterance, pcm: Buffer): void {
    // A fala cortada já saiu da fila: o áudio atrasado dela não sairia, e nem fica guardado.
    if (this.finished || utterance.cancelled) return;
    if (this.output[0] === utterance) this.deliver(utterance, pcm);
    else utterance.held.push(pcm);
  }

  /** O `spoken` vem depois do áudio dele: se esse áudio já saiu, é o que quem ligou já ouviu. */
  private spoken(utterance: Utterance, chars: number): void {
    if (this.finished || utterance.cancelled) return;
    if (this.output[0] === utterance) utterance.heard = chars;
    else utterance.heldSpoken = chars;
  }

  /** O áudio vai a quem abriu (o transporte). O primeiro de uma resposta fecha a latência do turno. */
  private deliver(utterance: Utterance, pcm: Buffer): void {
    this.emitter.emit("audio", pcm);
    this.delivered(utterance);
  }

  private utteranceDone(utterance: Utterance): void {
    if (utterance.cancelled) return;
    utterance.finished = true;
    if (this.output[0] === utterance) {
      this.output.shift();
      this.left(utterance);
      this.drain();
    }
  }

  private drain(): void {
    for (let head = this.output[0]; head && !this.finished; head = this.output[0]) {
      for (const pcm of head.held.splice(0)) this.deliver(head, pcm);
      if (head.heldSpoken !== undefined) {
        head.heard = head.heldSpoken;
        head.heldSpoken = undefined;
      }
      if (!head.finished) return;
      this.output.shift();
      this.left(head);
    }
  }

  /** A fala saiu inteira: a resposta vai à transcrição como o cérebro a disse. */
  private left(utterance: Utterance): void {
    if (utterance.reply) this.settle(utterance.reply);
  }

  /**
   * A resposta vai à transcrição, uma vez: inteira quando a fala saiu inteira, ou cortada no que já saiu
   * (`heard`, o `spoken` do áudio entregue) na interrupção e no fim. Cortada, a mensagem dela no
   * histórico passa a ser a fala cortada: o próximo pedido ao cérebro leva o que quem ligou ouviu.
   */
  private settle(reply: Reply, heard?: number): void {
    if (reply.settled) return;
    reply.settled = true;
    const said = heard === undefined ? reply.text : firstCharacters(reply.text, heard).trimEnd();
    if (said.trim() !== "") this.emitter.emit("transcript", { speaker: "agent", text: said });
    if (heard === undefined) return;
    const message = reply.message;
    const index = message ? this.history.indexOf(message) : -1;
    const toolCalls = message?.role === "assistant" ? message.toolCalls : undefined;
    const cut: BrainChatMessage | undefined = toolCalls ? { role: "assistant", content: said, toolCalls } : said === "" ? undefined : { role: "assistant", content: said };
    if (index >= 0) {
      // Sem ferramenta e sem nada ouvido, a mensagem sai: um `assistant` vazio é recusado por alguns provedores.
      if (cut) this.history[index] = cut;
      else this.history.splice(index, 1);
    } else if (cut) {
      // A rodada cortada no meio do pedido ainda não estava no histórico.
      this.history.push(cut);
    }
    reply.message = cut;
  }

  /**
   * Quem ligou falou por cima da resposta (fatia 4): a voz e o pedido ao cérebro param, a fala do
   * agente fica no histórico e na transcrição só até onde saiu, e o próximo pedido segue do que quem
   * ligou disser. O que já foi enviado à voz e ao cérebro é cobrado (o consumo sai no envio, e o
   * cérebro cancelado emite o dele); o texto que esperava a voz abrir não foi enviado, e não é. As
   * falas de `say` e as prontas não se interrompem: a despedida e a guarda sempre saem inteiras.
   */
  private interrupt(): void {
    this.emitter.emit("interrupted");
    // O pedido aberto para: o texto dele que já saiu está na fala da fila (o texto abre a fala), e o resto não sai.
    const chat = this.chat;
    if (chat) {
      this.chat = undefined;
      chat.cancel();
    }
    const kept: Utterance[] = [];
    for (const utterance of this.output.splice(0)) {
      if (!utterance.reply) {
        kept.push(utterance);
        continue;
      }
      utterance.cancel();
      this.settle(utterance.reply, utterance.heard);
    }
    this.output.push(...kept);
    if (this.pendingTools) this.toolsInterrupted = true;
    else if (this.busy) {
      // A rodada acabou na interrupção: o que esperava entra no histórico, e o próximo pedido é o da
      // fala nova de quem ligou (o trecho final dela, ou a guarda que fecha o turno pelo parcial).
      this.busy = false;
      this.history.push(...this.waiting.splice(0));
    }
    this.drain();
  }

  private stopTalking(): void {
    const chat = this.chat;
    this.chat = undefined;
    chat?.cancel();
    // O que já saiu vai à transcrição, cortado, antes do `closed`.
    for (const utterance of this.output.splice(0)) {
      utterance.cancel();
      if (utterance.reply) this.settle(utterance.reply, utterance.heard);
    }
  }

  // ---- 3.4: a falha ----

  private fail(piece: PipelinePieceKind, id: string, reason: Failure, message: string): void {
    if (this.finished) return;
    this.finished = true;
    this.stopTalking();
    // A fala de falha (ou a de transferência) já estava pronta: não depende da voz estar viva.
    const text = this.failureSpeech;
    const speech = this.fixedAudio.get(text);
    if (speech) {
      this.emitter.emit("transcript", { speaker: "agent", text });
      this.emitter.emit("audio", speech);
    }
    this.chargeOpening();
    this.emitter.emit("error", new PipelinePieceError(piece, id, reason, true, message));
    if (piece === "transcriber") return void this.emitter.emit("closed", "failed");
    // O ouvido fecha antes do `closed`, para o consumo dele ainda entrar na ligação, mesmo quando o
    // `close()` da peça só entrega o consumo depois. Com prazo: a peça que não fecha não segura o fim.
    let cancel: () => void = () => undefined;
    const deadline = new Promise<void>((resolve) => {
      const schedule = this.options.schedule ?? ((fn: () => void, ms: number) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      });
      cancel = schedule(resolve, TRANSCRIBER_CLOSE_MS);
    });
    void Promise.race([this.transcription.close().catch(() => undefined), deadline]).then(() => {
      cancel();
      this.emitter.emit("closed", "failed");
    });
  }

  // ---- 3.3: o custo por peça ----

  private transcriberUsage(usage: Usage): void {
    const { piece } = this.pieces.transcriber;
    this.emitter.emit("pieceUsage", { piece: "transcriber", id: piece.id, usage, costMicrocents: estimateCostMicrocents(piece.pricing, usage), estimated: false });
  }

  private synthesizerUsage(characters: number, costMicrocents: number | undefined): void {
    this.emitter.emit("pieceUsage", synthesizerLine(this.pieces.synthesizer, characters, costMicrocents));
  }

  /**
   * O custo de um pedido ao cérebro, pela regra da seção 3.2: a recusa HTTP (fora de 2xx) com `{}` é
   * zero medido. Em qualquer outro fim, `{}` é consumo não declarado (a escrita em cache da Anthropic,
   * por exemplo): com o preço conhecido, a linha sai **estimada** pelo que foi e voltou, um token por
   * byte (a regra do Jev), nunca zero. Sem preço, o custo fica ausente (não medido); a sessão recusa
   * abrir com peça sem preço (`pipeline_piece_unpriced`), então isso só sobra para quem abre sem ela.
   */
  private brainUsage(usage: Usage, estimated: boolean, end: { ok: true } | { ok: false; status: number | null } | { cancelled: true }, sent: () => Usage): void {
    const { piece, model, price } = this.pieces.brain;
    const refused = "ok" in end && !end.ok && end.status !== null && (end.status < 200 || end.status >= 300);
    const declared = typeof usage.inputTokens === "number";
    if (refused && !declared) return this.emitter.emit("pieceUsage", { piece: "brain", id: piece.id, model, usage, costMicrocents: 0, estimated });
    const counted = declared ? usage : sent();
    const cost = price === undefined ? undefined : estimateCostMicrocents(price, counted);
    this.emitter.emit("pieceUsage", { piece: "brain", id: piece.id, model, usage: counted, ...(cost === undefined ? {} : { costMicrocents: cost }), estimated: estimated || !declared });
  }
}

/** A linha de custo da voz: caracteres enviados, com o preço do modelo, ou sem custo (não medido). */
function synthesizerLine(synthesizer: PipelinePieces["synthesizer"], characters: number, costMicrocents: number | undefined): PieceUsageLine {
  return {
    piece: "synthesizer",
    id: synthesizer.piece.id,
    model: synthesizer.model ?? synthesizer.piece.defaultModel,
    usage: {},
    characters,
    ...(costMicrocents === undefined ? {} : { costMicrocents }),
    estimated: true,
  };
}

export function createPipelineEngine(engineOptions: PipelineEngineOptions = {}): PipelineEngine {
  const defer = engineOptions.defer ?? ((task) => void setImmediate(task));
  return {
    id: "pipeline",
    label: "Pipeline (transcription, language model, and voice)",
    provider: "pipeline",
    // Cada peça declara onde processa; o motor sozinho não processa nada.
    processingLocation: { kind: "undeclared" },
    // Sem chave própria: cada peça traz a dela em `PipelineConnectOptions`.
    keyless: true,
    // Monta as peças de `agents.pipeline`: nunca é o `engine` de um agente.
    assembled: true as const,
    pricing: { centsPerMinute: 0, checkedOn: "2026-11-23", source: "pipeline: each component reports its cost through the pieceUsage event" },
    async connect(config, _apiKey, options) {
      const pieces = options?.pieces;
      if (!pieces || !options.organizationId) throw new Error("pipeline: connect requires the components and organization (PipelineConnectOptions)");
      if (!pieces.brain.piece.chat) throw new PipelineOpenError("brain", pieces.brain.piece.id, "unexpected_response", [], `pipeline: language model ${pieces.brain.piece.id} does not support chat`);
      const { transcriber, synthesizer } = pieces;
      const timing = { schedule: options.schedule, readyTimeoutMs: options.readyTimeoutMs };
      const { clock } = options;
      // Com a transferência depois da queda, a fala de transferência fica pronta no lugar da de falha.
      const failureSpeech = (options.transferOnFailure === true ? PIPELINE_TRANSFER_SPEECH : PIPELINE_FAILURE_SPEECH)[spokenLanguageOf(config.language)];
      const now = clock ? (): number => clock.now().getTime() : undefined;
      const startedAt = now?.();
      // O fim de cada etapa da abertura, no relógio da sessão (a nota da chave).
      const ended: { transcriber?: number; fixed?: number } = {};
      // As duas aberturas ao mesmo tempo; qualquer recusa é recusa de abertura, e a outra é fechada.
      const [heard, fixed] = await Promise.allSettled([
        transcriber.piece.connect({ language: config.language, vocabulary: (config.vocabulary ?? []).slice(0, transcriber.piece.maxVocabulary) }, transcriber.apiKey, timing).finally(() => (ended.transcriber = now?.())),
        prepareFixedSpeech(
          synthesizer.piece,
          options.organizationId,
          { voiceId: synthesizer.voiceId, language: config.language, ...(synthesizer.model === undefined ? {} : { model: synthesizer.model }) },
          [failureSpeech, ...(options.fixedSpeech ?? [])],
          synthesizer.apiKey,
          { schedule: options.schedule, ...(engineOptions.fixedSpeechCache ? { cache: engineOptions.fixedSpeechCache } : {}), ...(now ? { now } : {}) },
        ).finally(() => (ended.fixed = now?.())),
      ]);
      if (heard.status === "rejected" || fixed.status === "rejected") {
        if (heard.status === "fulfilled") await heard.value.close().catch(() => undefined);
        // As falas fixas que ficaram prontas antes de a outra peça recusar já foram pagas: o custo vai junto da recusa.
        const spent: PieceUsageLine[] = [];
        if (fixed.status === "fulfilled" && fixed.value.usage.characters > 0) spent.push(synthesizerLine(synthesizer, fixed.value.usage.characters, fixed.value.usage.costMicrocents));
        if (heard.status === "rejected") throw new PipelineOpenError("transcriber", transcriber.piece.id, failureOf(heard.reason), spent, `transcriber: ${messageOf(heard.reason)}`);
        const reason: unknown = (fixed as PromiseRejectedResult).reason;
        throw new PipelineOpenError("synthesizer", synthesizer.piece.id, failureOf(reason), spent, `voz: ${messageOf(reason)}`);
      }
      const doneAt = now?.();
      const opening: PipelineOpening | undefined =
        startedAt === undefined || doneAt === undefined || ended.transcriber === undefined || ended.fixed === undefined
          ? undefined
          : {
              transcriberMs: ended.transcriber - startedAt,
              fixedSpeechMs: ended.fixed - startedAt,
              keyCheckMs: fixed.value.keyCheckMs ?? null,
              fixedSpeech: new Set([failureSpeech, ...(options.fixedSpeech ?? [])]).size,
              fromCache: fixed.value.cached,
              totalMs: doneAt - startedAt,
            };
      return new PipelineSession(
        config,
        pieces,
        heard.value,
        fixed.value.audio,
        failureSpeech,
        fixed.value.usage,
        { fetch: engineOptions.fetch, brainTimeoutMs: engineOptions.brainTimeoutMs ?? BRAIN_TIMEOUT_MS, schedule: options.schedule, ceiling: options.ceiling, clock },
        defer,
        opening,
      );
    },
    async checkKey() {
      // Cada peça confere a própria chave; o motor não tem uma.
      return { result: "not_needed" };
    },
  };
}

/** O motor da pasta (`loadEngines()`), sem opções: a sessão de cada ligação usa o dela (`createPipelineEngine`). */
export default createPipelineEngine();
