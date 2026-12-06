/**
 * Invoke Piper as a subprocess for synthetic speech. It is an open TTS engine that runs on a VPS
 * without a key. Keep Piper and voice models outside the repository and product. Set paths with:
 *   BANCADA_PIPER   Piper 1.5 or later (`piper-tts` in a separate virtual environment)
 *   BANCADA_VOZES   directory with `.onnx` and `.onnx.json` files for the voices below
 *
 * Voice licenses were checked in MODEL_CARD at huggingface.co/rhasspy/piper-voices on November 14,
 * 2026. All voices come from datasets recorded with consent for TTS. The four models represent
 * distinct voices. The table’s `sotaque` case measures error per voice rather than regional accent.
 *
 * The design’s other voice source, an authorized TTS provider, needs the DESA-10 key. That key had
 * not arrived for this slice, so the provider path was not implemented.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resample } from "../../packages/voice-engine/src/resample";
import { amostras, lerWav } from "./audio";

export interface Voz {
  id: string;
  arquivo: string;
  licenca: string;
}

export const VOZES: readonly Voz[] = [
  { id: "cadu", arquivo: "pt_BR-cadu-medium", licenca: "CC0 (OHF-Voice/voice-datasets, fine-tuned from rdh, CC0)" },
  { id: "jeff", arquivo: "pt_BR-jeff-medium", licenca: "CC0 (OHF-Voice/voice-datasets, fine-tuned from rdh, CC0)" },
  { id: "faber", arquivo: "pt_BR-faber-medium", licenca: "CC0 (OHF-Voice/voice-datasets, fine-tuned from hifi_tts_92, Hi-Fi TTS, CC BY 4.0)" },
  { id: "edresson", arquivo: "pt_BR-edresson-low", licenca: "CC BY 4.0 (Edresson/TTS-Portuguese-Corpus)" },
];

/** Default voice for phrases without a `sotaque` tag. */
export const VOZ_PADRAO = "cadu";

/** Taxa de trabalho da bancada: a "banda larga" de onde sai a linha estreita. */
export const TAXA_LARGA = 16000;

function ambiente(nome: string): string {
  const valor = process.env[nome];
  if (!valor) throw new Error(`${nome} is unset. See scripts/bancada-de-voz/README.md for setup.`);
  return valor;
}

export function vozPorId(id: string): Voz {
  const voz = VOZES.find((v) => v.id === id);
  if (!voz) throw new Error(`voz desconhecida: ${id}`);
  return voz;
}

/** Sintetiza `texto` na voz dada e devolve PCM16 mono a 16 kHz, como amostras. */
export async function sintetizar(texto: string, voz: Voz, pasta: string): Promise<Float64Array> {
  const saida = join(pasta, `tts-${voz.id}-${Math.random().toString(36).slice(2)}.wav`);
  await new Promise<void>((resolve, reject) => {
    const filho = execFile(ambiente("BANCADA_PIPER"), ["-m", join(ambiente("BANCADA_VOZES"), `${voz.arquivo}.onnx`), "-f", saida], (erro) => (erro ? reject(erro) : resolve()));
    filho.stdin?.end(texto);
  });
  const { pcm16, taxaHz } = lerWav(await readFile(saida));
  await rm(saida, { force: true });
  return amostras(resample(pcm16, taxaHz, TAXA_LARGA));
}

/**
 * Invented background conversation. Keep these phrases distinct from the manifest so the background
 * cannot match the target.
 */
const FALAS_DE_FUNDO = [
  "Você viu onde eu deixei a chave do carro? Acho que ficou na cozinha.",
  "Amanhã cedo eu passo no mercado e compro o pão.",
  "O jogo de ontem foi muito ruim, o time não acertou nada.",
  "Liga para a sua tia depois, ela perguntou de você.",
  "Será que vai chover hoje à tarde? O céu está escuro.",
  "Eu preciso terminar aquele relatório antes da reunião.",
];

/**
 * Build background conversation from three or more voices speaking at offset starting points.
 * Repeat to cover `amostrasTotais`. Scale the ratio to the main voice afterward.
 */
export async function conversaDeFundo(amostrasTotais: number, pasta: string): Promise<Float64Array> {
  const out = new Float64Array(amostrasTotais);
  const vozes = VOZES.filter((v) => v.id !== VOZ_PADRAO);
  if (vozes.length < 3) throw new Error("background conversation requires at least three voices");
  for (const [n, voz] of vozes.entries()) {
    const trechos: Float64Array[] = [];
    for (let k = 0; k < 2; k++) trechos.push(await sintetizar(FALAS_DE_FUNDO[(n * 2 + k) % FALAS_DE_FUNDO.length] ?? "", voz, pasta));
    const fala = Float64Array.from(trechos.flatMap((t) => [...t]));
    if (fala.length === 0) continue;
    const inicio = Math.floor((n * fala.length) / vozes.length);
    for (let i = 0; i < amostrasTotais; i++) out[i] = (out[i] ?? 0) + (fala[(inicio + i) % fala.length] ?? 0);
  }
  return out;
}

export async function pastaTemporaria(): Promise<string> {
  return mkdtemp(join(tmpdir(), "bancada-de-voz-"));
}

