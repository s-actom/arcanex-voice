/**
 * Voice samples for the Listen button (DESA-397, slice 1b). Generate each engine voice’s fixed
 * phrase for each language using `packages/voice-engine` and the same model and PCM16 8 kHz path
 * as phone calls. The standalone TTS model does not generate these samples.
 *
 * Run manually outside CI and the image. The original owner workflow uses the project owner’s Mac and API
 * key (see `scripts/amostras-de-voz/README.md`). `amostras.test.ts` uses a stub engine without network
 * or credentials. `gerar.ts` wires in the actual components.
 *
 * - Spending cap: `--teto-usd` is required and allows 0 to 2. Reserve the worst-case cost through
 *   `Orcamento` before each request. When the remaining budget is too low, stop and report skipped
 *   samples. Finalize the reservation using `usage`. When a response is incomplete, charge the full
 *   reservation because usage may be partial. Stop new requests if actual cost exceeds the estimate.
 * - Keys: use `AMOSTRAS_OPENAI_API_KEY` and `AMOSTRAS_GEMINI_API_KEY`. For a missing key, report
 *   "not generated (API key missing)" without opening a session. Redact text in all output and
 *   the manifest via `semAsChaves`.
 * - Divergence: compare the provided transcript with the requested phrase. Save a mismatch with the
 *   `.divergente.mp3` suffix for listening and exclude it from the `sample` mapping.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ConnectOptions, Usage, VoiceEngine, VoiceSession } from "../../packages/voice-engine/src/types";
import { Orcamento, type Reserva } from "../bancada-de-voz/orcamento";
import { semAsChaves } from "../bancada-de-voz/rodada";
import { custoEmDolares } from "../bancada-de-voz/servicos/_motor-de-hoje";

/**
 * The highest spend cap this script accepts, as proposed in DESA-398 and pending the project owner’s approval.
 */
export const TETO_MAXIMO_USD = 2;

export const IDIOMAS = ["pt-BR", "en", "es"] as const;
export type Idioma = (typeof IDIOMAS)[number];

/** Fixed sample phrase for each language. */
export const FRASES: Record<Idioma, string> = {
  "pt-BR": "Olá, aqui é a assistente da sua empresa. Como posso ajudar?",
  en: "Hi, this is your company's assistant. How can I help?",
  es: "Hola, soy la asistente de tu empresa. ¿En qué puedo ayudarte?",
};

/** The session `language` for each locale. The engine requests speech “in <language>”. */
export const IDIOMA_DA_SESSAO: Record<Idioma, string> = { "pt-BR": "pt-BR", en: "en-US", es: "es-MX" };

/** The session instructions. `say` requests a literal phrase just as it does in a call. */
export const INSTRUCOES = "You are recording a voice sample for a phone assistant. Say only what you are asked to say, exactly, and nothing else.";

const BYTES_POR_SEGUNDO = 8000 * 2;
/**
 * If the engine speaks past this limit, assume it has strayed from the phrase. Close the session
 * and mark the sample `cortado`.
 */
export const MAXIMO_DE_FALA_S = 20;
/** Wait this long from the request for the complete transcript of the agent’s speech. */
export const PRAZO_DA_FALA_MS = 30_000;
/**
 * After the transcript arrives, wait this long for the response `usage` so we can record the cost.
 */
export const PRAZO_DO_USO_MS = 5_000;

/**
 * Reserve a worst-case token count for each request. The phrase lasts about 4 s, and
 * `MAXIMO_DE_FALA_S` limits the output. Assume 100 audio tokens per second of speech, more than
 * twice either provider’s published figure and unverified against billing (see the README’s “Not
 * measured” section). Price all input as audio at the higher rate and leave room for text output.
 */
export const PIOR_CASO_POR_PEDIDO: Usage = {
  outputTokens: MAXIMO_DE_FALA_S * 100,
  inputTokens: 2_000,
  textOutputTokens: 1_000,
};

export interface MotorDasAmostras {
  /** O `id` do motor (`openai-realtime`, `gemini-live`): a pasta das amostras. */
  id: string;
  /** The engine’s default realtime voice model, which `connect` opens when no `model` is set. */
  modelo: string;
  variavelDaChave: string;
  carregar(): Promise<VoiceEngine>;
  /**
   * Tests can point to a stub provider. Leave `model` alone so samples come from the model used for
   * calls.
   */
  baseUrl?: string;
}

export interface Pecas {
  motores: readonly MotorDasAmostras[];
  /** Grava o PCM16 mono de 8 kHz em MP3 mono no destino. */
  codificar(pcm16_8k: Buffer, destino: string): Promise<void>;
  /**
   * Check the encoder before any billable request. Return null if available, or the reason it
   * cannot run.
   */
  conferirCodificador(): Promise<string | null>;
  esperar(ms: number): Promise<void>;
  agora(): Date;
  saida(linha: string): void;
  ambiente: NodeJS.ProcessEnv;
  /** Without `--saida`, use `apps/panel/public/voice-samples` in the repository. */
  saidaPadrao: string;
}

export type Situacao = "ok" | "divergente" | "cortado" | "sem fala" | "falhou";

const STATUS_LABELS: Record<Situacao, string> = {
  ok: "ok",
  divergente: "transcript mismatch",
  cortado: "cut off",
  "sem fala": "no speech",
  falhou: "failed",
};

export interface EntradaDoManifesto {
  /**
   * Path relative to the output directory, `<motor>/<voz>.<idioma>.mp3` or `.divergente.mp3`. Omit
   * when there is no audio.
   */
  arquivo?: string;
  motor: string;
  voz: string;
  idioma: Idioma;
  modelo: string;
  data: string;
  frase: string;
  /** The provider’s transcript of the phrase the engine actually spoke. */
  falado: string;
  situacao: Situacao;
  custoUsd: number;
  /**
   * Use the worst-case reservation if the provider did not return `usage` in time or the response
   * did not finish.
   */
  custoEstimado: boolean;
  erro?: string;
}

export interface Manifesto {
  script: string;
  amostras: EntradaDoManifesto[];
}

/**
 * Compare the spoken words after lowercasing, stripping accents and punctuation, and collapsing
 * spaces between words.
 */
export function normalizarFala(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const falouAFrase = (falado: string, frase: string): boolean => normalizarFala(falado) === normalizarFala(frase);

function argumento(argv: readonly string[], nome: string): string | undefined {
  const i = argv.indexOf(`--${nome}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

function lista(argv: readonly string[], nome: string): string[] | undefined {
  const valor = argumento(argv, nome);
  return valor === undefined ? undefined : valor.split(",").map((parte) => parte.trim()).filter(Boolean);
}

/** The requested cap, or the first error message the script should print. */
export function lerTeto(argv: readonly string[]): number | string {
  const texto = argumento(argv, "teto-usd");
  if (texto === undefined) return `--teto-usd is required (maximum ${TETO_MAXIMO_USD})`;
  const teto = Number(texto);
  if (!Number.isFinite(teto) || teto < 0 || teto > TETO_MAXIMO_USD) return `--teto-usd must be between 0 and ${TETO_MAXIMO_USD} (received ${texto})`;
  return teto;
}

const nomeDoArquivo = (motor: string, voz: string, idioma: Idioma, situacao: Situacao): string =>
  `${motor}/${voz}.${idioma}${situacao === "ok" ? "" : ".divergente"}.mp3`;

const chave = (entrada: Pick<EntradaDoManifesto, "motor" | "voz" | "idioma">): string => `${entrada.motor}/${entrada.voz}/${entrada.idioma}`;

/**
 * Open one voice and language session, ask for the phrase, and collect audio, spoken text, and
 * cost.
 */
async function falar(
  motor: VoiceEngine,
  opcoes: ConnectOptions,
  chaveDaApi: string,
  voz: string,
  idioma: Idioma,
  pecas: Pecas,
): Promise<{ audio: Buffer; falado: string; custoUsd: number; comUso: boolean; situacao: Situacao; erro?: string }> {
  const pedacos: Buffer[] = [];
  let bytes = 0;
  const textos: string[] = [];
  let custoUsd = 0;
  let comUso = false;
  let erro: string | undefined;
  let sessao: VoiceSession | undefined;
  let fim!: (situacao: Situacao | null) => void;
  const acabou = new Promise<Situacao | null>((resolve) => (fim = resolve));
  let chegouUso!: () => void;
  const usoChegou = new Promise<void>((resolve) => (chegouUso = resolve));
  try {
    sessao = await motor.connect({ instructions: INSTRUCOES, language: IDIOMA_DA_SESSAO[idioma], tools: [], voiceId: voz }, chaveDaApi, opcoes);
    sessao.on("audio", (pcm) => {
      pedacos.push(pcm);
      bytes += pcm.length;
      if (bytes > MAXIMO_DE_FALA_S * BYTES_POR_SEGUNDO) fim("cortado");
    });
    sessao.on("transcript", ({ speaker, text }) => {
      if (speaker !== "agent") return;
      textos.push(text);
      fim(null);
    });
    sessao.on("usage", (uso) => {
      custoUsd += custoEmDolares(motor.pricing, uso);
      comUso = true;
      chegouUso();
    });
    sessao.on("error", (falha) => (erro ??= falha.message));
    sessao.on("closed", () => fim("falhou"));
    sessao.say(FRASES[idioma]);
    const parada = await Promise.race([acabou, pecas.esperar(PRAZO_DA_FALA_MS).then(() => "sem fala" as const)]);
    if (parada === null) {
      // Once the text arrives, wait for the response `usage` and leave a little extra time to
      // capture the full cost.
      if (!comUso) await Promise.race([usoChegou, pecas.esperar(PRAZO_DO_USO_MS)]);
      await pecas.esperar(500);
    }
    const falado = textos.join(" ").trim();
    const situacao: Situacao = parada ?? (falouAFrase(falado, FRASES[idioma]) ? "ok" : "divergente");
    return { audio: Buffer.concat(pedacos), falado, custoUsd, comUso, situacao, ...(erro ? { erro } : {}) };
  } catch (falha) {
    return { audio: Buffer.concat(pedacos), falado: textos.join(" ").trim(), custoUsd, comUso, situacao: "falhou", erro: (falha as Error).message };
  } finally {
    await sessao?.close().catch(() => undefined);
  }
}

/**
 * The `sample` excerpt for each engine. Slice 1c copies this into the engine’s voice definitions.
 */
export function trechoDeSample(manifesto: Manifesto): string[] {
  const linhas: string[] = [];
  const motores = [...new Set(manifesto.amostras.map((a) => a.motor))];
  for (const motor of motores) {
    const porVoz = new Map<string, Partial<Record<Idioma, string>>>();
    for (const a of manifesto.amostras) {
      if (a.motor !== motor || a.situacao !== "ok" || !a.arquivo) continue;
      porVoz.set(a.voz, { ...porVoz.get(a.voz), [a.idioma]: `voice-samples/${a.arquivo}` });
    }
    linhas.push(`// ${motor}: ${porVoz.size} voices with samples`);
    for (const [voz, sample] of porVoz) {
      const partes = IDIOMAS.filter((idioma) => sample[idioma]).map((idioma) => `${idioma === "pt-BR" ? '"pt-BR"' : idioma}: "${sample[idioma]}"`);
      linhas.push(`{ id: "${voz}", sample: { ${partes.join(", ")} } },`);
    }
  }
  return linhas;
}

async function lerManifesto(caminho: string): Promise<Manifesto> {
  try {
    const lido = JSON.parse(await readFile(caminho, "utf8")) as Manifesto;
    return { script: lido.script, amostras: Array.isArray(lido.amostras) ? lido.amostras : [] };
  } catch {
    return { script: "scripts/amostras-de-voz/gerar.ts", amostras: [] };
  }
}

/** Run the full sample batch and return its exit code. */
export async function gerarAmostras(argv: readonly string[], pecas: Pecas): Promise<number> {
  const print = (linha = ""): void => pecas.saida(semAsChaves(linha, pecas.ambiente));
  const teto = lerTeto(argv);
  if (typeof teto === "string") {
    print(teto);
    return 2;
  }
  const saida = argumento(argv, "saida") ?? pecas.saidaPadrao;
  const motoresPedidos = lista(argv, "motores");
  const vozesPedidas = lista(argv, "vozes");
  const motores = pecas.motores.filter((m) => !motoresPedidos || motoresPedidos.includes(m.id));
  const desconhecidos = (motoresPedidos ?? []).filter((id) => !pecas.motores.some((m) => m.id === id));
  if (desconhecidos.length > 0) {
    print(`Unknown engine: ${desconhecidos.join(", ")}. Choose from ${pecas.motores.map((m) => m.id).join(", ")}.`);
    return 2;
  }

  const orcamento = new Orcamento(teto);
  const caminhoDoManifesto = join(saida, "manifesto.json");
  const manifesto = await lerManifesto(caminhoDoManifesto);
  const naoGerados: string[] = [];
  const foraDoTeto: string[] = [];
  let codificadorConferido = false;

  print(`Voice samples. Budget cap US$ ${teto.toFixed(2)}. Output directory ${saida}.`);
  for (const m of motores) {
    const chaveDaApi = pecas.ambiente[m.variavelDaChave];
    if (!chaveDaApi) {
      naoGerados.push(`${m.id}: Not generated. API key missing (${m.variavelDaChave}).`);
      continue;
    }
    const motor = await m.carregar();
    const vozes = (motor.voices ?? []).map((v) => v.id).filter((id) => !vozesPedidas || vozesPedidas.includes(id));
    const piorCaso = custoEmDolares(motor.pricing, PIOR_CASO_POR_PEDIDO);
    print(`${m.id} (${m.modelo}): ${vozes.length} voices × ${IDIOMAS.length} languages, worst case US$ ${piorCaso.toFixed(4)} per request`);
    for (const voz of vozes) {
      for (const idioma of IDIOMAS) {
        const item = `${m.id}/${voz}.${idioma}`;
        if (foraDoTeto.length > 0) {
          foraDoTeto.push(item);
          continue;
        }
        if (!codificadorConferido) {
          // Check the encoder before the first billable request to avoid paying for audio we cannot
          // save.
          const motivo = await pecas.conferirCodificador();
          if (motivo) {
            print(`MP3 encoder unavailable (${motivo}). No requests were made.`);
            return 1;
          }
          codificadorConferido = true;
        }
        const reserva: Reserva | null = orcamento.reservar(piorCaso, m.id);
        if (!reserva) {
          print(`${item}: ${orcamento.motivoDaParada()} before sending the request`);
          foraDoTeto.push(item);
          continue;
        }
        const fala = await falar(motor, m.baseUrl ? { baseUrl: m.baseUrl } : {}, chaveDaApi, voz, idioma, pecas);
        // If `usage` is missing, charge the full worst-case reservation. An unfinished response
        // (cut off, silent, or failed) may contain only partial `usage`. Gemini can send
        // `usageMetadata` during speech, and providers charge for everything generated. Finalize
        // the cost at no less than the worst-case reservation.
        const terminou = fala.situacao === "ok" || fala.situacao === "divergente";
        const custoUsd = fala.comUso ? (terminou ? fala.custoUsd : Math.max(fala.custoUsd, piorCaso)) : piorCaso;
        const custoEstimado = !fala.comUso || custoUsd !== fala.custoUsd;
        reserva.fechar(custoUsd);
        let arquivo = fala.audio.length > 0 ? nomeDoArquivo(m.id, voz, idioma, fala.situacao) : undefined;
        if (arquivo) {
          const destino = join(saida, arquivo);
          try {
            await mkdir(dirname(destino), { recursive: true });
            await pecas.codificar(fala.audio, destino);
          } catch (falha) {
            // The request has already incurred a charge. Record the failed item in the manifest
            // without a file and continue the batch.
            arquivo = undefined;
            fala.situacao = "falhou";
            fala.erro = `Could not write MP3: ${(falha as Error).message}`;
          }
        }
        const entrada: EntradaDoManifesto = {
          ...(arquivo ? { arquivo } : {}),
          motor: m.id,
          voz,
          idioma,
          modelo: m.modelo,
          data: pecas.agora().toISOString(),
          frase: FRASES[idioma],
          falado: semAsChaves(fala.falado, pecas.ambiente),
          situacao: fala.situacao,
          custoUsd,
          custoEstimado,
          ...(fala.erro ? { erro: semAsChaves(fala.erro, pecas.ambiente) } : {}),
        };
        manifesto.amostras = [...manifesto.amostras.filter((a) => chave(a) !== chave(entrada)), entrada];
        print(`${item}: ${STATUS_LABELS[fala.situacao]}, US$ ${custoUsd.toFixed(4)}${entrada.custoEstimado ? (fala.comUso ? " (estimated: incomplete response)" : " (estimated: usage unavailable)") : ""}${fala.situacao === "ok" ? "" : `. Spoke: "${entrada.falado}"`}${entrada.erro ? `. Error: ${entrada.erro}` : ""}`);
      }
    }
  }

  if (manifesto.amostras.length > 0 || motores.some((m) => pecas.ambiente[m.variavelDaChave])) {
    await mkdir(saida, { recursive: true });
    await writeFile(caminhoDoManifesto, `${JSON.stringify(manifesto, null, 2)}\n`);
  }

  print();
  for (const linha of naoGerados) print(linha);
  if (foraDoTeto.length > 0) print(`Skipped at the budget cap (${foraDoTeto.length}): ${foraDoTeto.join(", ")}`);
  print(`Total spend: US$ ${orcamento.gasto.toFixed(4)} of US$ ${teto.toFixed(2)}`);
  for (const [servico, gasto] of orcamento.porServico()) print(`  ${servico}: US$ ${gasto.toFixed(4)}`);
  if (orcamento.excesso > 0) print(`Actual cost exceeded the worst case by US$ ${orcamento.excesso.toFixed(6)}. Review PIOR_CASO_POR_PEDIDO.`);
  print();
  print("`sample` entries for matching utterances in the manifest:");
  for (const linha of trechoDeSample(manifesto)) print(linha);
  return 0;
}
