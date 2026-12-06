/**
 * Benchmark Laya on accuracy and latency for the three filter questions on a VPS CPU. Use the
 * filter dataset (`filtro.ts`) and the same requests as Jev. There is no per-request charge. The
 * results report how many CPU cores the run used.
 *
 * By default, run Python and PyTorch through `laya_local.py` in a separate virtual environment outside
 * the product and repository. DESA-25 decision 3 covers product integration. The worker executes the
 * questions as supplied and uses the same scoring table as Jev (`tabelaDoFiltro`).
 *
 * Sources checked November 14, 2026: the Apache 2.0 model card at
 * huggingface.co/convaiinnovations/laya and the Apache 2.0 `laya` package on PyPI. Set BANCADA_PYTHON
 * to the Python executable for the environment containing `laya` and CPU `torch`. The model loads
 * weights on first use, downloading them when needed.
 *
 * To measure the service (R12, slice 8a), set `BANCADA_LAYA_URL`, for example `http://127.0.0.1:8000`
 * for the container in `deploy/laya/`. Send the same requests to `/v1/decide` and read CPU time and
 * peak memory from `/health`. The URL takes precedence over Python. Compare the same report tables
 * to check whether the service matches the local benchmark.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "../dependencias";
import { RespostaDaPergunta, pedidosDoFiltro, tabelaDoFiltro, type ItemDoFiltro, type PedidoDoFiltro, type Registro } from "../filtro";

const AJUDANTE = fileURLToPath(new URL("./laya_local.py", import.meta.url));
const AQUECIMENTO = 3;
const CONCORRENCIAS = [1, 3] as const;

const SaidaDoLaya = z.object({
  versao: z.string(),
  modelo: z.string(),
  /** Use `null` for the HTTP service because it loaded the model when the container started. */
  carregamento_s: z.number().nullable(),
  memoria_mb: z.number(),
  por_concorrencia: z.record(
    z.string(),
    z.object({
      nucleos_ocupados: z.number(),
      resultados: z.array(z.object({ i: z.number().int().nonnegative(), ms: z.number(), respostas: z.record(z.string(), z.unknown()).optional(), erro: z.string().optional() })),
    }),
  ),
});
export type SaidaDoLaya = z.infer<typeof SaidaDoLaya>;

/** Run the worker with the given input and return its text output. */
export type Executar = (entrada: string) => Promise<string>;

function executarNoPython(python: string): Executar {
  return (entrada) =>
    new Promise<string>((resolve, reject) => {
      const filho = spawn(python, [AJUDANTE], { stdio: ["pipe", "pipe", "pipe"] });
      let texto = "";
      let erro = "";
      filho.stdout.on("data", (d: Buffer) => (texto += d.toString()));
      filho.stderr.on("data", (d: Buffer) => (erro += d.toString()));
      filho.on("exit", (codigo) => (codigo === 0 ? resolve(texto) : reject(new Error(`laya_local.py exited with code ${codigo}: ${erro.slice(-500)}`))));
      filho.stdin.end(entrada);
    });
}

const EntradaDoAjudante = z.object({
  pedidos: z.array(z.object({ estado: z.string(), perguntas: z.record(z.string(), z.unknown()) })),
  aquecimento: z.number().int().nonnegative(),
  concorrencias: z.array(z.number().int().positive()),
});
const SaudeDoServico = z.object({ ok: z.literal(true), model: z.string(), revision: z.string(), package: z.string(), cpu_s: z.number(), max_rss_mb: z.number() });

/**
 * Match `laya_local.py` over HTTP. Warm up first, then let each of N concurrent workers issue every
 * request. Divide the service’s process CPU time from `/health` by the wall time for that
 * concurrency level to report core usage.
 */
export function executarPorHttp(url: string, buscar: typeof fetch = fetch): Executar {
  const base = url.replace(/\/+$/, "");
  const saude = async () => SaudeDoServico.parse(await (await buscar(`${base}/health`)).json());
  const pedir = async (i: number, pedido: z.infer<typeof EntradaDoAjudante>["pedidos"][number]) => {
    const inicio = performance.now();
    try {
      const resposta = await buscar(`${base}/v1/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ state: pedido.estado, questions: pedido.perguntas }) });
      const corpo = (await resposta.json()) as { answers?: Record<string, unknown>; error?: string };
      const ms = performance.now() - inicio;
      if (!resposta.ok || corpo.answers === undefined) return { i, ms, erro: `HTTP ${resposta.status}${corpo.error ? ` ${corpo.error}` : ""}` };
      return { i, ms, respostas: corpo.answers };
    } catch (erro) {
      return { i, ms: performance.now() - inicio, erro: erro instanceof Error ? erro.name : "unknown error" };
    }
  };
  return async (texto) => {
    const entrada = EntradaDoAjudante.parse(JSON.parse(texto));
    await saude();
    for (const [i, pedido] of entrada.pedidos.slice(0, entrada.aquecimento).entries()) await pedir(i, pedido);
    const porConcorrencia: SaidaDoLaya["por_concorrencia"] = {};
    for (const n of entrada.concorrencias) {
      const resultados: SaidaDoLaya["por_concorrencia"][string]["resultados"] = [];
      const cpu0 = (await saude()).cpu_s;
      const parede0 = performance.now();
      await Promise.all(
        Array.from({ length: n }, async () => {
          for (const [i, pedido] of entrada.pedidos.entries()) resultados.push(await pedir(i, pedido));
        }),
      );
      const parede = (performance.now() - parede0) / 1000;
      porConcorrencia[String(n)] = { nucleos_ocupados: ((await saude()).cpu_s - cpu0) / parede, resultados };
    }
    const fim = await saude();
    const saida: SaidaDoLaya = { versao: fim.package, modelo: `${fim.model}@${fim.revision} (service at ${base})`, carregamento_s: null, memoria_mb: fim.max_rss_mb, por_concorrencia: porConcorrencia };
    return JSON.stringify(saida);
  };
}

/**
 * Read a request result. If it does not match the schema, report failure and include the question.
 */
function registro(pedido: PedidoDoFiltro, r: SaidaDoLaya["por_concorrencia"][string]["resultados"][number]): Registro {
  if (r.erro !== undefined || r.respostas === undefined) return { pedido, ms: r.ms, ok: false, motivo: `Laya error (${r.erro ?? "no answers"})` };
  const respostas: Record<string, RespostaDaPergunta> = {};
  for (const [nome, q] of Object.entries(pedido.perguntas)) {
    const lida = RespostaDaPergunta.safeParse(r.respostas[nome]);
    if (!lida.success || lida.data.type !== q?.type) return { pedido, ms: r.ms, ok: false, motivo: `missing answer of the requested type for ${nome}` };
    respostas[nome] = lida.data;
  }
  return { pedido, ms: r.ms, ok: true, respostas };
}

/**
 * Run the measurement and return its Markdown table. Without `executar`, prefer the HTTP service
 * (`BANCADA_LAYA_URL`) over Python (`BANCADA_PYTHON`). If neither is available, report that it was
 * not measured.
 */
export async function medirLaya(itens: readonly ItemDoFiltro[], vocabulario: readonly string[], executar?: Executar): Promise<string> {
  const url = process.env.BANCADA_LAYA_URL;
  const python = process.env.BANCADA_PYTHON;
  const escolhido = executar ?? (url ? executarPorHttp(url) : python ? executarNoPython(python) : undefined);
  if (!escolhido) return "Laya: not measured (set BANCADA_LAYA_URL or BANCADA_PYTHON).";
  const pedidos = pedidosDoFiltro(itens, vocabulario);
  const entrada = JSON.stringify({ pedidos: pedidos.map((p) => ({ estado: p.estado, perguntas: p.perguntas })), aquecimento: AQUECIMENTO, concorrencias: CONCORRENCIAS });
  const r = SaidaDoLaya.parse(JSON.parse(await escolhido(entrada)));
  const porConcorrencia = new Map<number, Registro[]>();
  const nucleos: string[] = [];
  for (const [n, c] of Object.entries(r.por_concorrencia)) {
    porConcorrencia.set(
      Number(n),
      c.resultados.map((x) => {
        const pedido = pedidos[x.i];
        if (!pedido) throw new Error(`laya_local.py returned an unknown request ID: ${x.i}`);
        return registro(pedido, x);
      }),
    );
    nucleos.push(`${n} concurrent call(s): ${c.nucleos_ocupados.toFixed(2)}`);
  }
  return [
    `Model: ${r.modelo}, laya package ${r.versao}, CPU. Model load: ${r.carregamento_s === null ? "before measurement, at service startup" : `${r.carregamento_s.toFixed(1)} s`}. Peak process memory: ${Math.round(r.memoria_mb)} MB. CPU cores used: ${nucleos.join("; ")}. ${AQUECIMENTO} warm-up requests excluded from the table.`,
    "",
    tabelaDoFiltro(porConcorrencia),
  ].join("\n");
}
