/**
 * Pipeline voice benchmark (R5, slice 1a). Measure time from first `push` to first audio and compare
 * character counts with account usage. Run outside CI with the privately supplied DESA-13 key and
 * its own spend cap.
 *
 *   # Use only the key supplied privately for this benchmark.
 *   # export BANCADA_ELEVENLABS_API_KEY=...
 *   pnpm exec tsx scripts/bancada-de-voz/sintetizador.ts --voz <voice_id> --teto-usd 0.05 [--modelo eleven_flash_v2_5]
 *
 * - Time to first audio: send 30 short pt-BR phrases one at a time. Start the clock at the first
 *   `push` with the utterance already open, as in the pipeline. Stop at the first `audio`. Report
 *   nearest-rank p50 and p95 (`percentil` in `metricas.ts`). Report WebSocket setup separately
 *   because the pipeline can open the utterance before text arrives.
 * - Compare account usage: read `character_count` from `GET /v1/user/subscription` before and after
 *   (https://elevenlabs.io/docs/api-reference/user/subscription/get, November 17, 2026). Compare
 *   with reported `usage`. Report "unavailable" if the key cannot read the subscription.
 * - Validate audio shape: require an even byte count for `pcm_8000` and a plausible duration
 *   (16 000 bytes per second). The operator listens to the audio separately.
 *
 * Before opening each utterance, `orcamento.ts` reserves worst-case spend: characters times model
 * price. Skip a model without pricing because its cost cannot be measured.
 */
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import synthesizer from "../../packages/voice-engine/src/synthesizers/elevenlabs";
import { countCharacters, speechCostMicrocents } from "../../packages/voice-engine/src/synthesis";
import { MICROCENTS_PER_CENT } from "../../packages/voice-engine/src/pricing";
import { percentil } from "./metricas";
import { Orcamento } from "./orcamento";

/** Short synthetic agent lines for a phone call. Include no real names or personal information. */
export const FRASES: readonly string[] = [
  "Bom dia, em que posso ajudar?",
  "Claro, vou verificar para você.",
  "Só um momento, por favor.",
  "Pode repetir o seu nome?",
  "Qual é o melhor horário para você?",
  "Temos vaga na terça às dez horas.",
  "Perfeito, está agendado.",
  "Vou transferir para um atendente.",
  "O endereço é Rua das Flores, número cem.",
  "Aceitamos cartão e pix.",
  "O valor da consulta é cento e vinte reais.",
  "Desculpe, não entendi. Pode repetir?",
  "Quer que eu confirme por mensagem?",
  "O horário de atendimento é das oito às dezoito.",
  "Posso ajudar em mais alguma coisa?",
  "Obrigado pela ligação, tenha um bom dia.",
  "Entendi, vou anotar o seu pedido.",
  "O prazo de entrega é de três dias úteis.",
  "Sim, funcionamos aos sábados pela manhã.",
  "Vou precisar do seu telefone com DDD.",
  "Certo, o seu protocolo é quatro cinco seis.",
  "Infelizmente esse horário já está ocupado.",
  "Prefere de manhã ou à tarde?",
  "A clínica fica perto da estação.",
  "Tem estacionamento no local.",
  "Pode chegar quinze minutos antes.",
  "O retorno é gratuito em trinta dias.",
  "Vou registrar a sua reclamação agora.",
  "Um especialista vai retornar a ligação.",
  "Até logo, e obrigado.",
];

export interface MedidaDeFala {
  frase: string;
  caracteres: number;
  /** Do `connect` ao `speak` resolvido. */
  aberturaMs: number;
  /** Time from the first `push` to the first `audio`. Use null if no audio arrives. */
  primeiroAudioMs: number | null;
  bytes: number;
  erro?: string;
}

export interface ResumoDaVoz {
  falas: number;
  comAudio: number;
  primeiroAudioP50Ms: number | null;
  primeiroAudioP95Ms: number | null;
  aberturaP50Ms: number | null;
  caracteresContados: number;
  /** An odd byte count means an utterance ended with a partial PCM16 sample. */
  falasComBytesImpares: number;
  /** Audio duration in seconds from the 8 kHz PCM16 sample count. */
  segundosDeAudio: number;
}

export function resumir(medidas: readonly MedidaDeFala[]): ResumoDaVoz {
  const primeiros = medidas.map((m) => m.primeiroAudioMs).filter((v): v is number => v !== null);
  return {
    falas: medidas.length,
    comAudio: primeiros.length,
    primeiroAudioP50Ms: percentil(primeiros, 50),
    primeiroAudioP95Ms: percentil(primeiros, 95),
    aberturaP50Ms: percentil(
      medidas.map((m) => m.aberturaMs),
      50,
    ),
    caracteresContados: medidas.reduce((soma, m) => soma + m.caracteres, 0),
    falasComBytesImpares: medidas.filter((m) => m.bytes % 2 !== 0).length,
    segundosDeAudio: medidas.reduce((soma, m) => soma + m.bytes, 0) / 16_000,
  };
}

/** Compare with the account’s usage counter. Use `null` if it is unavailable. */
export function compararComAConta(contados: number, antes: number | null, depois: number | null): { cobrados: number; diferenca: number } | null {
  if (antes === null || depois === null) return null;
  const cobrados = depois - antes;
  return { cobrados, diferenca: cobrados - contados };
}

async function contadorDaConta(apiKey: string): Promise<number | null> {
  try {
    const resposta = await fetch("https://api.elevenlabs.io/v1/user/subscription", { headers: { "xi-api-key": apiKey }, signal: AbortSignal.timeout(10_000) });
    if (!resposta.ok) return null;
    const corpo = (await resposta.json()) as { character_count?: unknown };
    return typeof corpo.character_count === "number" ? corpo.character_count : null;
  } catch {
    return null;
  }
}

async function medirUma(frase: string, voiceId: string, model: string, apiKey: string): Promise<MedidaDeFala> {
  const caracteres = countCharacters(frase);
  const t0 = performance.now();
  const speech = await synthesizer.speak({ voiceId, language: "pt-BR", model }, apiKey);
  const aberturaMs = performance.now() - t0;
  return await new Promise((resolve) => {
    let primeiroAudioMs: number | null = null;
    let bytes = 0;
    let inicio = 0;
    const prazo = setTimeout(() => {
      speech.cancel();
      resolve({ frase, caracteres, aberturaMs, primeiroAudioMs, bytes, erro: "30 s timeout" });
    }, 30_000);
    speech.on("audio", (pcm) => {
      if (primeiroAudioMs === null) primeiroAudioMs = performance.now() - inicio;
      bytes += pcm.length;
    });
    speech.on("error", (erro) => {
      clearTimeout(prazo);
      resolve({ frase, caracteres, aberturaMs, primeiroAudioMs, bytes, erro: erro.message });
    });
    speech.on("done", () => {
      clearTimeout(prazo);
      resolve({ frase, caracteres, aberturaMs, primeiroAudioMs, bytes });
    });
    inicio = performance.now();
    speech.push(frase, { flush: true });
    speech.end();
  });
}

async function principal(): Promise<void> {
  const { values } = parseArgs({ options: { voz: { type: "string" }, "teto-usd": { type: "string" }, modelo: { type: "string" } } });
  const apiKey = process.env.BANCADA_ELEVENLABS_API_KEY;
  if (!apiKey) throw new Error('BANCADA_ELEVENLABS_API_KEY is unset. Report "not measured" in the PR until the approved key is available.');
  if (!values.voz) throw new Error("--voz <voice_id> is required");
  const tetoUsd = Number(values["teto-usd"]);
  if (!Number.isFinite(tetoUsd) || tetoUsd < 0) throw new Error("--teto-usd is required");
  const model = values.modelo ?? synthesizer.defaultModel;
  const preco = synthesizer.pricingOf(model);
  if (preco === undefined) throw new Error(`${model}: no pricing is available. Choose a model with known pricing.`);
  const orcamento = new Orcamento(tetoUsd);
  const usdDe = (caracteres: number): number => (speechCostMicrocents(preco, caracteres) ?? 0) / MICROCENTS_PER_CENT / 100;

  const antes = await contadorDaConta(apiKey);
  const medidas: MedidaDeFala[] = [];
  for (const frase of FRASES) {
    const reserva = orcamento.reservar(usdDe(countCharacters(frase)), "elevenlabs");
    if (reserva === null) {
      process.stdout.write(`Reached the US$ ${tetoUsd} budget cap before "${frase}".\n`);
      break;
    }
    const medida = await medirUma(frase, values.voz, model, apiKey).catch((erro: unknown) => ({
      frase,
      caracteres: countCharacters(frase),
      aberturaMs: 0,
      primeiroAudioMs: null,
      bytes: 0,
      erro: erro instanceof Error ? erro.message : String(erro),
    }));
    // A refused connection sends no text. A connection that opens charges for the whole phrase.
    reserva.fechar(medida.aberturaMs > 0 ? usdDe(medida.caracteres) : 0);
    medidas.push(medida);
  }
  // Wait before reading account usage again because updates can lag.
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  const depois = await contadorDaConta(apiKey);
  const resumo = resumir(medidas);
  const conta = compararComAConta(
    medidas.filter((m) => m.aberturaMs > 0).reduce((soma, m) => soma + m.caracteres, 0),
    antes,
    depois,
  );
  // Redact the key from all output, including error messages.
  const saida = JSON.stringify({ modelo: model, resumo, conta: conta ?? "unavailable", gastoUsd: orcamento.gasto, erros: medidas.filter((m) => m.erro) }, null, 2);
  process.stdout.write(`${saida.split(apiKey).join("***")}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  principal().catch((erro: unknown) => {
    process.stderr.write(`${erro instanceof Error ? erro.message : String(erro)}\n`);
    process.exitCode = 1;
  });
}
