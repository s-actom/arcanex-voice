/**
 * Run an open Whisper model on the VPS CPU via faster-whisper (CTranslate2), without a key or any
 * audio leaving the VPS. `whisper_local.py` implements streaming buffering and runs in a separate
 * virtual environment outside the repository and product.
 *
 * Sources checked November 14, 2026:
 * - https://github.com/SYSTRAN/faster-whisper (MIT, `WhisperModel`, `initial_prompt`, built-in Silero VAD)
 * - https://huggingface.co/Systran/faster-whisper-small (MIT, converted openai/whisper-small weights)
 *
 * Configure the local worker with:
 *   BANCADA_PYTHON            Python from a virtual environment with `faster-whisper`
 *   BANCADA_WHISPER_MODELO    model size (`small` by default, `medium` to test the slower model)
 *   BANCADA_WHISPER_FEIXE     beam size for final text (default 5, partial beam size is 1)
 *
 * Vocabulary goes in `initial_prompt` as "Nomes e termos: ...". The benchmark reports VPS CPU use
 * without converting it to a monetary rate.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { EventosDaSessao, ServicoMedido } from "./tipos";

const AJUDANTE = fileURLToPath(new URL("./whisper_local.py", import.meta.url));

let processo: ChildProcessWithoutNullStreams | null = null;
let ouvinte: ((mensagem: { tipo: string; id?: string; texto?: string; mensagem?: string }) => void) | null = null;
let contador = 0;

function escrever(objeto: unknown): void {
  processo?.stdin.write(`${JSON.stringify(objeto)}\n`);
}

const servico: ServicoMedido = {
  id: "whisper-local",
  rotulo: "Whisper on VPS CPU (faster-whisper)",
  get modelo() {
    return `faster-whisper ${process.env.BANCADA_WHISPER_MODELO ?? "small"} int8, final beam size ${process.env.BANCADA_WHISPER_FEIXE ?? "5"}`;
  },
  preco: { usdPorMinuto: 0, fonte: "VPS CPU only", conferidoEm: "2026-11-14" },
  // Whisper accepts 16 kHz only. Upsample the 8 kHz narrowband signal to 16 kHz while preserving
  // the original telephone bandwidth.
  entrega: () => ({ taxaHz: 16000, mulaw: false }),
  indisponivel: () => (process.env.BANCADA_PYTHON ? null : "BANCADA_PYTHON is unset. Set it to the Python interpreter with faster-whisper."),

  async preparar() {
    const python = process.env.BANCADA_PYTHON ?? "";
    processo = spawn(python, [AJUDANTE], { stdio: ["pipe", "pipe", "pipe"] });
    processo.stderr.on("data", () => {}); // avisos do Hugging Face e do CTranslate2
    const linhas = createInterface({ input: processo.stdout });
    await new Promise<void>((resolve, reject) => {
      processo?.once("exit", (codigo) => reject(new Error(`whisper_local.py exited with code ${codigo}`)));
      linhas.on("line", (linha) => {
        const mensagem = JSON.parse(linha) as { tipo: string; id?: string; texto?: string; mensagem?: string };
        if (mensagem.tipo === "pronto") resolve();
        else if (mensagem.tipo === "erro") reject(new Error(mensagem.mensagem));
        else ouvinte?.(mensagem);
      });
    });
  },

  async encerrar() {
    processo?.stdin.end();
    processo = null;
  },

  async abrir(config, _linha, eventos: EventosDaSessao, relogio) {
    const id = `s${++contador}`;
    ouvinte = (m) => {
      if (m.id !== id) return;
      if (m.tipo === "parcial") eventos.parcial(m.texto ?? "", relogio.agora());
      else if (m.tipo === "final") eventos.final(m.texto ?? "", relogio.agora());
      else if (m.tipo === "erro") eventos.erro(new Error(m.mensagem));
    };
    escrever({ tipo: "inicio", id, idioma: config.idioma.split("-")[0], vocabulario: config.vocabulario });
    return {
      enviar: (pcm16) => escrever({ tipo: "audio", id, b64: pcm16.toString("base64") }),
      fechar: async () => {
        escrever({ tipo: "fim", id });
        ouvinte = null;
        return { custoUsd: 0 };
      },
    };
  },
};

export default servico;
