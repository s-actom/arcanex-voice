/**
 * Wire `amostras.ts` to two `packages/voice-engine` engines, `ffmpeg` for mono MP3, and the system
 * clock. See this directory’s `README.md` for usage, costs, and output.
 *
 *   pnpm exec tsx scripts/amostras-de-voz/gerar.ts --teto-usd 2
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { semAsChaves } from "../bancada-de-voz/rodada";
import { gerarAmostras } from "./amostras";
import { MOTORES } from "./motores";

const FFMPEG = process.env.AMOSTRAS_FFMPEG ?? "ffmpeg";

function rodar(args: string[], entrada?: Buffer): Promise<{ codigo: number | null; saida: string }> {
  return new Promise((resolve) => {
    const filho = spawn(FFMPEG, args, { stdio: ["pipe", "pipe", "pipe"] });
    let saida = "";
    filho.stdout.on("data", (d: Buffer) => (saida += d.toString()));
    filho.stderr.on("data", (d: Buffer) => (saida += d.toString()));
    filho.on("error", (erro) => resolve({ codigo: -1, saida: erro.message }));
    filho.on("close", (codigo) => resolve({ codigo, saida }));
    filho.stdin.end(entrada);
  });
}

async function main(): Promise<void> {
  const codigo = await gerarAmostras(process.argv.slice(2), {
    motores: MOTORES,
    async conferirCodificador() {
      const { codigo: c, saida } = await rodar(["-hide_banner", "-encoders"]);
      if (c !== 0) return `"${FFMPEG}" failed to start. Install it with \`brew install ffmpeg\` or set AMOSTRAS_FFMPEG to its path.`;
      return saida.includes("libmp3lame") ? null : `"${FFMPEG}" has no libmp3lame encoder. Use a build that includes it.`;
    },
    async codificar(pcm, destino) {
      // The engine supplies 8 kHz audio as on a call. Encode the MP3 at 16 kHz (MPEG-2, which
      // browsers support, rather than MPEG-2.5 at 8 kHz). Upsampling does not add audio detail.
      const { codigo: c, saida } = await rodar(
        ["-hide_banner", "-loglevel", "error", "-y", "-f", "s16le", "-ar", "8000", "-ac", "1", "-i", "pipe:0", "-ar", "16000", "-ac", "1", "-codec:a", "libmp3lame", "-b:a", "32k", destino],
        pcm,
      );
      if (c !== 0) throw new Error(`ffmpeg could not encode ${destino}: ${saida.trim()}`);
    },
    esperar: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
    agora: () => new Date(),
    saida: (linha) => void process.stdout.write(`${linha}\n`),
    ambiente: process.env,
    saidaPadrao: fileURLToPath(new URL("../../apps/panel/public/voice-samples", import.meta.url)),
  });
  process.exitCode = codigo;
}

// Replace the key with `***` before reporting any failure message.
await main().catch((erro: unknown) => {
  process.stderr.write(`${semAsChaves(erro instanceof Error ? (erro.stack ?? erro.message) : String(erro))}\n`);
  process.exitCode = 1;
});
