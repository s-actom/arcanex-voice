/**
 * Enforce the benchmark’s spend cap before each phrase. If the worst-case estimate exceeds the
 * available budget, stop before spending and report where. Concurrent requests (3 calls to Jev)
 * must reserve the estimate before sending, or all can check against the same available budget.
 * Count the reservation as spend until the actual cost is known. If actual cost exceeds the
 * estimate, the worst-case assumption is invalid. Record the overage in `excesso`, deny new
 * reservations, and report it when the run stops.
 */
export interface Reserva {
  /** Replace the reserved estimate with the actual cost. Closing twice does not charge again. */
  fechar(realUsd: number): void;
}

export class Orcamento {
  private gastoUsd = 0;
  private reservadoUsd = 0;
  private excessoUsd = 0;
  private readonly porServicoUsd = new Map<string, number>();

  constructor(readonly tetoUsd: number) {
    if (!(tetoUsd >= 0)) throw new RangeError(`invalid budget of ${tetoUsd}. Use a nonnegative amount.`);
  }

  /** The amount spent so far, excluding open reservations. */
  get gasto(): number {
    return this.gastoUsd;
  }

  /** Quanto o custo real passou do pior caso reservado, somado sobre as reservas que passaram. */
  get excesso(): number {
    return this.excessoUsd;
  }

  /** Return whether `estimativaUsd` fits under the cap, including outstanding reservations. */
  cabe(estimativaUsd: number): boolean {
    return this.gastoUsd + this.reservadoUsd + estimativaUsd <= this.tetoUsd;
  }

  /**
   * Reserve `estimativaUsd` if it fits and earlier costs stayed within their reservations. Return
   * null without changing the budget otherwise.
   */
  reservar(estimativaUsd: number, servico?: string): Reserva | null {
    if (this.excessoUsd > 0 || !this.cabe(estimativaUsd)) return null;
    this.reservadoUsd += estimativaUsd;
    let aberta = true;
    return {
      fechar: (realUsd) => {
        if (!aberta) return;
        aberta = false;
        this.reservadoUsd -= estimativaUsd;
        if (realUsd > estimativaUsd) this.excessoUsd += realUsd - estimativaUsd;
        this.somar(realUsd, servico);
      },
    };
  }

  /** Add actual spend and track it by service if `servico` is provided. */
  somar(valorUsd: number, servico?: string): void {
    this.gastoUsd += valorUsd;
    if (servico !== undefined) this.porServicoUsd.set(servico, (this.porServicoUsd.get(servico) ?? 0) + valorUsd);
  }

  /**
   * Explain a denied reservation so the run can report where it stopped and by how much it went
   * over the budget.
   */
  motivoDaParada(): string {
    if (this.excessoUsd > 0) return `stopped because actual cost exceeded the worst-case reservation by US$ ${this.excessoUsd.toFixed(8)} (US$ ${this.gastoUsd.toFixed(4)} spent)`;
    return `stopped at the budget cap (US$ ${this.gastoUsd.toFixed(4)} spent)`;
  }

  /** Per-service costs in the order each service first incurred a charge. */
  porServico(): [string, number][] {
    return [...this.porServicoUsd];
  }
}
