// Agent page tabs (docs/specs/2026-11-26-construtor-de-agentes-abas.md, section 4, slice 1). The URL selects
// the tab (`?aba=`), and the four form tabs share one `<form>`. The Calls tab is hidden until slice 5.

export const AGENT_TABS = ["agente", "ferramentas", "depois", "testes", "avancado"] as const;
export type AgentTab = (typeof AGENT_TABS)[number];

/** These tabs require a saved agent because their reads use its ID. */
const SAVED_ONLY: readonly AgentTab[] = ["testes"];

/** These tabs share the form and show its Save footer. */
export const FORM_TABS: readonly AgentTab[] = ["agente", "ferramentas", "depois", "avancado"];

export const agentTabs = (isNew: boolean): readonly AgentTab[] => (isNew ? AGENT_TABS.filter((tab) => !SAVED_ONLY.includes(tab)) : AGENT_TABS);

/** Select the tab from the URL. If `aba` is missing, unrecognized, or unavailable for a new agent, open Agent. */
export const parseAgentTab = (value: string | null | undefined, isNew: boolean): AgentTab => agentTabs(isNew).find((tab) => tab === value) ?? "agente";

/** Maps each draft field to a tab (table 4.1, slice 1). */
export const DRAFT_TAB = {
  name: "agente",
  roleLabel: "agente",
  enabled: "agente",
  language: "agente",
  greeting: "agente",
  instructions: "agente",
  vocabulary: "agente",
  engine: "agente",
  voiceId: "agente",
  listeningEnvironment: "agente",
  // Pipeline (slice 6b) stays with Engine on the Agent tab until slice 2 separates Listening, Brain, and
  // Voice.
  pipelineOn: "agente",
  pieces: "agente",
  // "Cérebros deste agente" stays on the Agent tab in slice 1. The call analysis choice moves to another tab
  // in slice 2.
  analysis: "agente",
  tools: "ferramentas",
  transferTo: "ferramentas",
  transferReturns: "ferramentas",
  handoffTargets: "ferramentas",
  analystId: "ferramentas",
  followUpOwner: "depois",
  dropFollowUp: "depois",
  dropFollowUpMessage: "depois",
  maxMinutes: "avancado",
  costCeiling: "avancado",
  callerIdleGuard: "avancado",
} as const satisfies Record<string, AgentTab>;

/** Tabs with unsaved edits, in tab order. `tabOf` identifies each field's tab. */
export function changedTabs<D extends object>(draft: D, saved: D, tabOf: Record<keyof D, AgentTab>): AgentTab[] {
  const keys = Object.keys(tabOf) as (keyof D)[];
  const changed = new Set(keys.filter((key) => JSON.stringify(draft[key]) !== JSON.stringify(saved[key])).map((key) => tabOf[key]));
  return AGENT_TABS.filter((tab) => changed.has(tab));
}

/** Return the `tabpanel` that hides the field, or `null` if the field is visible. */
export function hiddenTabOf(field: Element | null): AgentTab | null {
  const panel = field?.closest<HTMLElement>('[role="tabpanel"]');
  if (!panel?.hidden) return null;
  return AGENT_TABS.find((tab) => tab === panel.dataset.tab) ?? null;
}
