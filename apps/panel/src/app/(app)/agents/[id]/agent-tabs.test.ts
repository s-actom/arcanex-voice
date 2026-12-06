// Agent tabs (design 2026-11-26, slice 1): URL, keyboard controls, hidden field's tab, and unsaved change
// notice.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../../../../i18n/en/agents";
import es from "../../../../i18n/es/agents";
import ptBR from "../../../../i18n/pt-BR/agents";
import { TabPanel, Tabs, tabKeyTarget } from "../../../../ui/kit";
import { AGENT_TABS, agentTabs, changedTabs, DRAFT_TAB, FORM_TABS, hiddenTabOf, parseAgentTab } from "./agent-tabs";

describe("Tab URL (?aba=)", () => {
  it("Opens Agent when the tab is missing, empty, or unknown", () => {
    expect(parseAgentTab(null, false)).toBe("agente");
    expect(parseAgentTab(undefined, false)).toBe("agente");
    expect(parseAgentTab("", false)).toBe("agente");
    expect(parseAgentTab("pipeline", false)).toBe("agente");
    expect(parseAgentTab("Depois", false)).toBe("agente");
  });

  it("Opens each tab by name", () => {
    for (const tab of AGENT_TABS) expect(parseAgentTab(tab, false)).toBe(tab);
  });

  it("A new agent has no Tests tab, so ?aba=testes opens Agent", () => {
    expect(agentTabs(true)).toEqual(["agente", "ferramentas", "depois", "avancado"]);
    expect(parseAgentTab("testes", true)).toBe("agente");
    expect(parseAgentTab("avancado", true)).toBe("avancado");
  });

  it("The 1 slice omits Calls and shows the footer only on the four form tabs", () => {
    expect(AGENT_TABS).toEqual(["agente", "ferramentas", "depois", "testes", "avancado"]);
    expect(FORM_TABS).toEqual(["agente", "ferramentas", "depois", "avancado"]);
  });
});

describe("Tab keyboard controls (ARIA, automatic activation)", () => {
  it("Arrow keys wrap, and Home and End go to the ends", () => {
    expect(tabKeyTarget("ArrowRight", 0, 5)).toBe(1);
    expect(tabKeyTarget("ArrowRight", 4, 5)).toBe(0);
    expect(tabKeyTarget("ArrowLeft", 0, 5)).toBe(4);
    expect(tabKeyTarget("ArrowLeft", 3, 5)).toBe(2);
    expect(tabKeyTarget("Home", 3, 5)).toBe(0);
    expect(tabKeyTarget("End", 1, 5)).toBe(4);
  });

  it("Other keys leave the active tab unchanged", () => {
    expect(tabKeyTarget("Enter", 1, 5)).toBeNull();
    expect(tabKeyTarget("ArrowDown", 1, 5)).toBeNull();
    expect(tabKeyTarget("Tab", 1, 5)).toBeNull();
    expect(tabKeyTarget("ArrowRight", 0, 0)).toBeNull();
  });
});

describe("a lista e o painel das abas", () => {
  const items = [
    { id: "agente", label: "Agente" },
    { id: "avancado", label: "Avançado" },
  ];
  const html = renderToStaticMarkup(createElement(Tabs, { label: "Configuração de Recepção", base: "agent", items, active: "avancado", onSelect: () => undefined }));

  it("The tablist is named, and only the active tab is in the tab order", () => {
    expect(html).toContain('role="tablist" aria-label="Configuração de Recepção"');
    expect(html).toContain('role="tab" id="agent-tab-agente" aria-selected="false" aria-controls="agent-panel-agente" tabindex="-1"');
    expect(html).toContain('role="tab" id="agent-tab-avancado" aria-selected="true" aria-controls="agent-panel-avancado" tabindex="0"');
  });

  it("The active tab uses a line in the text color and avoids copper", () => {
    expect(html).toContain("aria-selected:border-ink");
    expect(html).not.toMatch(/accent/);
  });

  it("An inactive panel stays mounted and hidden without the grid that would display it", () => {
    const closed = renderToStaticMarkup(createElement(TabPanel, { base: "agent", id: "depois", active: false, children: createElement("input", { name: "x" }) }));
    expect(closed).toContain('role="tabpanel" id="agent-panel-depois" aria-labelledby="agent-tab-depois" data-tab="depois" tabindex="0" hidden=""');
    expect(closed).toContain('name="x"');
    expect(closed).not.toContain("grid");
    const open = renderToStaticMarkup(createElement(TabPanel, { base: "agent", id: "depois", active: true, children: "x" }));
    expect(open).not.toContain("hidden");
    expect(open).toContain('class="grid gap-6"');
  });
});

describe("the tab for the invalid field", () => {
  const fieldIn = (panel: { hidden: boolean; dataset: { tab?: string } } | null): Element => ({ closest: () => panel }) as unknown as Element;

  it("a field in a closed tab returns its tab", () => {
    expect(hiddenTabOf(fieldIn({ hidden: true, dataset: { tab: "avancado" } }))).toBe("avancado");
    expect(hiddenTabOf(fieldIn({ hidden: true, dataset: { tab: "agente" } }))).toBe("agente");
  });

  it("Leaves the tab unchanged when the field is visible, outside the tabs, or on an unknown tab", () => {
    expect(hiddenTabOf(fieldIn({ hidden: false, dataset: { tab: "avancado" } }))).toBeNull();
    expect(hiddenTabOf(fieldIn(null))).toBeNull();
    expect(hiddenTabOf(null)).toBeNull();
    expect(hiddenTabOf(fieldIn({ hidden: true, dataset: { tab: "ligacoes" } }))).toBeNull();
  });
});

describe("Tabs with unsaved changes", () => {
  const saved = { name: "Recepção", maxMinutes: "10", tools: ["create_task"], dropFollowUp: "off" };
  const tabOf = { name: "agente", maxMinutes: "avancado", tools: "ferramentas", dropFollowUp: "depois" } as const;

  it("Returns no tabs when nothing changed", () => {
    expect(changedTabs({ ...saved, tools: ["create_task"] }, saved, tabOf)).toEqual([]);
  });

  it("Returns changed tabs in tab order", () => {
    expect(changedTabs({ ...saved, maxMinutes: "12", name: "Outra" }, saved, tabOf)).toEqual(["agente", "avancado"]);
    expect(changedTabs({ ...saved, tools: [] }, saved, tabOf)).toEqual(["ferramentas"]);
    expect(changedTabs({ ...saved, dropFollowUp: "task" }, saved, tabOf)).toEqual(["depois"]);
  });

  it("4.1 maps language to Identity, limits to Advanced, and follow-up tasks to After", () => {
    expect(DRAFT_TAB.language).toBe("agente");
    expect(DRAFT_TAB.vocabulary).toBe("agente");
    expect(DRAFT_TAB.costCeiling).toBe("avancado");
    expect(DRAFT_TAB.callerIdleGuard).toBe("avancado");
    expect(DRAFT_TAB.handoffTargets).toBe("ferramentas");
    expect(DRAFT_TAB.analystId).toBe("ferramentas");
    expect(DRAFT_TAB.followUpOwner).toBe("depois");
  });
});

describe("Tab names in all three languages", () => {
  it("Every tab has a name in pt-BR, en, and es", () => {
    for (const dict of [ptBR, en, es]) for (const tab of AGENT_TABS) expect(dict.tabs[tab].length).toBeGreaterThan(0);
    expect(en.tabs.depois).toBe("After the call");
    expect(es.tabs.avancado).toBe("Avanzado");
  });
});
