// New organization form (R8, slice 7d) describes its starting settings before creation.
import { describe, expect, it } from "vitest";
import en from "../../../i18n/en/installation";
import es from "../../../i18n/es/installation";
import ptBR from "../../../i18n/pt-BR/installation";
import { bornWithText } from "./born-with";

const money = (cents: number): string => `US$ ${(cents / 100).toFixed(2)}`;

describe("Default settings for a new organization", () => {
  it("Without saved defaults, shows no limit and outbound calls disabled", () => {
    const factory = { maxTrunks: null, maxAgents: null, monthlySpendCapCents: null, outboundAllowed: false };
    expect(bornWithText(factory, ptBR.organizations, money)).toBe("Ela nasce com: linhas telefônicas sem limite, agentes sem limite, sem teto de gasto, saída travada.");
    expect(bornWithText(factory, en.organizations, money)).toBe("It starts with: no limit on phone lines, no limit on agents, no spending cap, outbound locked.");
    expect(bornWithText(factory, es.organizations, money)).toBe("Nace con: líneas telefónicas sin límite, agentes sin límite, sin tope de gasto, salida bloqueada.");
  });

  it("Shows all four saved defaults and treats a ceiling of 0 as a ceiling", () => {
    expect(bornWithText({ maxTrunks: 2, maxAgents: 0, monthlySpendCapCents: 0, outboundAllowed: true }, ptBR.organizations, money)).toBe(
      "Ela nasce com: até 2 linhas telefônicas, até 0 agentes, teto de US$ 0.00 por mês, saída a critério dela.",
    );
  });

  it("1 is singular in the three languages", () => {
    const one = { maxTrunks: 1, maxAgents: 1, monthlySpendCapCents: null, outboundAllowed: false };
    expect(bornWithText(one, ptBR.organizations, money)).toBe("Ela nasce com: até 1 linha telefônica, até 1 agente, sem teto de gasto, saída travada.");
    expect(bornWithText(one, en.organizations, money)).toBe("It starts with: up to 1 phone line, up to 1 agent, no spending cap, outbound locked.");
    expect(bornWithText(one, es.organizations, money)).toBe("Nace con: hasta 1 línea telefónica, hasta 1 agente, sin tope de gasto, salida bloqueada.");
  });
});
