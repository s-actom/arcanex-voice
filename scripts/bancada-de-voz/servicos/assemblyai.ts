/**
 * AssemblyAI Universal-Streaming multilingual model, using the service directly without an SDK.
 *
 * Sources checked November 15, 2026:
 * - assemblyai.com/docs/streaming/universal-streaming/multilingual-transcription: the
 *   `universal-streaming-multilingual` model supports English, Spanish, French, German, Italian,
 *   and Portuguese in streaming.
 * - assemblyai.com/docs/streaming/api-spec/streaming-websocket: use
 *   `wss://streaming.assemblyai.com/v3/ws` with `speech_model`, `sample_rate`, `encoding`,
 *   `format_turns`, and `keyterms_prompt`. The service sends `Begin`, `Turn`, and `Termination`.
 *   Send `Terminate` to close. `Begin` echoes the applied configuration. Validate the returned
 *   model because the service ignores unknown parameters.
 * - `keyterms_prompt` accepts up to 100 terms. The documentation shows a JSON list, which the
 *   benchmark sends as JSON in the URL.
 * - assemblyai.com/pricing: the multilingual model with keyterms was US$ 0.15 per hour. Billing
 *   uses session duration. Report `session_duration_seconds` from `Termination`. Reserve triple
 *   the rate per audio minute to cover the wait for final transcription and session close.
 *
 * Pass `BANCADA_ASSEMBLYAI_API_KEY` in `Authorization` without a Bearer prefix.
 *
 * Use the first `Turn` with text as the partial and the formatted end-of-turn `Turn` as the final
 * (`format_turns`). Exact-name checks need case and accents. Final latency includes formatting.
 */
import { z } from "../dependencias";
import type { Linha } from "../linhas";
import { abrirSocket, aberto, erroDoServico, esperarFechamento, leitorDaChave, lerMensagem, motivoSemChave, type OpcoesDoExterno } from "./_externo";
import type { ServicoMedido } from "./tipos";

export const VARIAVEL_DA_CHAVE = "BANCADA_ASSEMBLYAI_API_KEY";
const URL_PADRAO = "wss://streaming.assemblyai.com/v3/ws";
const MODELO = "universal-streaming-multilingual";
const MAX_TERMOS = 100;
const USD_POR_HORA = 0.15;

const Mensagem = z.union([
  z.object({ type: z.literal("Begin"), id: z.string(), configuration: z.object({ model: z.string().optional() }).optional() }),
  z.object({
    type: z.literal("Turn"),
    transcript: z.string(),
    end_of_turn: z.boolean(),
    turn_is_formatted: z.boolean(),
    words: z.array(z.object({ text: z.string() })).optional(),
  }),
  z.object({ type: z.literal("Termination"), audio_duration_seconds: z.number(), session_duration_seconds: z.number() }),
  z.object({ error: z.string() }),
]);

export function urlDaSessao(base: string, taxaHz: number, vocabulario: readonly string[]): string {
  const url = new URL(base);
  url.searchParams.set("speech_model", MODELO);
  url.searchParams.set("sample_rate", String(taxaHz));
  url.searchParams.set("encoding", "pcm_s16le");
  url.searchParams.set("format_turns", "true");
  if (vocabulario.length > 0) url.searchParams.set("keyterms_prompt", JSON.stringify(vocabulario.slice(0, MAX_TERMOS)));
  return url.toString();
}

export function criarAssemblyAI(opcoes: OpcoesDoExterno = {}): ServicoMedido {
  const lerChave = leitorDaChave(VARIAVEL_DA_CHAVE, opcoes);
  const base = opcoes.url ?? URL_PADRAO;
  const entrega = (linha: Linha) => (linha === "estreita" ? { taxaHz: 8000 as const, mulaw: false } : { taxaHz: 16000 as const, mulaw: false });
  return {
    id: "assemblyai",
    rotulo: "AssemblyAI Universal-Streaming (multilingual)",
    modelo: MODELO,
    preco: {
      usdPorMinuto: USD_POR_HORA / 60,
      tetoUsdPorMinuto: (3 * USD_POR_HORA) / 60,
      fonte: "assemblyai.com/pricing (US$ 0.15 per session hour, keyterms included in the multilingual model)",
      conferidoEm: "2026-11-15",
    },
    entrega,
    indisponivel: () => (lerChave() ? null : motivoSemChave(VARIAVEL_DA_CHAVE)),
    async abrir(config, linha, eventos, relogio) {
      const chave = lerChave();
      const socket = await abrirSocket("assemblyai", urlDaSessao(base, entrega(linha).taxaHz, config.vocabulario), { Authorization: chave ?? "" }, chave);
      let fechando = false;
      let custoUsd: number | null = null;
      socket.on("message", (dado, binario) => {
        let mensagem: z.infer<typeof Mensagem>;
        try {
          mensagem = lerMensagem("assemblyai", Mensagem, dado, binario);
        } catch (erro) {
          eventos.erro(erro as Error);
          return;
        }
        if ("error" in mensagem) {
          eventos.erro(erroDoServico("assemblyai", mensagem.error, chave));
          return;
        }
        if (mensagem.type === "Begin") {
          const modelo = mensagem.configuration?.model;
          if (modelo !== undefined && modelo !== MODELO) eventos.erro(erroDoServico("assemblyai", `the service applied model "${modelo}" instead of "${MODELO}"`, chave));
          return;
        }
        if (mensagem.type === "Termination") {
          custoUsd = (mensagem.session_duration_seconds / 3600) * USD_POR_HORA;
          return;
        }
        if (mensagem.end_of_turn) {
          if (mensagem.turn_is_formatted && mensagem.transcript.trim()) eventos.final(mensagem.transcript.trim(), relogio.agora());
          return;
        }
        const parcial = mensagem.transcript.trim() || (mensagem.words ?? []).map((w) => w.text).join(" ").trim();
        if (parcial) eventos.parcial(parcial, relogio.agora());
      });
      socket.on("close", (codigo) => {
        if (!fechando) eventos.erro(erroDoServico("assemblyai", `closed the connection early (code ${codigo})`, chave));
      });
      return {
        enviar: (pcm16) => {
          if (aberto(socket)) socket.send(pcm16);
        },
        async fechar() {
          fechando = true;
          if (aberto(socket)) socket.send(JSON.stringify({ type: "Terminate" }));
          await esperarFechamento(socket);
          return { custoUsd };
        },
      };
    },
  };
}

export default criarAssemblyAI();
