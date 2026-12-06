/**
 * Contract for a service measured by the benchmark. Use one file per service in this directory with
 * a source and date in the header. Discovery expects each service `.ts` file to `default`-export a
 * `ServicoMedido`, excluding this contract and tests.
 */
import type { Entrega, Linha } from "../linhas";
import type { Relogio } from "../tempo-real";

export interface Preco {
  /** US$ per minute of audio sent. Use zero for VPS-local services, where the cost is CPU time. */
  usdPorMinuto: number;
  /**
   * Worst-case cost per minute of audio for the cap when a service charges for more than audio,
   * such as the entire session. Fall back to `usdPorMinuto` when absent.
   */
  tetoUsdPorMinuto?: number;
  fonte: string;
  conferidoEm: string;
}

export interface EventosDaSessao {
  /**
   * Partial transcript. `texto` can be empty if the service only signals that new text is
   * available.
   */
  parcial(texto: string, instanteMs: number): void;
  /** A final segment the service will no longer revise. A phrase may contain several. */
  final(texto: string, instanteMs: number): void;
  erro(erro: Error): void;
}

export interface SessaoDoServico {
  /** A 20 ms chunk at the delivery sample rate. */
  enviar(pcm16: Buffer): void;
  /**
   * Close the session and return the cost reported by the service, or null to estimate it from
   * pricing.
   */
  fechar(): Promise<{ custoUsd: number | null }>;
}

export interface ServicoMedido {
  id: string;
  rotulo: string;
  modelo: string;
  preco: Preco;
  /**
   * Describe how the service receives each line. If null, skip that line and state it in the table.
   */
  entrega(linha: Linha): Entrega | null;
  /**
   * Return null if available, or explain what is missing, such as a key or executable. The table
   * marks it as not measured.
   */
  indisponivel(): string | null;
  /** Load expensive resources once, such as a local model. */
  preparar?(): Promise<void>;
  encerrar?(): Promise<void>;
  abrir(config: { idioma: string; vocabulario: readonly string[] }, linha: Linha, eventos: EventosDaSessao, relogio: Relogio): Promise<SessaoDoServico>;
}

export function ehServicoMedido(valor: unknown): valor is ServicoMedido {
  const v = valor as Partial<ServicoMedido> | null;
  return !!v && typeof v.id === "string" && typeof v.abrir === "function" && typeof v.entrega === "function" && typeof v.indisponivel === "function";
}
