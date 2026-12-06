/**
 * Measure the realtime engine’s side-channel recognizer using the engine from `packages/voice-engine`.
 * Reuse the call’s session setup and 8 kHz audio path. The OpenAI engine handles its own μ-law conversion.
 *
 * - Final: the caller `transcript`, emitted when the turn closes.
 * - Partial: the first `callerActivity({ words: true })`, which signals text without carrying it.
 *
 * The engine contract only accepts `pcm16_8k`. A wideband measurement needs a direct transcription
 * connection outside the engine and waits for its own credentials.
 *
 * Use a dedicated `BANCADA_*_API_KEY` provided privately (DESA-19 decision 2). Keep repository files
 * free of credentials and avoid reusing other applications’ keys.
 *
 * The leading underscore keeps this helper out of service discovery.
 */
import type { EnginePricing, Usage, VoiceEngine } from "../../../packages/voice-engine/src/types";
import type { Linha } from "../linhas";
import type { ServicoMedido } from "./tipos";

/**
 * Return the unrounded cost. The product’s `estimateCostCents` rounds each request up to a whole
 * cent.
 */
export function custoEmDolares(preco: EnginePricing, uso: Usage): number {
  const centavos =
    ((uso.seconds ?? 0) / 60) * (preco.centsPerMinute ?? 0) +
    ((uso.inputTokens ?? 0) / 1e6) * (preco.centsPerMillionInputTokens ?? 0) +
    ((uso.outputTokens ?? 0) / 1e6) * (preco.centsPerMillionOutputTokens ?? 0) +
    ((uso.textInputTokens ?? 0) / 1e6) * (preco.centsPerMillionTextInputTokens ?? preco.centsPerMillionInputTokens ?? 0) +
    ((uso.cachedInputTokens ?? 0) / 1e6) * (preco.centsPerMillionCachedInputTokens ?? preco.centsPerMillionInputTokens ?? 0) +
    ((uso.textOutputTokens ?? 0) / 1e6) * (preco.centsPerMillionTextOutputTokens ?? preco.centsPerMillionOutputTokens ?? 0);
  return centavos / 100;
}

const INSTRUCOES = "Você está numa medida de reconhecimento de fala. Não responda nada e não fale: apenas ouça.";

/**
 * A current engine opened as the benchmark opens it. `barulho-no-provedor.ts` uses the same
 * connection setup.
 */
export interface MotorDeHoje {
  id: string;
  rotulo: string;
  carregar: () => Promise<VoiceEngine>;
  modelo: string;
  variavelDaChave: string;
  /**
   * Estimate worst-case cost per minute of input audio, including one model response. Use it only
   * for the spend cap.
   */
  piorCasoUsdPorMinuto: number;
  fontePreco: string;
  conferidoEm: string;
}

export function servicoDoMotor(opcoes: MotorDeHoje): ServicoMedido {
  return {
    id: opcoes.id,
    rotulo: opcoes.rotulo,
    modelo: opcoes.modelo,
    preco: { usdPorMinuto: opcoes.piorCasoUsdPorMinuto, fonte: opcoes.fontePreco, conferidoEm: opcoes.conferidoEm },
    entrega: (linha: Linha) => (linha === "estreita" ? { taxaHz: 8000, mulaw: false } : null),
    indisponivel: () => (process.env[opcoes.variavelDaChave] ? null : `API key missing (${opcoes.variavelDaChave} for DESA-10)`),
    async abrir(config, _linha, eventos, relogio) {
      const motor = await opcoes.carregar();
      const sessao = await motor.connect(
        { instructions: INSTRUCOES, language: config.idioma, tools: [], vocabulary: config.vocabulario },
        process.env[opcoes.variavelDaChave] ?? "",
      );
      let custo = 0;
      sessao.on("usage", (uso) => (custo += custoEmDolares(motor.pricing, uso)));
      sessao.on("callerActivity", ({ words }) => words && eventos.parcial("", relogio.agora()));
      sessao.on("transcript", ({ speaker, text }) => speaker === "user" && eventos.final(text, relogio.agora()));
      sessao.on("error", (erro) => eventos.erro(erro));
      return {
        enviar: (pcm16) => sessao.sendAudio(pcm16),
        fechar: async () => {
          await sessao.close();
          return { custoUsd: custo };
        },
      };
    },
  };
}
