// A zero cost cap is "sem teto" in the voice session (#610, 3.5). Always show the field hint in all three
// languages. Highlight values that would save without a cap, including values that round down to zero.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../../../../i18n/en/agents";
import es from "../../../../i18n/es/agents";
import ptBR from "../../../../i18n/pt-BR/agents";
import { costCeilingCents, costCeilingIsNone, CostCeilingHint } from "./cost-ceiling";

const render = (value: string, t: typeof ptBR = ptBR): string => renderToStaticMarkup(createElement(CostCeilingHint, { t, value }));

describe("Per-call cost ceiling", () => {
  it("Sends the amount in cents with a comma or period, and sends zero when rounding yields zero", () => {
    expect(costCeilingCents("5.00")).toBe(500);
    expect(costCeilingCents("0,25")).toBe(25);
    expect(costCeilingCents("0,004")).toBe(0);
    expect(costCeilingCents("0.006")).toBe(1);
  });

  it("Zero, 0,00, and 0,004 leave the agent uncapped. 0,01 and 5 set a ceiling", () => {
    for (const value of ["0", "0,00", "0.004", "0,004"]) expect(costCeilingIsNone(value), value).toBe(true);
    for (const value of ["0,01", "0.006", "5.00"]) expect(costCeilingIsNone(value), value).toBe(false);
  });

  it("The hint explains that zero means no ceiling, even when a ceiling is set", () => {
    const html = render("5.00");
    expect(html).toContain("Zero é &quot;sem teto&quot;");
    expect(html).not.toContain(ptBR.costCeilingNone);
  });

  it("Highlights the warning for zero and values rounded to zero", () => {
    for (const value of ["0", "0,004"]) {
      const html = render(value);
      expect(html, value).toContain(`<strong class="block font-bold text-ink">${ptBR.costCeilingNone}</strong>`);
    }
  });

  it("The hint and warning are available in English and Spanish", () => {
    for (const t of [en, es] as (typeof ptBR)[]) {
      expect(t.costCeilingHint).toMatch(/0[.,]004/);
      expect(render("0", t)).toContain(t.costCeilingNone);
    }
    expect(en.costCeilingHint).toContain('"no ceiling"');
    expect(es.costCeilingHint).toContain('"sin tope"');
  });
});
