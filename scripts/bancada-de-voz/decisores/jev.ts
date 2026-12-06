/**
 * Benchmark Jev (TypeSafe AI) against the shared filter dataset (`filtro.ts`) to measure accuracy and
 * latency for three questions: the intended term in a misheard transcript, background speech, and
 * end of thought. Use the same requests as Laya. Send each item with all three questions together
 * and with its question alone. Test 1 and 3 concurrent calls. Exclude the first three warmups.
 *
 * Jev is a closed API in the US. Send only synthetic benchmark text, never live call text, and count
 * those requests toward the run’s `--teto-usd` cap.
 *
 * Sources checked November 15, 2026:
 * - docs.typesafe.ai/api: `POST https://api.typesafe.ai/v1/systemone`, `Authorization: Bearer`, and
 *   body `{ model, state, questions }`. The response has `{ model, answers, usage }`. Each answer’s
 *   `type` is `noul` (score 0 to 1) or `choice` (with `choice`, `confidence`, and `probabilities`).
 *   `usage` contains `input_tokens` and `output_tokens`. Errors 400 and 422 include `detail`.
 * - docs.typesafe.ai/models: `jev-latest` pointed to `jev-1.14.0`. The listed cost was US$ 0.042 per
 *   million input tokens with no output charge. Supported languages were not listed.
 *
 * Before each request, reserve one token per byte plus a fixed margin. If actual cost exceeds the
 * reservation, stop taking new reservations and report the overage (`Orcamento.excesso`).
 *
 * Use `JEV_API_KEY` from the Paperclip vault (`jev_api_key`). Redact its value in errors and reports.
 */
import { z } from "../dependencias";
import { RespostaDaPergunta, pedidosDoFiltro, tabelaDoFiltro, type ItemDoFiltro, type PedidoDoFiltro, type Registro } from "../filtro";
import { camposComProblema } from "../servicos/_externo";
import type { Orcamento } from "../orcamento";
import { relogioDoSistema, type Relogio } from "../tempo-real";

export const VARIAVEL_DA_CHAVE = "JEV_API_KEY";
export const URL_DO_JEV = "https://api.typesafe.ai/v1/systemone";
export const MODELO_PEDIDO = "jev-latest";
export const USD_POR_MILHAO_DE_ENTRADA = 0.042;
export const FONTE_DO_PRECO = "docs.typesafe.ai/models (US$ 0.042 per million input tokens, free output), checked on 2026-11-15";
const PRAZO_MS = 15_000;
/**
 * Fixed token margin for the worst-case estimate. On November 15, 2026 (jev-1.14.0), Jev charged
 * about 250 to 300 tokens beyond the request body. A 221-byte body used 304 tokens and 820 bytes
 * used 498. The short request exceeded the reservation at one token per byte, so the overage
 * stopped the run.
 */
export const SOBRA_DE_TOKENS = 1000;
const AQUECIMENTO = 3;
const CONCORRENCIAS = [1, 3] as const;

const Resposta = z.object({
  model: z.string(),
  answers: z.record(z.string(), RespostaDaPergunta),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
});
export type RespostaDoJev = z.infer<typeof Resposta>;

/** The Jev request body used to estimate worst-case spend. */
export function corpoDoPedido(pedido: Pick<PedidoDoFiltro, "estado" | "perguntas">): string {
  return JSON.stringify({ model: MODELO_PEDIDO, state: pedido.estado, questions: pedido.perguntas });
}

export interface OpcoesDoJev {
  url?: string;
  chave?: string;
  relogio?: Relogio;
  /** Concurrent call counts to measure. Defaults to 1 and 3, matching Laya. */
  concorrencias?: readonly number[];
}

/** Worst-case request cost in US dollars. Budget one token per body byte plus `SOBRA_DE_TOKENS`. */
export function estimativaDoPedido(corpo: string): number {
  return ((Buffer.byteLength(corpo) + SOBRA_DE_TOKENS) / 1e6) * USD_POR_MILHAO_DE_ENTRADA;
}

class Teto extends Error {}

/**
 * Send one request to Jev. Only `Teto` can throw, before any spend. Reserve the estimate before
 * sending, then replace it with actual cost after the response. Outstanding requests count toward
 * the cap.
 */
async function pedir(url: string, chave: string, pedido: PedidoDoFiltro, orcamento: Orcamento, relogio: Relogio, modelos: Set<string>): Promise<Registro> {
  const corpo = corpoDoPedido(pedido);
  // Reserve one token per body byte plus the fixed margin. Stop if the remaining budget cannot
  // cover it.
  const estimativa = estimativaDoPedido(corpo);
  const reserva = orcamento.reservar(estimativa, "jev");
  if (!reserva) throw new Teto();
  const inicio = relogio.agora();
  const falha = (motivo: string, ms = relogio.agora() - inicio): Registro => {
    // If there is no readable response, count the full estimate as spent.
    reserva.fechar(estimativa);
    return { pedido, ms, ok: false, motivo };
  };
  let resposta: Response;
  try {
    resposta = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${chave}`, "content-type": "application/json" },
      body: corpo,
      signal: AbortSignal.timeout(PRAZO_MS),
    });
  } catch (erro) {
    return falha((erro as Error).name === "TimeoutError" ? `no response within ${PRAZO_MS} ms` : "network error");
  }
  let texto: string;
  try {
    texto = await resposta.text();
  } catch {
    return falha("network error");
  }
  const ms = relogio.agora() - inicio;
  if (!resposta.ok) return falha(`HTTP ${resposta.status}`, ms);
  let json: unknown;
  try {
    json = JSON.parse(texto);
  } catch {
    return falha("response is not JSON", ms);
  }
  const lido = Resposta.safeParse(json);
  if (!lido.success) return falha(`response does not match the schema (${camposComProblema(lido.error.issues)})`, ms);
  reserva.fechar((lido.data.usage.input_tokens / 1e6) * USD_POR_MILHAO_DE_ENTRADA);
  modelos.add(lido.data.model);
  const faltando = Object.entries(pedido.perguntas).filter(([nome, q]) => lido.data.answers[nome]?.type !== q?.type).map(([nome]) => nome);
  if (faltando.length > 0) return { pedido, ms, ok: false, motivo: `missing answer of the requested type for ${faltando.join(", ")}` };
  return { pedido, ms, ok: true, respostas: lido.data.answers };
}

/**
 * Run the measurement and return a Markdown table. If the key is absent, report that it was not
 * measured. Stop before exceeding the cap, or if a request exceeds its reservation, and report
 * where it stopped.
 */
export async function medirJev(itens: readonly ItemDoFiltro[], vocabulario: readonly string[], orcamento: Orcamento, opcoes: OpcoesDoJev = {}): Promise<string> {
  const chave = opcoes.chave ?? process.env[VARIAVEL_DA_CHAVE];
  if (!chave) return `Jev: not measured (${VARIAVEL_DA_CHAVE} is unset).`;
  const url = opcoes.url ?? URL_DO_JEV;
  const relogio = opcoes.relogio ?? relogioDoSistema;
  const semChave = (texto: string): string => texto.split(chave).join("***");
  const pedidos = pedidosDoFiltro(itens, vocabulario);
  const modelos = new Set<string>();
  const teto = { bateu: false };
  const resultado = new Map<number, Registro[]>();

  // When a request hits the cap, stop starting new ones. Print the table after outstanding requests
  // settle so it shows final spend.
  const ateOTeto = async (trabalho: () => Promise<void>): Promise<void> => {
    try {
      await trabalho();
    } catch (erro) {
      if (!(erro instanceof Teto)) throw new Error(semChave(String(erro)));
      teto.bateu = true;
    }
  };
  await ateOTeto(async () => {
    for (const pedido of pedidos.slice(0, AQUECIMENTO)) await pedir(url, chave, pedido, orcamento, relogio, modelos);
  });
  for (const concorrencia of opcoes.concorrencias ?? CONCORRENCIAS) {
    if (teto.bateu) break;
    const registros: Registro[] = [];
    resultado.set(concorrencia, registros);
    const trabalhar = async (): Promise<void> => {
      for (const pedido of pedidos) {
        if (teto.bateu) return;
        registros.push(await pedir(url, chave, pedido, orcamento, relogio, modelos));
      }
    };
    // Wait for all workers even if one reaches the spending cap or fails.
    const fim = await Promise.allSettled(Array.from({ length: concorrencia }, () => ateOTeto(trabalhar)));
    const falha = fim.find((f) => f.status === "rejected");
    if (falha) throw falha.reason;
  }

  const linhas = [
    `Requested model: ${MODELO_PEDIDO}; responding model: ${[...modelos].join(", ") || "—"}. Pricing: ${FONTE_DO_PRECO}.`,
    `Jev spend: US$ ${(orcamento.porServico().find(([s]) => s === "jev")?.[1] ?? 0).toFixed(6)}. ${AQUECIMENTO} warm-up requests excluded from the table.`,
    "",
    tabelaDoFiltro(resultado, semChave),
  ];
  if (teto.bateu) linhas.push("", `Jev: ${orcamento.motivoDaParada()} before completion.`);
  return linhas.join("\n");
}
