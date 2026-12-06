/**
 * Read input, measure services with credentials, enforce the spend cap, and print results, costs,
 * and skipped services. `medir.ts` wires in actual service discovery, synthetic audio, and realtime
 * delivery. Tests in `rodada.test.ts` use stubs and need no keys, audio, or network. Pass each
 * output line through `semAsChaves`, which replaces values from `*_API_KEY` environment variables
 * with `***` regardless of where they appeared.
 */
import { cpus } from "node:os";
import { join } from "node:path";
import { carregarConjunto, vocabularioDoConjunto, type Frase } from "./conjunto";
import { CORTE, carregarFiltro, coberturaDasOpcoes, type ItemDoFiltro } from "./filtro";
import { LINHAS, type Linha } from "./linhas";
import { tabelaEmMarkdown, tabelar, type ResultadoBruto } from "./metricas";
import { REGRA_DE_NORMALIZACAO } from "./normalizacao";
import { Orcamento } from "./orcamento";
import type { TipoDeRuido } from "./ruido";
import type { ServicoMedido } from "./servicos/tipos";
import { LIMITE_FORA_DO_RITMO_MS } from "./tempo-real";

/** A measured case: a spoken phrase with silence or noise before and after, in 16 kHz PCM16. */
export interface Item {
  frase: Frase;
  voz: string;
  ruido: { tipo: TipoDeRuido; snrDb: number; snrMedidoDb: number } | null;
  pcm16k: Buffer;
  falaInicioMs: number;
  falaFimMs: number;
  duracaoS: number;
}

export interface PecasDaRodada {
  descobrirServicos(): Promise<ServicoMedido[]>;
  montarItens(frases: readonly Frase[], pasta: string): Promise<Item[]>;
  medirItem(servico: ServicoMedido, linha: Linha, comVocabulario: boolean, vocabulario: readonly string[], item: Item): Promise<ResultadoBruto>;
  pastaTemporaria(): Promise<string>;
  escrever(caminho: string, conteudo: string): Promise<void>;
  medirLaya(itens: readonly ItemDoFiltro[], vocabulario: readonly string[]): Promise<string>;
  medirJev(itens: readonly ItemDoFiltro[], vocabulario: readonly string[], orcamento: Orcamento): Promise<string>;
  /** The run output displayed in the terminal. Each line is already redacted. */
  saida(linha: string): void;
  /** Progress output on stderr, already redacted. */
  progresso(texto: string): void;
  /** Source of key values to redact. Defaults to `process.env`. */
  ambiente?: NodeJS.ProcessEnv;
}

/**
 * Leave values shorter than this alone. Replacing them could corrupt the output without hiding any
 * keys.
 */
const MENOR_CHAVE = 8;

/** Replace occurrences of any `*_API_KEY` environment variable value in the text with `***`. */
export function semAsChaves(texto: string, ambiente: NodeJS.ProcessEnv = process.env): string {
  let limpo = texto;
  for (const [nome, valor] of Object.entries(ambiente)) {
    if (!nome.endsWith("_API_KEY") || !valor || valor.length < MENOR_CHAVE) continue;
    limpo = limpo.split(valor).join("***");
  }
  return limpo;
}

function argumento(argv: readonly string[], nome: string): string | undefined {
  const i = argv.indexOf(`--${nome}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

function lista(argv: readonly string[], nome: string, padrao: readonly string[]): string[] {
  const valor = argumento(argv, nome);
  return valor ? valor.split(",").map((s) => s.trim()).filter(Boolean) : [...padrao];
}

/**
 * Reserve `tetoUsdPorMinuto` for a service that can charge for more than just the delivered audio.
 */
export function estimativaDoItem(servico: ServicoMedido, item: Pick<Item, "duracaoS">): number {
  return (item.duracaoS / 60) * (servico.preco.tetoUsdPorMinuto ?? servico.preco.usdPorMinuto);
}

/** Run the benchmark and return the budget so the caller can inspect actual spend. */
export async function rodada(argv: readonly string[], pecas: PecasDaRodada): Promise<Orcamento> {
  const ambiente = pecas.ambiente ?? process.env;
  const print = (linha = ""): void => pecas.saida(semAsChaves(linha, ambiente));
  const progresso = (texto: string): void => pecas.progresso(semAsChaves(texto, ambiente));

  const tetoTexto = argumento(argv, "teto-usd");
  if (tetoTexto === undefined) throw new Error("--teto-usd is required. Set it to 0 to measure only free services.");
  const orcamento = new Orcamento(Number(tetoTexto));
  const conjunto = carregarConjunto();
  const limite = Number(argumento(argv, "limite") ?? Infinity);
  const casos = argumento(argv, "casos")?.split(",");
  const frases = conjunto.frases.filter((f) => !casos || f.casos.some((c) => casos.includes(c))).slice(0, limite);
  const vocabulario = vocabularioDoConjunto(conjunto);
  const linhas = lista(argv, "linhas", LINHAS) as Linha[];
  const modos = lista(argv, "vocabulario", ["com", "sem"]).map((m) => m === "com");
  const pasta = await pecas.pastaTemporaria();
  const naoMedido: string[] = [];

  print(`# Voice benchmark, ${new Date().toISOString()}`);
  print(`Machine: ${cpus().length} vCPU (${cpus()[0]?.model ?? "?"}). Normalization rule: ${REGRA_DE_NORMALIZACAO}. Budget cap: US$ ${orcamento.tetoUsd}.`);
  print(`Temporary directory (audio and raw results, outside the repository): ${pasta}`);

  const resultados: ResultadoBruto[] = [];
  const pedidos = lista(argv, "servicos", []);
  const pedidosOuTodos = (await pecas.descobrirServicos()).filter((s) => pedidos.length === 0 || pedidos.includes(s.id));
  // If a service has no key or executable, skip it and report why. Generate no audio if all
  // services are unavailable.
  const servicos = pedidosOuTodos.filter((s) => {
    const motivo = s.indisponivel();
    if (motivo) naoMedido.push(`${s.id}: ${motivo}`);
    return !motivo;
  });
  if (servicos.length > 0) {
    const itens = await pecas.montarItens(frases, pasta);
    print(`Utterances: ${frases.length}. Generated cases (utterance × voice × noise): ${itens.length}. Vocabulary: ${vocabulario.length} terms.`);
    let parou = false;
    for (const servico of servicos) {
      await servico.preparar?.();
      print(`\n${servico.rotulo} (${servico.modelo})`);
      for (const linha of linhas) {
        if (!servico.entrega(linha)) {
          naoMedido.push(`${servico.id}, line ${linha}: service does not support this line type`);
          continue;
        }
        for (const comVocabulario of modos) {
          for (const [n, item] of itens.entries()) {
            // Reserve the worst-case estimate before opening a session. Replace it with actual cost
            // at the end.
            const reserva = orcamento.reservar(estimativaDoItem(servico, item), servico.id);
            if (!reserva) {
              naoMedido.push(`${servico.id}, line ${linha}, ${comVocabulario ? "with" : "without"} vocabulary: ${orcamento.motivoDaParada()} before case ${n + 1} of ${itens.length}`);
              parou = true;
              break;
            }
            let resultado: ResultadoBruto;
            try {
              resultado = await pecas.medirItem(servico, linha, comVocabulario, vocabulario, item);
            } catch (erro) {
              // Without a result, account for the full worst-case reservation.
              reserva.fechar(estimativaDoItem(servico, item));
              throw erro;
            }
            reserva.fechar(resultado.custoUsd);
            resultados.push(resultado);
            progresso(`\r  ${servico.id} ${linha} ${comVocabulario ? "with" : "without"} vocabulary: ${n + 1}/${itens.length}   `);
          }
          progresso("\n");
          if (parou) break;
        }
        if (parou) break;
      }
      await servico.encerrar?.();
      if (parou) break;
    }
    await pecas.escrever(join(pasta, "resultados.json"), JSON.stringify(resultados, null, 2));
    print("\n## Transcription\n");
    print(tabelaEmMarkdown(tabelar(resultados)));
    const fora = resultados.filter((r) => r.foraDoRitmo);
    const pior = (f: (r: ResultadoBruto) => number): number => Math.round(Math.max(0, ...resultados.map(f)));
    print(
      `\nDelivery pacing (limit ${LIMITE_FORA_DO_RITMO_MS} ms): ${fora.length} of ${resultados.length} items fell behind schedule and were excluded from latency measurements. ` +
        `Worst delay: full delivery ${pior((r) => r.envio.atrasoMs)} ms, single chunk ${pior((r) => r.envio.atrasoMaxPedacoMs)} ms, wait for final result ${pior((r) => r.envio.atrasoMaxEsperaMs)} ms.`,
    );
    for (const r of fora) print(`- ${r.servico} ${r.linha} ${r.vocabulario ? "with" : "without"} vocabulary, ${r.fraseId}, voice ${r.voz}${r.ruido ? `, ${r.ruido.tipo} ${r.ruido.snrDb} dB` : ""}: delivery ${Math.round(r.envio.atrasoMs)} ms, chunk ${Math.round(r.envio.atrasoMaxPedacoMs)} ms, wait ${Math.round(r.envio.atrasoMaxEsperaMs)} ms (delivered audio ${Math.round(r.envio.duracaoMs)} ms).`);
    const snr = new Map<string, number[]>();
    for (const i of itens) if (i.ruido) snr.set(`${i.ruido.tipo} ${i.ruido.snrDb} dB`, [...(snr.get(`${i.ruido.tipo} ${i.ruido.snrDb} dB`) ?? []), i.ruido.snrMedidoDb]);
    if (snr.size > 0) {
      print("\nSignal-to-noise ratio using speech segment RMS (target: observed range):");
      const dB = (x: number): string => (Math.abs(x) < 0.005 ? 0 : x).toFixed(2);
      for (const [k, v] of snr) print(`- ${k}: ${dB(Math.min(...v))} to ${dB(Math.max(...v))} dB`);
    }
  }

  const decisores = lista(argv, "decisor", []);
  if (decisores.length > 0) {
    // Jev and Laya receive the same requests from the same dataset (`filtro.ts`).
    const filtro = carregarFiltro(vocabulario).itens;
    const cobertura = coberturaDasOpcoes(filtro, vocabulario);
    const conta = (tipo: ItemDoFiltro["tipo"]): number => filtro.filter((i) => i.tipo === tipo).length;
    print(`\n## Speech filter (R12, slice 1c)\n`);
    print(
      `Filter dataset: ${filtro.length} items (reading ${conta("leitura")}, including ${filtro.filter((i) => i.tipo === "leitura" && i.esperado === "nenhum").length} "nenhum". Background ${conta("fundo")}. End of turn ${conta("terminou")}). ` +
        `Expected term among reading choices: ${cobertura.cobertos} of ${cobertura.total}${cobertura.fora.length > 0 ? ` (missing: ${cobertura.fora.join(", ")})` : ""}. Confidence threshold: ${CORTE}. Accuracy uses 0.5 as the threshold for "yes".`,
    );
    if (decisores.includes("laya")) {
      print("\n### Laya (CPU on VPS)\n");
      print(await pecas.medirLaya(filtro, vocabulario));
    }
    if (decisores.includes("jev")) {
      print("\n### Jev (US API)\n");
      print(await pecas.medirJev(filtro, vocabulario, orcamento));
    }
  }

  print(`\nSpend: US$ ${orcamento.gasto.toFixed(4)} of US$ ${orcamento.tetoUsd}.`);
  for (const [servico, gasto] of orcamento.porServico()) print(`- ${servico}: US$ ${gasto.toFixed(4)}`);
  if (naoMedido.length > 0) {
    print("\n## Not measured\n");
    for (const linha of naoMedido) print(`- ${linha}`);
  }
  return orcamento;
}
