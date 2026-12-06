/**
 * Shared helpers for Deepgram, AssemblyAI, and Soniox. Open a WebSocket with the key in a header,
 * validate responses with zod, enforce a close deadline, and redact the key from errors, logs, and
 * reports. The benchmark uses its own `BANCADA_*_API_KEY` credentials supplied via the Paperclip
 * vault. Skip a service without its key and report it as not measured. Service discovery ignores
 * this helper because its filename starts with an underscore.
 */
import { ws, type RawData, type WebSocket, type z } from "../dependencias";

export const PRAZO_DE_ABERTURA_MS = 10_000;
export const PRAZO_DE_FECHAMENTO_MS = 10_000;

/** Factory configuration for an external service. Tests replace the endpoint and key. */
export interface OpcoesDoExterno {
  /** Service endpoint. Tests point at a stub server. */
  url?: string;
  /** Read the key on demand from the benchmark environment by default. */
  chave?: () => string | undefined;
}

export function leitorDaChave(variavel: string, opcoes: OpcoesDoExterno): () => string | undefined {
  return opcoes.chave ?? (() => process.env[variavel] || undefined);
}

export function motivoSemChave(variavel: string): string {
  return `API key missing (${variavel})`;
}

/** Replace the key value with `***` in text that can reach displayed or saved results. */
export function semChave(texto: string, chave: string | undefined): string {
  return chave ? texto.split(chave).join("***") : texto;
}

/** Prefix the error with the service name and redact the key. */
export function erroDoServico(servico: string, texto: string, chave: string | undefined): Error {
  return new Error(semChave(`${servico}: ${texto}`, chave));
}

/** Open the connection and reject on timeout with the reason and the key redacted. */
export function abrirSocket(servico: string, url: string, cabecalhos: Record<string, string>, chave: string | undefined): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new ws.WebSocket(url, { headers: cabecalhos });
    const prazo = setTimeout(() => {
      socket.terminate();
      reject(erroDoServico(servico, `connection timed out after ${PRAZO_DE_ABERTURA_MS} ms`, chave));
    }, PRAZO_DE_ABERTURA_MS);
    socket.once("open", () => {
      clearTimeout(prazo);
      resolve(socket);
    });
    socket.once("unexpected-response", (_pedido, resposta) => {
      clearTimeout(prazo);
      socket.terminate();
      reject(erroDoServico(servico, `refused the connection (HTTP ${resposta.statusCode ?? "?"})`, chave));
    });
    socket.once("error", (erro) => {
      clearTimeout(prazo);
      reject(erroDoServico(servico, `connection failed (${erro.message})`, chave));
    });
  });
}

/**
 * Resolve when the connection closes or forcibly close it at the deadline. This helper never
 * rejects.
 */
export function esperarFechamento(socket: WebSocket, prazoMs = PRAZO_DE_FECHAMENTO_MS): Promise<void> {
  if (socket.readyState === ws.WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const prazo = setTimeout(() => {
      socket.terminate();
      resolve();
    }, prazoMs);
    socket.once("close", () => {
      clearTimeout(prazo);
      resolve();
    });
  });
}

/**
 * Parse a text message against its schema. On validation failure, report the field path and omit
 * the payload because it can contain transcribed speech.
 */
export function lerMensagem<T>(servico: string, esquema: z.ZodType<T>, dado: RawData, binario: boolean): T {
  if (binario) throw new Error(`${servico}: sent an unexpected binary message`);
  let json: unknown;
  try {
    json = JSON.parse(dado.toString());
  } catch {
    throw new Error(`${servico}: sent a message that is not JSON`);
  }
  const lido = esquema.safeParse(json);
  if (!lido.success) throw new Error(`${servico}: response does not match the schema (${camposComProblema(lido.error.issues)})`);
  return lido.data;
}

interface Problema {
  path: PropertyKey[];
  code?: string;
  errors?: Problema[][];
}

/**
 * Report invalid field paths. For a union, zod only reports that no option matched at the root. Use
 * the branch with the fewest issues and take the first in a tie.
 */
export function camposComProblema(problemas: readonly Problema[], prefixo: PropertyKey[] = []): string {
  return problemas
    .map((p) => {
      const caminho = [...prefixo, ...p.path];
      if (p.code === "invalid_union" && p.errors && p.errors.length > 0) {
        const perto = p.errors.reduce((melhor, opcao) => (opcao.length < melhor.length ? opcao : melhor));
        return camposComProblema(perto, caminho);
      }
      return caminho.map(String).join(".") || "(root)";
    })
    .join(", ");
}

export function aberto(socket: WebSocket): boolean {
  return socket.readyState === ws.WebSocket.OPEN;
}
