// Organization overview row: show "pedem atenção" only for an available action. Engine color reflects Health
// rather than key status. "Nenhuma linha" checks all three counts (R8, slice 6b).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ptBR from "../../../../i18n/pt-BR/installation";
import { LocaleProvider } from "../../../../i18n/provider";
import { OverviewRow, type OverviewRowView } from "./row";

const base: OverviewRowView = {
  id: "org-1",
  name: "Clínica Norte",
  suspendedAt: null,
  calls: { count: 3 },
  cost: { cents: 120, unmeasuredCount: 0, estimatedCount: 0 },
  spendCapCents: null,
  trunk: { connected: 1, attention: 0, down: 0, check: { status: "ok" } },
  engine: { state: "own_key", check: { status: "ok" } },
  queue: { late: 0, failedLast24h: 0 },
};

const render = (row: OverviewRowView): string => renderToStaticMarkup(createElement(LocaleProvider, { locale: "pt-BR", children: createElement(OverviewRow, { row, t: ptBR.overview }) }));

/** The badge class that wraps the text. `Badge` expresses tone only through its color class. */
const badgeClassOf = (html: string, text: string): string => {
  const match = new RegExp(`<span class="([^"]*)">${text}</span>`).exec(html);
  expect(match, `badge with "${text}"`).not.toBeNull();
  return match![1]!;
};

describe("organization overview row", () => {
  it("shows the count only when lines need attention", () => {
    expect(render(base)).not.toContain("pedem atenção");
    const html = render({ ...base, trunk: { connected: 1, attention: 2, down: 0, check: { status: "warn" } } });
    expect(html).toContain("1 conectadas, 0 caídas, 2 pedem atenção");
  });

  it("uses the health warning tone when the engine key check is inconclusive", () => {
    const html = render({ ...base, engine: { state: "own_key", check: { status: "warn" } } });
    const cls = badgeClassOf(html, "Com chave própria");
    expect(cls).toContain("bg-warn-soft");
    expect(cls).not.toContain("bg-ok-soft");
  });

  it("counts a line that needs attention as a registered line", () => {
    const html = render({ ...base, trunk: { connected: 0, attention: 1, down: 0, check: { status: "warn" } } });
    expect(html).not.toContain("Nenhuma linha cadastrada");
    expect(html).toContain("0 conectadas, 0 caídas, 1 pedem atenção");
  });

  it("explains when line counts are unavailable because the voice process did not respond", () => {
    const html = render({ ...base, trunk: null });
    expect(html).toContain("O processo de voz não respondeu");
    expect(html).not.toContain("conectadas");
  });

  it("shows localized monthly spend and cap or marks the organization as uncapped", () => {
    expect(render(base)).toContain("Sem teto");
    const html = render({ ...base, spendCapCents: 5000 });
    expect(html).toContain("Teto do mês");
    expect(html).toMatch(/US\$\s?1,20 de US\$\s?50,00/);
    expect(html).not.toContain("Sem teto");
  });
});
