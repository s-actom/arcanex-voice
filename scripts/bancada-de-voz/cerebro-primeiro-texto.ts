/**
 * Benchmark pipeline brain latency to the first `text` from `Brain.chat` (R5, slices 2, 2b, and 2c).
 * Run outside CI using the same privately supplied keys as R4.
 *
 *   # export BANCADA_OPENAI_API_KEY=...  BANCADA_OPENROUTER_API_KEY=...  BANCADA_DEEPSEEK_API_KEY=...
 *   # export BANCADA_ANTHROPIC_API_KEY=...  BANCADA_GEMINI_API_KEY=...
 *   pnpm exec tsx scripts/bancada-de-voz/cerebro-primeiro-texto.ts [--modelo openai=gpt-4.1-mini] [--limite 30]
 *
 * - Time to first text: make 30 sequential requests with invented caller phrases and no tools,
 *   following the design budget in section 3.5. Time from `chat` to the first nonempty `text`, then
 *   cancel the request. Report nearest-rank p50 and p95 (`percentil` in `metricas.ts`).
 * - Usage: use `usage` from `chat`. Cancellation usually leaves an estimate of one token per byte.
 *   Sum these estimates, count how many were estimated, and leave invoice comparison out.
 *
 * A brain with no key is reported as "not measured (API key missing: VAR)" and exits 0. Redact keys
 * from all output.
 */
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Brain, BrainChatRequest } from "../../packages/voice-engine/src/brain";
import anthropic from "../../packages/voice-engine/src/brains/anthropic";
import deepseek from "../../packages/voice-engine/src/brains/deepseek";
import gemini from "../../packages/voice-engine/src/brains/gemini";
import openai from "../../packages/voice-engine/src/brains/openai";
import openrouter from "../../packages/voice-engine/src/brains/openrouter";
import { PIPELINE_BRAIN_MAX_TOKENS } from "../../packages/voice-engine/src/engines/pipeline";
import type { Usage } from "../../packages/voice-engine/src/types";
import { percentil } from "./metricas";

/**
 * Conversation models in this slice, with their credential variables and inexpensive, fast
 * defaults.
 */
export const CEREBROS: readonly { brain: Brain; variavel: string; modelo: string }[] = [
  { brain: openai, variavel: "BANCADA_OPENAI_API_KEY", modelo: "gpt-4.1-mini" },
  { brain: openrouter, variavel: "BANCADA_OPENROUTER_API_KEY", modelo: "openai/gpt-4.1-mini" },
  { brain: deepseek, variavel: "BANCADA_DEEPSEEK_API_KEY", modelo: "deepseek-chat" },
  // The least expensive model in `PRICES` from `brains/anthropic.ts` (US$ 1 and US$ 5 per million
  // tokens).
  { brain: anthropic, variavel: "BANCADA_ANTHROPIC_API_KEY", modelo: "claude-haiku-4-5-20251001" },
  // The least expensive model in `PRICES` from `brains/gemini.ts` (US$ 0.10 and US$ 0.40 per million tokens).
  { brain: gemini, variavel: "BANCADA_GEMINI_API_KEY", modelo: "gemini-2.5-flash-lite" },
];

export const INSTRUCAO = "Você atende o telefone de uma clínica. Responda em uma frase curta, em português.";

/** Invented short caller phrases without real names or personal information. */
export const PEDIDOS: readonly string[] = [
  "Bom dia, queria marcar uma consulta.",
  "Vocês atendem no sábado?",
  "Qual é o endereço da clínica?",
  "Tem horário amanhã de manhã?",
  "Quanto custa a consulta?",
  "Aceitam cartão de crédito?",
  "Preciso remarcar o meu horário.",
  "Quero cancelar a consulta de terça.",
  "Vocês têm estacionamento?",
  "Que horas vocês abrem?",
  "Posso levar o meu filho junto?",
  "O exame precisa de jejum?",
  "Quanto tempo demora o resultado?",
  "Vocês atendem convênio?",
  "Tem vaga para hoje à tarde?",
  "Onde fica a entrada?",
  "Posso pagar por pix?",
  "Esqueci o horário da minha consulta.",
  "O médico atende criança?",
  "Preciso de uma segunda via do recibo.",
  "Como faço para chegar de ônibus?",
  "Vocês fecham para o almoço?",
  "Posso chegar um pouco atrasado?",
  "Tem retorno sem custo?",
  "Qual é o telefone do laboratório?",
  "Quero falar com um atendente.",
  "A consulta é presencial?",
  "Vocês mandam lembrete por mensagem?",
  "Posso marcar para a minha mãe?",
  "Obrigado, era só isso.",
];

export interface MedidaDoCerebro {
  /** Time from `chat` to the first nonempty `text`. Null if no text arrived. */
  primeiroTextoMs: number | null;
  usage: Usage | null;
  estimado: boolean;
  erro?: string;
}

export interface ResumoDoCerebro {
  pedidos: number;
  comTexto: number;
  primeiroTextoP50Ms: number | null;
  primeiroTextoP95Ms: number | null;
  tokensDeEntrada: number;
  tokensDeSaida: number;
  /**
   * Count estimated usage records because a canceled request never receives provider-reported
   * usage.
   */
  consumosEstimados: number;
  erros: string[];
}

export function resumir(medidas: readonly MedidaDoCerebro[]): ResumoDoCerebro {
  const tempos = medidas.map((m) => m.primeiroTextoMs).filter((v): v is number => v !== null);
  const soma = (campo: (u: Usage) => number | undefined): number => medidas.reduce((total, m) => total + (m.usage ? (campo(m.usage) ?? 0) : 0), 0);
  return {
    pedidos: medidas.length,
    comTexto: tempos.length,
    primeiroTextoP50Ms: percentil(tempos, 50),
    primeiroTextoP95Ms: percentil(tempos, 95),
    tokensDeEntrada: soma((u) => (u.inputTokens ?? 0) + (u.cachedInputTokens ?? 0)),
    tokensDeSaida: soma((u) => u.outputTokens),
    consumosEstimados: medidas.filter((m) => m.usage !== null && m.estimado).length,
    erros: medidas.flatMap((m) => (m.erro ? [m.erro] : [])),
  };
}

export interface Relogio {
  agora(): number;
}
const RELOGIO_REAL: Relogio = { agora: () => performance.now() };

/** The per-request deadline is 15 s for the first text. */
export const PRAZO_MS = 15_000;

/** For each request, measure time to first text, cancel, and wait for usage or failure. */
export function medirUm(brain: Brain, apiKey: string, modelo: string, fala: string, opcoes: { relogio?: Relogio; fetch?: typeof fetch } = {}): Promise<MedidaDoCerebro> {
  const relogio = opcoes.relogio ?? RELOGIO_REAL;
  const pedido: BrainChatRequest = {
    model: modelo,
    messages: [
      { role: "system", content: INSTRUCAO },
      { role: "user", content: fala },
    ],
    tools: [],
    timeoutMs: PRAZO_MS,
    // Use the pipeline engine’s output cap so the benchmark sends the same request as a call.
    maxTokens: PIPELINE_BRAIN_MAX_TOKENS,
  };
  return new Promise((resolve) => {
    if (!brain.chat) {
      resolve({ primeiroTextoMs: null, usage: null, estimado: false, erro: `${brain.id}: sem chat` });
      return;
    }
    const inicio = relogio.agora();
    const chat = brain.chat(apiKey, pedido, { fetch: opcoes.fetch });
    const medida: MedidaDoCerebro = { primeiroTextoMs: null, usage: null, estimado: false };
    chat.on("text", (pedaco) => {
      if (medida.primeiroTextoMs !== null || pedaco === "") return;
      medida.primeiroTextoMs = relogio.agora() - inicio;
      chat.cancel();
    });
    chat.on("usage", (usage, estimado) => {
      medida.usage = usage;
      medida.estimado = estimado;
      // Usage is the last event after canceling.
      if (medida.primeiroTextoMs !== null) resolve(medida);
    });
    chat.on("done", () => resolve(medida));
    chat.on("error", (falha, status) => resolve({ ...medida, erro: `${falha} (${status ?? "no status"})` }));
  });
}

/** Run the benchmark and return the report. With no keys, report that it was not measured. */
export async function rodar(
  env: Record<string, string | undefined>,
  opcoes: { modelos?: Record<string, string>; limite?: number; relogio?: Relogio; fetch?: typeof fetch; escrever?: (linha: string) => void } = {},
): Promise<string> {
  const linhas: string[] = [];
  const escrever = opcoes.escrever ?? (() => undefined);
  const segredos: string[] = [];
  for (const { brain, variavel, modelo: padrao } of CEREBROS) {
    const apiKey = env[variavel];
    const modelo = opcoes.modelos?.[brain.id] ?? padrao;
    if (!apiKey) {
      linhas.push(`- ${brain.id} (${modelo}): not measured (API key missing: ${variavel})`);
      continue;
    }
    segredos.push(apiKey);
    const medidas: MedidaDoCerebro[] = [];
    for (const fala of PEDIDOS.slice(0, opcoes.limite ?? PEDIDOS.length)) {
      medidas.push(await medirUm(brain, apiKey, modelo, fala, opcoes));
      escrever(`${brain.id}: ${medidas.length}`);
    }
    const r = resumir(medidas);
    const ms = (v: number | null): string => (v === null ? "no text" : `${Math.round(v)} ms`);
    linhas.push(
      `- ${brain.id} (${modelo}): request to first text p50 ${ms(r.primeiroTextoP50Ms)}, p95 ${ms(r.primeiroTextoP95Ms)} ` +
        `(${r.comTexto}/${r.pedidos} with text. ${r.tokensDeEntrada} input tokens and ${r.tokensDeSaida} output tokens, ${r.consumosEstimados} usage estimates)` +
        (r.erros.length > 0 ? `. Errors: ${r.erros.join(", ")}` : ""),
    );
  }
  let texto = `Request to first text from the brain (R5, slices 2, 2b and 2c)\n${linhas.join("\n")}\n`;
  // Redact the key from every output line, including error messages.
  for (const segredo of segredos) texto = texto.split(segredo).join("***");
  return texto;
}

async function principal(): Promise<void> {
  const { values } = parseArgs({ options: { modelo: { type: "string", multiple: true }, limite: { type: "string" } } });
  const modelos: Record<string, string> = {};
  for (const par of values.modelo ?? []) {
    const [id, modelo] = par.split("=");
    if (!id || !modelo) throw new Error(`--modelo ${par}: use brain=model, for example openai=gpt-4.1-mini`);
    modelos[id] = modelo;
  }
  const limite = values.limite === undefined ? undefined : Number(values.limite);
  if (limite !== undefined && (!Number.isInteger(limite) || limite < 1)) throw new Error("--limite must be a positive integer");
  process.stdout.write(await rodar(process.env, { modelos, limite, escrever: (linha) => process.stderr.write(`${linha}\n`) }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  principal().catch((erro: unknown) => {
    process.stderr.write(`${erro instanceof Error ? erro.message : String(erro)}\n`);
    process.exitCode = 1;
  });
}
