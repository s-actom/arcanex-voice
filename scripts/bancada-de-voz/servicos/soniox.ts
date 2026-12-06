/**
 * Stream directly to the Soniox service without an SDK.
 *
 * Sources checked November 15, 2026:
 * - docs.soniox.com/stt/concepts/supported-languages: Portuguese (`pt`) is available in realtime.
 * - docs.soniox.com/api-reference/stt/websocket-api: connect to
 *   `wss://stt-rt.soniox.com/transcribe-websocket` and send a configuration text message before
 *   audio. Responses contain `tokens` with `text` and `is_final`. Send an empty text frame to finish
 *   and expect `finished: true`. Use the `Authorization: Bearer` header because the configuration’s
 *   `api_key` field is deprecated.
 * - docs.soniox.com/stt/rt/endpoint-detection: with `enable_endpoint_detection`, a final `<end>` token
 *   closes the segment.
 * - Pass vocabulary in `context.terms` and use the `stt-rt-v6` realtime model.
 * - soniox.com/pricing: realtime was listed at US$ 0.12 per hour. Since the billing unit was unclear
 *   (audio time or session time), reserve twice the rate for each audio minute. The service sends
 *   no session cost, so estimate actual cost from audio duration.
 *
 * Use `BANCADA_SONIOX_API_KEY`.
 *
 * Tokens can contain partial words and their spaces. Emit a complete final segment only at `<end>`
 * or session end so one word cannot span two final events.
 */
import { z } from "../dependencias";
import type { Linha } from "../linhas";
import { abrirSocket, aberto, erroDoServico, esperarFechamento, leitorDaChave, lerMensagem, motivoSemChave, type OpcoesDoExterno } from "./_externo";
import type { ServicoMedido } from "./tipos";

export const VARIAVEL_DA_CHAVE = "BANCADA_SONIOX_API_KEY";
const URL_PADRAO = "wss://stt-rt.soniox.com/transcribe-websocket";
const MODELO = "stt-rt-v6";
const USD_POR_HORA = 0.12;
const FIM_DE_TRECHO = "<end>";

const Mensagem = z.union([
  z.object({
    tokens: z.array(z.object({ text: z.string(), is_final: z.boolean() })),
    finished: z.boolean().optional(),
  }),
  z.object({ error_code: z.number(), error_message: z.string(), error_type: z.string().optional() }),
]);

/** Send session configuration before audio. Pass the key in the connection header. */
export function configuracaoDaSessao(idioma: string, taxaHz: number, vocabulario: readonly string[]): Record<string, unknown> {
  return {
    model: MODELO,
    audio_format: "pcm_s16le",
    sample_rate: taxaHz,
    num_channels: 1,
    language_hints: [idioma.split("-")[0]?.toLowerCase() ?? idioma],
    enable_endpoint_detection: true,
    ...(vocabulario.length > 0 ? { context: { terms: [...vocabulario] } } : {}),
  };
}

export function criarSoniox(opcoes: OpcoesDoExterno = {}): ServicoMedido {
  const lerChave = leitorDaChave(VARIAVEL_DA_CHAVE, opcoes);
  const base = opcoes.url ?? URL_PADRAO;
  const entrega = (linha: Linha) => (linha === "estreita" ? { taxaHz: 8000 as const, mulaw: false } : { taxaHz: 16000 as const, mulaw: false });
  return {
    id: "soniox",
    rotulo: "Soniox (real time)",
    modelo: MODELO,
    preco: {
      usdPorMinuto: USD_POR_HORA / 60,
      tetoUsdPorMinuto: (2 * USD_POR_HORA) / 60,
      fonte: "soniox.com/pricing (US$ 0.12 per hour in real time)",
      conferidoEm: "2026-11-15",
    },
    entrega,
    indisponivel: () => (lerChave() ? null : motivoSemChave(VARIAVEL_DA_CHAVE)),
    async abrir(config, linha, eventos, relogio) {
      const chave = lerChave();
      const socket = await abrirSocket("soniox", base, { Authorization: `Bearer ${chave ?? ""}` }, chave);
      socket.send(JSON.stringify(configuracaoDaSessao(config.idioma, entrega(linha).taxaHz, config.vocabulario)));
      let fechando = false;
      let trecho = "";
      const fecharTrecho = (): void => {
        const texto = trecho.trim();
        trecho = "";
        if (texto) eventos.final(texto, relogio.agora());
      };
      socket.on("message", (dado, binario) => {
        let mensagem: z.infer<typeof Mensagem>;
        try {
          mensagem = lerMensagem("soniox", Mensagem, dado, binario);
        } catch (erro) {
          eventos.erro(erro as Error);
          return;
        }
        if ("error_code" in mensagem) {
          eventos.erro(erroDoServico("soniox", `${mensagem.error_type ?? mensagem.error_code}: ${mensagem.error_message}`, chave));
          return;
        }
        let provisorio = "";
        for (const token of mensagem.tokens) {
          if (token.text === FIM_DE_TRECHO) {
            if (token.is_final) fecharTrecho();
          } else if (token.is_final) trecho += token.text;
          else provisorio += token.text;
        }
        const parcial = `${trecho}${provisorio}`.trim();
        if (parcial) eventos.parcial(parcial, relogio.agora());
        if (mensagem.finished) fecharTrecho();
      });
      socket.on("close", (codigo) => {
        if (!fechando) eventos.erro(erroDoServico("soniox", `closed the connection early (code ${codigo})`, chave));
      });
      return {
        enviar: (pcm16) => {
          if (aberto(socket)) socket.send(pcm16);
        },
        async fechar() {
          fechando = true;
          if (aberto(socket)) socket.send("");
          await esperarFechamento(socket);
          fecharTrecho();
          return { custoUsd: null };
        },
      };
    },
  };
}

export default criarSoniox();
