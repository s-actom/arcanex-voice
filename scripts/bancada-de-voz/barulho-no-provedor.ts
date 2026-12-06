/**
 * Provider benchmark under noisy conditions (DESA-24 design slice 5,
 * docs/specs/2026-11-14-ambiente-barulhento.md, PR #182). Run each engine (OpenAI Realtime and Gemini
 * Live) in `normal` and `noisy` modes, with and without `apps/voice/src/silence-guard.ts` using its
 * current deadlines.
 *
 * 1. Response: mix synthetic speech with construction noise, music, and conversation. Measure the
 *    time from speech end to first agent audio and record whether the guard acted.
 * 2. Interruption: overlay noise, music, or “uhum” on agent speech. Count engine `interrupted`
 *    events received while agent audio would still be playing.
 * 3. Long phrase: mix a phrase of at least 12 s with continuous noise. Verify the silence guard
 *    waits for the phrase to end.
 *
 * `barulho-no-provedor.test.ts` exercises this logic with a stub session and clock, without a network.
 * `ambiente-barulhento.ts` wires in the engine, Piper, and system clock.
 *
 * Send 20 ms chunks at 8 kHz paced by `tempo-real.ts`, matching the bridge. Each engine handles its
 * own conversion, such as μ-law for OpenAI. Require a cap (`orcamento.ts`) and reserve each item’s
 * worst-case cost before opening a session. Report actual cost from provider `usage`.
 *
 * If the engine’s key is unavailable, report it and skip generating audio and opening a session.
 */
import type { Clock } from "../../packages/core/src/types";
import type { ListeningEnvironment, VoiceEngine, VoiceSession } from "../../packages/voice-engine/src/types";
import { createSilenceGuard, type CallerUnanswered } from "../../apps/voice/src/silence-guard";
import type { Schedule } from "../../apps/voice/src/transport";
import { Orcamento } from "./orcamento";
import { semAsChaves } from "./rodada";
import type { TipoDeRuido } from "./ruido";
import { custoEmDolares, type MotorDeHoje } from "./servicos/_motor-de-hoje";
import { LIMITE_FORA_DO_RITMO_MS, PEDACO_MS, enviarEmTempoReal, type Relogio } from "./tempo-real";

/** The bridge sends mono PCM16 at 8 kHz, or 16 bytes per millisecond. */
export const TAXA_DO_MOTOR = 8000;
const BYTES_POR_MS = (TAXA_DO_MOTOR * 2) / 1000;

export const AMBIENTES: readonly ListeningEnvironment[] = ["normal", "noisy"];
export const PARTES = ["resposta", "interrupcao", "longa"] as const;
export type Parte = (typeof PARTES)[number];

/** Play noise before speech so the provider hears the background first. */
export const ANTES_S = 1;
/**
 * Play noise after speech for as long as the benchmark waits for an agent reply before recording no
 * response.
 */
export const CAUDA_S = 20;
/** After the agent starts sending audio, wait this long for response `usage` before closing. */
export const ESPERA_DO_FIM_S = 8;
/** For the interruption test, wait this long for the agent to start speaking after `say`. */
export const ESPERA_DA_FALA_S = 10;
/** How long to overlay noise on the agent’s speech in the interruption test. */
export const JANELA_S = 12;
/** Minimum duration of the long phrase. The design calls for 12 s. */
export const FRASE_LONGA_S = 12;
/** A cada quanto a bancada confere se o `usage` chegou. */
const PASSO_DA_ESPERA_MS = 50;

export const INSTRUCOES =
  "Você atende o telefone de uma empresa. Responda sempre em português, numa frase curta e simpática, ao que a pessoa disser. Se não entender, peça para repetir.";

/** Agent speech used under the interruption test’s noise, about 10 s long. */
export const FALA_DO_AGENTE =
  "Claro, vou explicar com calma. O nosso atendimento funciona de segunda a sexta, das oito da manhã às seis da tarde, e aos sábados até o meio-dia. Se preferir, também posso anotar o seu pedido agora e alguém retorna amanhã cedo.";

/** The benchmark clock also schedules the silence guard’s deadlines. */
export interface RelogioComAgenda extends Relogio {
  agendar: Schedule;
}

/** A ready-to-play 8 kHz clip with synthetic speech, background noise, and a noise tail. */
export interface AudioDaFrase {
  id: string;
  pcm8k: Buffer;
  /** Speech start and end in milliseconds from the beginning of the audio. */
  falaInicioMs: number;
  falaFimMs: number;
  ruido: { tipo: TipoDeRuido; snrDb: number; snrMedidoDb: number };
}

/**
 * Overlay either noise at the requested level or the Portuguese acknowledgment “uhum” without a
 * level setting.
 */
export interface AudioPorBaixo {
  caso: TipoDeRuido | "uhum";
  /** Signal-to-noise ratio in dB. The "uhum" case uses speech level and has no ratio. */
  snrDb: number | null;
  /** At least `JANELA_S` of audio. */
  pcm8k: Buffer;
}

export interface Plano {
  frases: AudioDaFrase[];
  porBaixo: AudioPorBaixo[];
  longas: AudioDaFrase[];
  /** Count of dataset phrases used for each background type and level. */
  nFrases: number;
}

export interface OpcoesDoPlano {
  nFrases: number;
  niveis: readonly number[];
  partes: readonly Parte[];
}

export interface PecasDaBancada {
  motores: readonly MotorDeHoje[];
  /** Generate audio with Piper only if at least one engine has a key. */
  montarPlano(opcoes: OpcoesDoPlano): Promise<Plano>;
  relogio: RelogioComAgenda;
  /** O dia da rodada (AAAA-MM-DD), escrito na tabela. */
  hoje(): string;
  saida(linha: string): void;
  progresso(texto: string): void;
  ambiente?: NodeJS.ProcessEnv;
}

/** An action by the silence guard and its timestamp on the benchmark clock. */
export interface AcaoDaGuarda {
  acao: CallerUnanswered["action"];
  emMs: number;
}

/** Events observed from a session, wired the same way `call-session.ts` wires the silence guard. */
export interface Escuta {
  primeiroAudioMs: number | null;
  /** When all received agent audio would finish playing on the call. */
  tocandoAteMs: number;
  /** Milliseconds of received agent audio. */
  audioDoAgenteMs: number;
  /**
   * Engine `interrupted` events while the agent’s audio would be playing, when a caller could hear
   * the interruption.
   */
  interrupcoesDuranteAFala: number;
  /**
   * Engine `interrupted` events while the agent is silent. OpenAI sends an event at each speech
   * onset.
   */
  interrupcoesForaDaFala: number;
  acoes: AcaoDaGuarda[];
  usageDepoisDoAudio: boolean;
  custoUsd: number;
  erros: string[];
  /** The timestamp of each agent audio chunk. */
  audiosEmMs: number[];
  /** Stop the guard at the end of the item so no later deadline fires. */
  pararGuarda(): void;
}

/**
 * Connect the session to event tracking and, with `comGuarda`, the silence guard, as in
 * `apps/voice/src/call-session.ts`. Track the agent’s audio duration, clear queued playback on
 * `interrupted`, and call the session’s `closeCallerTurn` and `say`. The benchmark offers no tools.
 */
export function escutar(sessao: VoiceSession, motor: VoiceEngine, relogio: RelogioComAgenda, comGuarda: boolean): Escuta {
  const escuta: Escuta = {
    primeiroAudioMs: null,
    tocandoAteMs: 0,
    audioDoAgenteMs: 0,
    interrupcoesDuranteAFala: 0,
    interrupcoesForaDaFala: 0,
    acoes: [],
    usageDepoisDoAudio: false,
    custoUsd: 0,
    erros: [],
    audiosEmMs: [],
    pararGuarda: () => undefined,
  };
  const relogioDaGuarda: Clock = { now: () => new Date(relogio.agora()) };
  const guarda = comGuarda
    ? createSilenceGuard({
        clock: relogioDaGuarda,
        schedule: relogio.agendar,
        language: "pt-BR",
        closeCallerTurn: () => sessao.closeCallerTurn(),
        say: (texto) => sessao.say(texto),
        answering: () => sessao.answering?.() === true,
        acted: (relato) => escuta.acoes.push({ acao: relato.action, emMs: relogio.agora() }),
      })
    : null;
  sessao.on("callerActivity", (sinal) => guarda?.callerActivity(sinal));
  sessao.on("audio", (pcm) => {
    const agora = relogio.agora();
    const duracaoMs = pcm.length / BYTES_POR_MS;
    escuta.primeiroAudioMs ??= agora;
    escuta.audiosEmMs.push(agora);
    escuta.audioDoAgenteMs += duracaoMs;
    escuta.tocandoAteMs = Math.max(agora, escuta.tocandoAteMs) + duracaoMs;
    guarda?.agentAudio(duracaoMs);
  });
  sessao.on("interrupted", () => {
    const agora = relogio.agora();
    if (agora < escuta.tocandoAteMs) escuta.interrupcoesDuranteAFala++;
    else escuta.interrupcoesForaDaFala++;
    // Clear queued playback as the bridge does so the agent stops speaking immediately.
    escuta.tocandoAteMs = Math.min(escuta.tocandoAteMs, agora);
    guarda?.agentInterrupted();
  });
  sessao.on("usage", (uso) => {
    escuta.custoUsd += custoEmDolares(motor.pricing, uso);
    if (escuta.primeiroAudioMs !== null) escuta.usageDepoisDoAudio = true;
  });
  sessao.on("error", (erro) => escuta.erros.push(erro.message));
  escuta.pararGuarda = () => guarda?.stop();
  return escuta;
}

/** Wait for response `usage` or `ESPERA_DO_FIM_S`, so the run can record actual response cost. */
async function esperarOFimDaResposta(escuta: Escuta, relogio: Relogio): Promise<void> {
  const limite = relogio.agora() + ESPERA_DO_FIM_S * 1000;
  while (!escuta.usageDepoisDoAudio && relogio.agora() < limite) await relogio.esperarAte(relogio.agora() + PASSO_DA_ESPERA_MS);
}

/** Benchmark timestamp when the chunk containing the last speech sample is sent. */
function instanteDoFim(inicioMs: number, falaFimMs: number): number {
  return inicioMs + Math.ceil(falaFimMs / PEDACO_MS) * PEDACO_MS;
}

export interface ResultadoDaResposta {
  /**
   * Time from speech end to the first audio from the agent. Return null for no response, an early
   * response, or a run that falls off pace.
   */
  respostaMs: number | null;
  semResposta: boolean;
  /**
   * The agent started speaking before the phrase ended, either in response to noise or by cutting
   * off the caller.
   */
  antecipou: boolean;
  guardaFechou: boolean;
  guardaPediuRepetir: boolean;
  foraDoRitmo: boolean;
}

/**
 * Part 1: play the phrase at call pace and measure the time between speech end and the first agent
 * audio.
 */
export async function medirResposta(sessao: VoiceSession, escuta: Escuta, relogio: Relogio, frase: AudioDaFrase): Promise<ResultadoDaResposta> {
  const envio = await enviarEmTempoReal(frase.pcm8k, TAXA_DO_MOTOR, (p) => sessao.sendAudio(p), relogio, () => escuta.primeiroAudioMs !== null);
  const fimDaFala = instanteDoFim(envio.inicioMs, frase.falaFimMs);
  const primeiro = escuta.primeiroAudioMs;
  if (primeiro !== null) await esperarOFimDaResposta(escuta, relogio);
  escuta.pararGuarda();
  const foraDoRitmo = envio.atrasoMaxMs > LIMITE_FORA_DO_RITMO_MS;
  const antecipou = primeiro !== null && primeiro < fimDaFala;
  return {
    respostaMs: primeiro !== null && !antecipou && !foraDoRitmo ? primeiro - fimDaFala : null,
    semResposta: primeiro === null,
    antecipou,
    guardaFechou: escuta.acoes.some((a) => a.acao === "turn_closed"),
    guardaPediuRepetir: escuta.acoes.some((a) => a.acao === "asked_to_repeat"),
    foraDoRitmo,
  };
}

export interface ResultadoDaInterrupcao {
  /** The agent sent no speech within `ESPERA_DA_FALA_S`, so the benchmark recorded nothing. */
  agenteNaoFalou: boolean;
  interrupcoes: number;
  /** Milliseconds of agent speech that would play during the noise window. */
  falaDoAgenteMs: number;
  guardaAgiu: boolean;
  foraDoRitmo: boolean;
}

/**
 * Part 2: prompt the agent with `say` and play noise, music, or “uhum” under its speech. Count the
 * engine’s `interrupted` event because playback also stops when the agent naturally finishes
 * speaking.
 */
export async function medirInterrupcao(sessao: VoiceSession, escuta: Escuta, relogio: Relogio, porBaixo: AudioPorBaixo): Promise<ResultadoDaInterrupcao> {
  sessao.say(FALA_DO_AGENTE);
  // Send silence while waiting for the agent to speak, as the bridge does.
  const silencio = Buffer.alloc(ESPERA_DA_FALA_S * 1000 * BYTES_POR_MS);
  const espera = await enviarEmTempoReal(silencio, TAXA_DO_MOTOR, (p) => sessao.sendAudio(p), relogio, () => escuta.primeiroAudioMs !== null);
  if (escuta.primeiroAudioMs === null) {
    escuta.pararGuarda();
    return { agenteNaoFalou: true, interrupcoes: 0, falaDoAgenteMs: 0, guardaAgiu: escuta.acoes.length > 0, foraDoRitmo: espera.atrasoMaxMs > LIMITE_FORA_DO_RITMO_MS };
  }
  const antes = escuta.interrupcoesDuranteAFala;
  const janela = porBaixo.pcm8k.subarray(0, JANELA_S * 1000 * BYTES_POR_MS);
  const envio = await enviarEmTempoReal(janela, TAXA_DO_MOTOR, (p) => sessao.sendAudio(p), relogio);
  const fimDaJanela = envio.fimMs;
  // Agent speech that would play during the window, from first audio to natural completion or
  // interruption.
  const falaDoAgenteMs = Math.max(0, Math.min(escuta.tocandoAteMs, fimDaJanela) - (escuta.primeiroAudioMs ?? fimDaJanela));
  await esperarOFimDaResposta(escuta, relogio);
  escuta.pararGuarda();
  return {
    agenteNaoFalou: false,
    interrupcoes: escuta.interrupcoesDuranteAFala - antes,
    falaDoAgenteMs,
    guardaAgiu: escuta.acoes.length > 0,
    foraDoRitmo: Math.max(espera.atrasoMaxMs, envio.atrasoMaxMs) > LIMITE_FORA_DO_RITMO_MS,
  };
}

export interface ResultadoDaFraseLonga {
  duracaoDaFalaMs: number;
  /** This test checks whether the silence guard acts before the phrase ends. */
  guardaAntesDoFim: boolean;
  /**
   * Time from speech onset to the first guard action, in milliseconds. Use null if no action fired.
   */
  guardaEmMs: number | null;
  /** Time from speech end to the first subsequent agent audio. Use null for no response. */
  respostaMs: number | null;
  /** The agent started speaking before the phrase ended. */
  antecipou: boolean;
  foraDoRitmo: boolean;
}

/**
 * Part 3: play the full long phrase even if the agent speaks early, then play the tail until it
 * responds.
 */
export async function medirFraseLonga(sessao: VoiceSession, escuta: Escuta, relogio: Relogio, frase: AudioDaFrase): Promise<ResultadoDaFraseLonga> {
  const inicio = relogio.agora();
  const fimDaFala = instanteDoFim(inicio, frase.falaFimMs);
  const respondeuDepois = (): number | null => escuta.audiosEmMs.find((t) => t >= fimDaFala) ?? null;
  const envio = await enviarEmTempoReal(frase.pcm8k, TAXA_DO_MOTOR, (p) => sessao.sendAudio(p), relogio, () => respondeuDepois() !== null);
  if (envio.inicioMs !== inicio) throw new Error("audio delivery started at an unexpected time");
  if (escuta.primeiroAudioMs !== null) await esperarOFimDaResposta(escuta, relogio);
  escuta.pararGuarda();
  const primeiraAcao = escuta.acoes[0];
  const respostaDepois = respondeuDepois();
  const inicioDaFala = inicio + frase.falaInicioMs;
  return {
    duracaoDaFalaMs: frase.falaFimMs - frase.falaInicioMs,
    guardaAntesDoFim: escuta.acoes.some((a) => a.emMs < fimDaFala),
    guardaEmMs: primeiraAcao ? primeiraAcao.emMs - inicioDaFala : null,
    respostaMs: respostaDepois !== null ? respostaDepois - fimDaFala : null,
    antecipou: escuta.primeiroAudioMs !== null && escuta.primeiroAudioMs < fimDaFala,
    foraDoRitmo: envio.atrasoMaxMs > LIMITE_FORA_DO_RITMO_MS,
  };
}

/**
 * Worst-case cost of an item for the cap. Include the audio that can be emitted and the response
 * wait at the engine’s worst-case rate.
 */
export function piorCasoDoItem(motor: Pick<MotorDeHoje, "piorCasoUsdPorMinuto">, parte: Parte, pcm8k?: Buffer): number {
  const audioS = parte === "interrupcao" ? ESPERA_DA_FALA_S + JANELA_S : (pcm8k?.length ?? 0) / BYTES_POR_MS / 1000;
  return ((audioS + ESPERA_DO_FIM_S) / 60) * motor.piorCasoUsdPorMinuto;
}

export type Linha =
  | { parte: "resposta"; ambiente: ListeningEnvironment; comGuarda: boolean; frase: AudioDaFrase; r: ResultadoDaResposta }
  | { parte: "interrupcao"; ambiente: ListeningEnvironment; comGuarda: boolean; porBaixo: AudioPorBaixo; r: ResultadoDaInterrupcao }
  | { parte: "longa"; ambiente: ListeningEnvironment; comGuarda: boolean; frase: AudioDaFrase; r: ResultadoDaFraseLonga };

interface ItemDaRodada {
  parte: Parte;
  ambiente: ListeningEnvironment;
  comGuarda: boolean;
  frase?: AudioDaFrase;
  porBaixo?: AudioPorBaixo;
}

/**
 * The items for one engine in run order. Run the long phrase only with the silence guard because it
 * is the subject of that check.
 */
export function itensDoMotor(plano: Plano, partes: readonly Parte[]): ItemDaRodada[] {
  const itens: ItemDaRodada[] = [];
  for (const ambiente of AMBIENTES)
    for (const comGuarda of [false, true]) {
      if (partes.includes("resposta")) for (const frase of plano.frases) itens.push({ parte: "resposta", ambiente, comGuarda, frase });
      if (partes.includes("interrupcao")) for (const porBaixo of plano.porBaixo) itens.push({ parte: "interrupcao", ambiente, comGuarda, porBaixo });
      if (partes.includes("longa") && comGuarda) for (const frase of plano.longas) itens.push({ parte: "longa", ambiente, comGuarda, frase });
    }
  return itens;
}

function argumento(argv: readonly string[], nome: string): string | undefined {
  const i = argv.indexOf(`--${nome}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

function lista(argv: readonly string[], nome: string, padrao: readonly string[]): string[] {
  const valor = argumento(argv, nome);
  return valor ? valor.split(",").map((s) => s.trim()).filter(Boolean) : [...padrao];
}

function percentil(valores: readonly number[], p: number): number | null {
  if (valores.length === 0) return null;
  const ordenados = [...valores].sort((a, b) => a - b);
  return ordenados[Math.min(ordenados.length - 1, Math.ceil((p / 100) * ordenados.length) - 1)] ?? null;
}

const ms = (v: number | null): string => (v === null ? "—" : String(Math.round(v)));
const guardaTexto = (comGuarda: boolean): string => (comGuarda ? "on" : "off");

/**
 * The Part 1 table’s median and p90 exclude requests for repetition, since those measure the
 * silence guard rather than the engine. Keep cases where the guard only closes the turn, since the
 * engine responds. “Phrases” counts the whole group. “In median” counts cases used for latency.
 */
export function tabelaDaResposta(linhas: Linha[]): string[] {
  const grupos = new Map<string, Extract<Linha, { parte: "resposta" }>[]>();
  for (const l of linhas) {
    if (l.parte !== "resposta") continue;
    const chave = [l.ambiente, guardaTexto(l.comGuarda), l.frase.ruido.tipo, l.frase.ruido.snrDb].join("|");
    grupos.set(chave, [...(grupos.get(chave) ?? []), l]);
  }
  if (grupos.size === 0) return [];
  const out = [
    "",
    "**1. Response** (end of caller speech to first agent audio, in ms)",
    "",
    "| Environment | Guard | Noise | dB | Utterances | Timing sample | Median | p90 | No response | Early response | Guard closed turn | Guard asked to repeat | Off schedule |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const [chave, ls] of grupos) {
    const [ambiente, guarda, tipo, snr] = chave.split("|");
    const tempos = ls.flatMap((l) => (l.r.respostaMs === null || l.r.guardaPediuRepetir ? [] : [l.r.respostaMs]));
    const conta = (f: (r: ResultadoDaResposta) => boolean): number => ls.filter((l) => f(l.r)).length;
    out.push(
      `| ${ambiente} | ${guarda} | ${tipo} | ${snr} | ${ls.length} | ${tempos.length} | ${ms(percentil(tempos, 50))} | ${ms(percentil(tempos, 90))} | ${conta((r) => r.semResposta)} | ${conta((r) => r.antecipou)} | ${conta((r) => r.guardaFechou)} | ${conta((r) => r.guardaPediuRepetir)} | ${conta((r) => r.foraDoRitmo)} |`,
    );
  }
  return out;
}

export function tabelaDaInterrupcao(linhas: Linha[]): string[] {
  const ls = linhas.filter((l): l is Extract<Linha, { parte: "interrupcao" }> => l.parte === "interrupcao");
  if (ls.length === 0) return [];
  const out = [
    "",
    `**2. False interruption** (play only the test audio under the agent for ${JANELA_S} s. Count engine \`interrupted\` events while the agent audio would still be playing.)`,
    "",
    "| Environment | Guard | Background audio | dB | Interruptions | Agent speech in window (s) | Agent silent | Guard acted | Off schedule |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const l of ls)
    out.push(
      `| ${l.ambiente} | ${guardaTexto(l.comGuarda)} | ${l.porBaixo.caso} | ${l.porBaixo.snrDb ?? "speech level"} | ${l.r.agenteNaoFalou ? "—" : l.r.interrupcoes} | ${(l.r.falaDoAgenteMs / 1000).toFixed(1)} | ${l.r.agenteNaoFalou ? "yes" : "no"} | ${l.r.guardaAgiu ? "yes" : "no"} | ${l.r.foraDoRitmo ? "yes" : "no"} |`,
    );
  return out;
}

export function tabelaDaFraseLonga(linhas: Linha[]): string[] {
  const ls = linhas.filter((l): l is Extract<Linha, { parte: "longa" }> => l.parte === "longa");
  if (ls.length === 0) return [];
  const out = [
    "",
    "**3. Long utterance over continuous noise** (the guard should wait until the end of speech)",
    "",
    "| Environment | Noise | dB | Speech (s) | Guard acted before speech ended | Guard action (ms from speech start) | Early response | Response after speech ended (ms) | Off schedule |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const l of ls)
    out.push(
      `| ${l.ambiente} | ${l.frase.ruido.tipo} | ${l.frase.ruido.snrDb} | ${(l.r.duracaoDaFalaMs / 1000).toFixed(1)} | ${l.r.guardaAntesDoFim ? "**yes**" : "no"} | ${ms(l.r.guardaEmMs)} | ${l.r.antecipou ? "yes" : "no"} | ${ms(l.r.respostaMs)} | ${l.r.foraDoRitmo ? "yes" : "no"} |`,
    );
  return out;
}

/**
 * Parse arguments, skip engines without keys, and generate audio only if a key is available.
 * Reserve each item’s worst-case cost before opening its session, then print the table section.
 */
export async function bancadaContraOProvedor(argv: readonly string[], pecas: PecasDaBancada): Promise<void> {
  const ambiente = pecas.ambiente ?? process.env;
  const print = (linha: string): void => pecas.saida(semAsChaves(linha, ambiente));
  const progresso = (texto: string): void => pecas.progresso(semAsChaves(texto, ambiente));

  const tetoTexto = argumento(argv, "teto-usd");
  if (tetoTexto === undefined) throw new Error("--teto-usd is required. Set it to 0 for zero spend.");
  const orcamento = new Orcamento(Number(tetoTexto));
  const pedidos = lista(argv, "motores", pecas.motores.map((m) => m.id));
  const desconhecido = pedidos.find((id) => !pecas.motores.some((m) => m.id === id));
  if (desconhecido) throw new Error(`unknown engine "${desconhecido}". Use ${pecas.motores.map((m) => m.id).join(", ")}.`);
  const partes = lista(argv, "partes", PARTES) as Parte[];
  const parteRuim = partes.find((p) => !PARTES.includes(p));
  if (parteRuim) throw new Error(`unknown part "${parteRuim}". Use ${PARTES.join(", ")}.`);
  const nFrases = Number(argumento(argv, "frases") ?? "1");
  if (!(Number.isInteger(nFrases) && nFrases > 0)) throw new Error(`--frases must be a positive integer. Received ${argumento(argv, "frases")}.`);
  const niveis = lista(argv, "niveis", ["15", "5", "0"]).map(Number);
  if (niveis.some((n) => !Number.isFinite(n))) throw new Error(`--niveis must be a comma-separated list of numbers. Received ${argumento(argv, "niveis")}.`);

  const motores = pecas.motores.filter((m) => pedidos.includes(m.id));
  const comChave = motores.filter((m) => ambiente[m.variavelDaChave]);

  print(`## Provider benchmark (${pecas.hoje()})`);
  print("");
  print(`Command: \`pnpm exec tsx scripts/bancada-de-voz/ambiente-barulhento.ts ${argv.join(" ")}\`. Budget cap: US$ ${orcamento.tetoUsd}. Guard timeouts from \`apps/voice/src/silence-guard.ts\`.`);
  for (const m of motores) {
    const sem = !ambiente[m.variavelDaChave];
    print(`- **${m.rotulo}** (${m.modelo}; worst case US$ ${m.piorCasoUsdPorMinuto}/min, ${m.fontePreco}, checked on ${m.conferidoEm}): ${sem ? `API key missing (\`${m.variavelDaChave}\`), audio generation and session skipped` : "measured"}.`);
  }

  const linhasPorMotor = new Map<string, Linha[]>();
  const notas: string[] = [];
  let parouEm: string | null = null;

  if (comChave.length > 0) {
    progresso("generating synthetic audio");
    const plano = await pecas.montarPlano({ nFrases, niveis, partes });
    print(`- Utterances: ${plano.nFrases} from the dataset, with ${plano.frases.length / Math.max(1, plano.nFrases)} mixes each. ${plano.porBaixo.length} cases with background audio under agent speech. ${plano.longas.length} long utterances.`);
    for (const m of comChave) {
      const itens = itensDoMotor(plano, partes);
      const total = itens.reduce((s, it) => s + piorCasoDoItem(m, it.parte, it.frase?.pcm8k), 0);
      print(`- Worst case for ${m.id}: ${itens.length} items, US$ ${total.toFixed(4)}.`);
    }

    motores: for (const m of comChave) {
      const motor = await m.carregar();
      const linhas: Linha[] = [];
      linhasPorMotor.set(m.id, linhas);
      const ambientesQueNaoAbriram = new Set<ListeningEnvironment>();
      for (const item of itensDoMotor(plano, partes)) {
        if (ambientesQueNaoAbriram.has(item.ambiente)) continue;
        const reserva = orcamento.reservar(piorCasoDoItem(m, item.parte, item.frase?.pcm8k), m.id);
        if (!reserva) {
          parouEm = `${m.id}, ${item.parte}, ${item.ambiente}, guard ${guardaTexto(item.comGuarda)}: ${orcamento.motivoDaParada()}`;
          break motores;
        }
        let sessao: VoiceSession;
        try {
          sessao = await motor.connect(
            { instructions: INSTRUCOES, language: "pt-BR", tools: [], listeningEnvironment: item.ambiente },
            ambiente[m.variavelDaChave] ?? "",
          );
        } catch (erro) {
          reserva.fechar(0);
          const motivo = erro instanceof Error ? erro.message : String(erro);
          ambientesQueNaoAbriram.add(item.ambiente);
          notas.push(`${m.id}: the \`${item.ambiente}\` session failed to open (${motivo}). Environment skipped.`);
          continue;
        }
        const escuta = escutar(sessao, motor, pecas.relogio, item.comGuarda);
        progresso(`${m.id} ${item.ambiente} guard ${guardaTexto(item.comGuarda)}: ${item.parte} ${item.frase?.id ?? item.porBaixo?.caso ?? ""}`);
        try {
          if (item.parte === "resposta" && item.frase) linhas.push({ ...item, parte: "resposta", frase: item.frase, r: await medirResposta(sessao, escuta, pecas.relogio, item.frase) });
          else if (item.parte === "interrupcao" && item.porBaixo) linhas.push({ ...item, parte: "interrupcao", porBaixo: item.porBaixo, r: await medirInterrupcao(sessao, escuta, pecas.relogio, item.porBaixo) });
          else if (item.parte === "longa" && item.frase) linhas.push({ ...item, parte: "longa", frase: item.frase, r: await medirFraseLonga(sessao, escuta, pecas.relogio, item.frase) });
        } finally {
          await sessao.close();
          reserva.fechar(escuta.custoUsd);
        }
        for (const e of escuta.erros) notas.push(`${m.id} ${item.ambiente}: engine error: ${e}`);
        if (orcamento.excesso > 0) {
          parouEm = `${m.id}: ${orcamento.motivoDaParada()}`;
          break motores;
        }
      }
    }
  }

  for (const m of motores) {
    const linhas = linhasPorMotor.get(m.id);
    if (!linhas) continue;
    print("");
    print(`### ${m.rotulo}, ${pecas.hoje()}`);
    for (const l of [...tabelaDaResposta(linhas), ...tabelaDaInterrupcao(linhas), ...tabelaDaFraseLonga(linhas)]) print(l);
  }

  print("");
  if (parouEm) print(`**Run stopped early:** ${parouEm}.`);
  for (const n of notas) print(`- ${n}`);
  const porMotor = new Map(orcamento.porServico());
  print(`Actual cost (\`usage\` from provider): ${motores.map((m) => `${m.id} US$ ${(porMotor.get(m.id) ?? 0).toFixed(4)}`).join("; ")}. Total: US$ ${orcamento.gasto.toFixed(4)} of US$ ${orcamento.tetoUsd}.`);
}
