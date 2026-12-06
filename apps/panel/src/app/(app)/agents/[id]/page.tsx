"use client";

import { CALLER_MESSAGE_ORG_PER_DAY, CALLER_MESSAGE_ORG_PER_HOUR, DROP_FOLLOW_UP_MESSAGE_MAX, dropFollowUpDefaultMessage } from "@deskvoice/core/drop-follow-up";
import { ArrowLeft, Trash } from "@phosphor-icons/react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { use, useEffect, useRef, useState } from "react";
import en from "../../../../i18n/en/agents";
import enCommon from "../../../../i18n/en/common";
import es from "../../../../i18n/es/agents";
import esCommon from "../../../../i18n/es/common";
import { DEFAULT_LOCALE, fill } from "../../../../i18n/locales";
import ptBR from "../../../../i18n/pt-BR/agents";
import ptBRCommon from "../../../../i18n/pt-BR/common";
import enMcp from "../../../../i18n/en/mcp";
import esMcp from "../../../../i18n/es/mcp";
import ptBRMcp from "../../../../i18n/pt-BR/mcp";
import { useDict } from "../../../../i18n/provider";
import { api, useApi } from "../../../../ui/api";
import { ActionStatus, ReadOnlyNotice, useAction, useErrorText } from "../../../../ui/errors";
import { formatPhone } from "../../../../ui/format";
import { Button, Field, Notice, Panel, Select, Skeleton, Switch, TabPanel, Tabs, TextArea, TextInput } from "../../../../ui/kit";
import { useCanConfigure } from "../../../../ui/me";
import { proposedLanguage } from "../../../../ui/proposed-language";
import { GUIDED_ENGINES } from "../../settings/analysts/rules";
import type { Agent, Analyst, DropFollowUp, Engine, ListeningEnvironment, McpServer, Me, Person, Setting, ToolInfo } from "../../../../ui/types";
import { readVocabulary, vocabularyCountText, vocabularyErrorText } from "../../../../ui/vocabulary";
import { agentTabs, changedTabs, DRAFT_TAB, FORM_TABS, hiddenTabOf, parseAgentTab, type AgentTab } from "./agent-tabs";
import { analysisPatch, toAnalysisDraft, type AnalysisDraft } from "./analysis-choice";
import { AgentBrains } from "./brains";
import { costCeilingCents, CostCeilingHint } from "./cost-ceiling";
import { EngineField, newAgentEngine } from "./engine-field";
import { draftAfterSave, PipelineBlock, usePipelineData } from "./pipeline-block";
import { NO_PIECES, pipelineMissing, piecesOf, pipelineToSave, shownPieces, type PipelinePieces } from "./pipeline-pieces";
import { AgentTestsTab } from "./tests/tests-tab";
import { PIPELINE_BLOCK_ID, VoiceField } from "./voice-field";

/** The agent returned by API includes its call analysis choice (R4, slice 5). Null inherits the organization setting. */
type AgentWithBrain = Agent & { analysisBrain?: unknown; pipeline?: unknown };

interface Draft {
  name: string;
  roleLabel: string;
  greeting: string;
  instructions: string;
  engine: string;
  voiceId: string;
  language: string;
  tools: string[];
  transferTo: string;
  /** Return to the agent when nobody answers a transfer. Enabled by default. */
  transferReturns: boolean;
  /** The "ainda está aí?" when the caller goes quiet (decision B). Enabled by default. */
  callerIdleGuard: boolean;
  maxMinutes: string;
  costCeiling: string;
  enabled: boolean;
  /** An empty value assigns the agent's follow-up tasks to the team. */
  followUpOwner: string;
  listeningEnvironment: ListeningEnvironment;
  /** One term per line. An empty field saves `[]`. */
  vocabulary: string;
  /** Allowed call handoff targets. Empty by default. */
  handoffTargets: string[];
  /** What to do when a call drops. */
  dropFollowUp: DropFollowUp;
  /** The caller-facing WhatsApp message. Empty uses the default. */
  dropFollowUpMessage: string;
  /** Live analyst. Empty means "Nenhum", the default. */
  analystId: string;
  /** Post-call analysis choice. New agents inherit the organization setting. */
  analysis: AnalysisDraft;
  /** With Pipeline selected (slice 6b), save writes `pieces` to `agents.pipeline` and keeps `engine`. */
  pipelineOn: boolean;
  /** Pipeline components stay in the draft while another engine is selected. */
  pieces: PipelinePieces;
}

const BLANK: Draft = { name: "", roleLabel: "", greeting: "", instructions: "", engine: "", voiceId: "", language: DEFAULT_LOCALE, tools: [], transferTo: "", transferReturns: true, callerIdleGuard: true, maxMinutes: "10", costCeiling: "5.00", enabled: true, followUpOwner: "", listeningEnvironment: "normal", vocabulary: "", handoffTargets: [], dropFollowUp: "off", dropFollowUpMessage: "", analystId: "", analysis: { kind: "organization" }, pipelineOn: false, pieces: NO_PIECES };

// Each draft field belongs to a tab. A new field without a tab fails type checking.
const DRAFT_TABS: Record<keyof Draft, AgentTab> = DRAFT_TAB;

const VOCABULARY_FIELD_ID = "agent-vocabulary";
const TABS_BASE = "agent";

/** The "Quando a ligação cai" modes available in the panel. Other modes appear once their associated flow exists. */
const DROP_FOLLOW_UP_OFFERED: readonly DropFollowUp[] = ["off", "task", "whatsapp", "call_back"];

/** Engines whose sessions opened in Noisy mode on a real installation. The effect on noise was unmeasured. */
const NOISY_PROVEN_ENGINES: readonly string[] = ["openai-realtime", "gemini-live"];

const toDraft = (agent: AgentWithBrain): Draft => ({
  name: agent.name,
  roleLabel: agent.roleLabel ?? "",
  greeting: agent.greeting ?? "",
  instructions: agent.instructions,
  engine: agent.engine,
  voiceId: agent.voiceId ?? "",
  language: agent.language,
  tools: agent.tools,
  transferTo: formatPhone(agent.transferTo),
  transferReturns: agent.transferReturnsToAgent ?? true,
  callerIdleGuard: agent.callerIdleGuard ?? true,
  maxMinutes: String(Math.round(agent.maxCallSeconds / 60)),
  costCeiling: (agent.costCeilingCents / 100).toFixed(2),
  enabled: agent.enabled,
  followUpOwner: agent.followUpOwnerUserId ?? "",
  listeningEnvironment: agent.listeningEnvironment ?? "normal",
  vocabulary: (agent.vocabulary ?? []).join("\n"),
  handoffTargets: agent.agentHandoffTargets ?? [],
  dropFollowUp: agent.dropFollowUp ?? "off",
  dropFollowUpMessage: agent.dropFollowUpMessage ?? "",
  analystId: agent.analystId ?? "",
  analysis: toAnalysisDraft(agent.analysisBrain),
  pipelineOn: agent.pipeline !== null && agent.pipeline !== undefined,
  pieces: piecesOf(agent.pipeline),
});

/**
 * Keep the saved choice so the request sends `pipeline` only after changing it. An invalid saved value
 * initializes an empty component draft and remains in storage until the operator explicitly chooses.
 */
const storedChoice = (agent: AgentWithBrain): PipelinePieces | null => (agent.pipeline === null || agent.pipeline === undefined ? null : piecesOf(agent.pipeline));

export default function AgentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const isNew = id === "new";
  const t = useDict(ptBR, en, es);
  const common = useDict(ptBRCommon, enCommon, esCommon);
  const mcpText = useDict(ptBRMcp, enMcp, esMcp);
  const router = useRouter();
  // The URL selects the tab (`?aba=`) so it can be shared. Agent opens by default (section 4.2).
  const tab = parseAgentTab(useSearchParams().get("aba"), isNew);
  const errorText = useErrorText();
  const canConfigure = useCanConfigure();
  const agent = useApi<AgentWithBrain>(isNew ? null : `/agents/${id}`);
  const engines = useApi<Engine[]>("/engines");
  const tools = useApi<ToolInfo[]>("/tools");
  // MCP server tools enabled in Integrations. This list is available only to administrators.
  const mcpServers = useApi<McpServer[]>(canConfigure ? "/mcp-servers" : null);
  const owners = useApi<Person[]>("/follow-ups/owners");
  // Other agents in the organization for "Pode passar a ligação para". The list comes from the session
  // (`withOrg`).
  const team = useApi<Agent[]>("/agents");
  const analysts = useApi<Analyst[]>("/analysts");
  const defaultEngine = useApi<Setting<string>>(isNew ? "/settings/engine.default" : null);
  // Sending the caller a WhatsApp message requires a connector and trust in the displayed number.
  const whatsAppConnector = useApi<Setting<unknown>>("/settings/whatsapp.connector");
  const trustCaller = useApi<Setting<boolean>>("/settings/whatsapp.trust_caller_id");
  // Calling back requires outbound calls to be enabled (`outbound_policy.enabled`).
  const outboundPolicy = useApi<{ enabled: boolean }>("/outbound-policy");
  // The default message to the caller includes the organization's name.
  const me = useApi<Me>("/auth/me");
  const save = useAction();
  const remove = useAction();
  // New agents wait for `/auth/me` so the language defaults to the organization's (R8, slice 8a).
  const [draft, setDraft] = useState<Draft | null>(null);
  // The saved draft. The Tests tab identifies tabs with unsaved changes.
  const [savedDraft, setSavedDraft] = useState<Draft | null>(null);
  // Tests loads data the other tabs do not need, so mount it on its first opening.
  const [testsOpened, setTestsOpened] = useState(false);
  // Focus this field once its tab opens, such as an empty required field or invalid vocabulary.
  const pendingField = useRef<{ field: HTMLElement; report: boolean; scroll: boolean } | null>(null);
  const invalidSeen = useRef(false);
  const [confirming, setConfirming] = useState(false);
  // Server state. `agent.data` does not refresh after saving, so the draft warning uses the copy returned by
  // save.
  const [savedEnvironment, setSavedEnvironment] = useState<ListeningEnvironment>("normal");
  // Send the mode only when it changes. An agent already in `whatsapp` can save unrelated fields even after
  // its prerequisite is disabled.
  const [savedDropFollowUp, setSavedDropFollowUp] = useState<DropFollowUp>("off");
  // The saved call analysis choice. Send only changes.
  const [savedAnalysis, setSavedAnalysis] = useState<AnalysisDraft>({ kind: "organization" });
  // Send `acceptUnmeasured` only when the selected model has no price and its warning is visible.
  const [acceptUnmeasured, setAcceptUnmeasured] = useState(false);
  // The saved Pipeline components. Send `pipeline` only when the choice changes (slice 6b).
  const [savedPipeline, setSavedPipeline] = useState<PipelinePieces | null>(null);
  // The missing component to report when saving with Pipeline selected.
  const [pieceMissing, setPieceMissing] = useState<string>("");
  const pipelineData = usePipelineData(canConfigure, draft?.pieces.brain ?? "");
  const set = <K extends keyof Draft>(key: K, value: Draft[K]): void => setDraft((current) => (current ? { ...current, [key]: value } : current));

  useEffect(() => {
    if (agent.data) {
      setDraft(toDraft(agent.data));
      setSavedDraft(toDraft(agent.data));
      setSavedEnvironment(agent.data.listeningEnvironment ?? "normal");
      setSavedDropFollowUp(agent.data.dropFollowUp ?? "off");
      setSavedAnalysis(toAnalysisDraft(agent.data.analysisBrain));
      setSavedPipeline(storedChoice(agent.data));
    }
  }, [agent.data]);
  // Wait for GET /auth/me before choosing the initial language for a new agent.
  const meLoaded = me.data !== undefined || me.error !== undefined;
  const organizationLanguage = me.data?.organizationLanguage;
  useEffect(() => {
    if (isNew && meLoaded) setDraft((current) => current ?? { ...BLANK, language: proposedLanguage(organizationLanguage) });
  }, [isNew, meLoaded, organizationLanguage]);
  // A new agent uses the default engine or the first listed engine, excluding Pipeline.
  const fallbackEngine = newAgentEngine(defaultEngine.data?.value, engines.data);
  const hasDraft = draft !== null;
  useEffect(() => {
    if (isNew && fallbackEngine) setDraft((current) => (current && current.engine === "" ? { ...current, engine: fallbackEngine } : current));
  }, [isNew, fallbackEngine, hasDraft]);
  useEffect(() => {
    if (tab === "testes") setTestsOpened(true);
    const pending = pendingField.current;
    if (!pending) return;
    pendingField.current = null;
    if (pending.scroll) pending.field.scrollIntoView({ block: "start" });
    else pending.field.focus();
    if (pending.report && pending.field instanceof HTMLInputElement) pending.field.reportValidity();
  }, [tab]);
  const selectTab = (next: AgentTab): void => router.replace(`/agents/${id}?aba=${next}`, { scroll: false });
  /** Open the field's tab if closed, then focus the field or scroll to the block with `scroll`. */
  const reveal = (field: HTMLElement | null, report: boolean, scroll = false): void => {
    if (!field) return;
    const hidden = hiddenTabOf(field);
    if (hidden === null) {
      if (scroll) field.scrollIntoView({ block: "start" });
      else field.focus();
      return;
    }
    pendingField.current = { field, report, scroll };
    selectTab(hidden);
  };

  const back = (
    <Link href="/agents" className="inline-flex items-center gap-1.5 justify-self-start text-[0.93rem] font-bold text-muted hover:text-ink">
      <ArrowLeft size={16} weight="bold" aria-hidden />
      {t.back}
    </Link>
  );
  if (agent.error && !agent.data) {
    return (
      <>
        {back}
        <Notice tone="fail">{agent.error.code === "not_found" ? t.notFound : errorText(agent.error)}</Notice>
      </>
    );
  }
  if (!draft) return <Skeleton lines={5} />;

  // Omit this agent because it cannot hand off to itself.
  const others = team.data?.filter((candidate) => candidate.id !== id) ?? [];
  // Agents that can hand off here. Deleting this agent removes it from their lists.
  const handingOffHere = others.filter((other) => other.agentHandoffTargets?.includes(id));
  const engine = engines.data?.find((candidate) => candidate.id === draft.engine);
  const pipelineEngine = engines.data?.find((candidate) => candidate.assembled === true);
  const missing = pipelineEngine ? pipelineMissing(pipelineEngine, pipelineData) : "unknown";
  const pieces = shownPieces(draft.pieces, pipelineData, pipelineData.brainModels);
  const setPieces = (next: Partial<PipelinePieces>): void => {
    setPieceMissing("");
    setDraft((current) => (current ? { ...current, pieces: { ...current.pieces, ...next } } : current));
  };
  // Noisy mode was tested on OpenAI Realtime and Gemini Live. Hide the option for other engines unless the
  // agent already uses it, in which case retain the field with a warning so the saved setting remains
  // visible.
  const noisyProven = NOISY_PROVEN_ENGINES.includes(draft.engine);
  // "Voltar para Normal" changes only the draft. The agent continues using Noisy mode until saved.
  const backToNormalPending = savedEnvironment === "noisy" && draft.listeningEnvironment === "normal";
  // Reason messaging via WhatsApp is unavailable, in route order. `undefined` means loading.
  const whatsAppBlock: "not_connected" | "not_trusted" | null | undefined =
    whatsAppConnector.data === undefined || trustCaller.data === undefined
      ? undefined
      : whatsAppConnector.data.value === null
        ? "not_connected"
        : trustCaller.data.value !== true
          ? "not_trusted"
          : null;
  // With the `deskcomm` connector on the CRM contract (#330, slice 2), the message uses the CRM channel. The
  // option shows the channel's saved name or "o que o CRM escolher". `null` indicates another connector.
  const crmChannel = ((): { label: string | null } | null => {
    const value = whatsAppConnector.data?.value as { type?: unknown; crmUrl?: unknown; channelLabel?: unknown } | null | undefined;
    if (value?.type !== "deskcomm" || typeof value.crmUrl !== "string") return null;
    return { label: typeof value.channelLabel === "string" ? value.channelLabel : null };
  })();
  const messageOption = crmChannel === null ? t.dropFollowUpWhatsApp : crmChannel.label === null ? t.dropFollowUpCrmRule : fill(t.dropFollowUpCrm, { channel: crmChannel.label });
  // Why callback is unavailable, using the same check as the route. `undefined` while loading.
  const callBackBlock: "outbound_disabled" | null | undefined = outboundPolicy.data === undefined ? undefined : outboundPolicy.data.enabled ? null : "outbound_disabled";
  // Applies the API rule (`checkVocabulary`). On error, show it by the field and skip the request.
  const vocabulary = readVocabulary(draft.vocabulary);
  const vocabularyError = vocabulary.result.ok ? undefined : vocabularyErrorText(vocabulary.result.problem, t);
  const submit = (): Promise<boolean> => {
    if (!vocabulary.result.ok) {
      reveal(document.getElementById(VOCABULARY_FIELD_ID), false);
      return Promise.resolve(false);
    }
    const terms = vocabulary.result.terms;
    // With Pipeline selected, send components only if they changed. With another engine selected, send
    // `null` only if the agent previously used Pipeline.
    const toSave = pipelineToSave(draft.pipelineOn, draft.pieces, savedPipeline, pipelineData, pipelineData.brainModels);
    if ("missing" in toSave) {
      setPieceMissing(t.pipelineMissingPiece[toSave.missing]);
      reveal(document.getElementById(PIPELINE_BLOCK_ID), false, true);
      return Promise.resolve(false);
    }
    setPieceMissing("");
    return save.run(async () => {
      const body = {
        name: draft.name,
        roleLabel: draft.roleLabel,
        greeting: draft.greeting,
        instructions: draft.instructions,
        engine: draft.engine,
        voiceId: draft.voiceId,
        language: draft.language,
        tools: draft.tools,
        transferTo: draft.transferTo,
        transferReturnsToAgent: draft.transferReturns,
        callerIdleGuard: draft.callerIdleGuard,
        maxCallSeconds: Math.round(Number(draft.maxMinutes) * 60),
        costCeilingCents: costCeilingCents(draft.costCeiling),
        enabled: draft.enabled,
        followUpOwnerUserId: draft.followUpOwner === "" ? null : draft.followUpOwner,
        listeningEnvironment: draft.listeningEnvironment,
        vocabulary: terms,
        agentHandoffTargets: draft.handoffTargets,
        // Keep modes configured outside the panel and unchanged modes out of the save request. The route
        // checks the prerequisite only when the user selects `whatsapp`.
        ...(DROP_FOLLOW_UP_OFFERED.includes(draft.dropFollowUp) && (isNew || draft.dropFollowUp !== savedDropFollowUp) && { dropFollowUp: draft.dropFollowUp }),
        dropFollowUpMessage: draft.dropFollowUpMessage,
        analystId: draft.analystId === "" ? null : draft.analystId,
        ...analysisPatch(draft.analysis, savedAnalysis, acceptUnmeasured),
        ...("choice" in toSave && { pipeline: toSave.choice }),
      };
      const saved = await api<AgentWithBrain>(isNew ? "/agents" : `/agents/${id}`, { method: isNew ? "POST" : "PATCH", body });
      setSavedEnvironment(saved.listeningEnvironment ?? "normal");
      setSavedDropFollowUp(saved.dropFollowUp ?? "off");
      setSavedAnalysis(toAnalysisDraft(saved.analysisBrain));
      setSavedPipeline(storedChoice(saved));
      if (isNew) router.replace(`/agents/${saved.id}${tab === "agente" ? "" : `?aba=${tab}`}`);
      else {
        // A block voice selected with a non-Pipeline engine stays in the draft and keeps the tab marked as
        // unsaved (DESA-589, C3).
        setDraft(draftAfterSave(toDraft(saved), draft, pieces, savedPipeline));
        setSavedDraft(toDraft(saved));
      }
    });
  };

  const tabs = agentTabs(isNew).map((item) => ({ id: item, label: t.tabs[item] }));
  const firstUnsaved = savedDraft ? changedTabs(draft, savedDraft, DRAFT_TABS)[0] : undefined;
  return (
    <div className="grid gap-6">
      <header className="grid gap-3">
        {back}
        <h1 className="text-[1.75rem] leading-tight font-bold tracking-[-0.01em]">{isNew ? t.newTitle : draft.name || t.newTitle}</h1>
      </header>
      <ReadOnlyNotice />
      <Tabs label={fill(t.tabsLabel, { name: draft.name || t.newTitle })} base={TABS_BASE} items={tabs} active={tab} onSelect={(next) => selectTab(parseAgentTab(next, isNew))} />

      {/* The four form tabs share a <form>. Switching tabs preserves changes without saving. */}
      <form
        className="grid gap-6"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        // The browser blocks required fields in hidden tabs without a visible message because it cannot
        // focus them. Open the field's tab, focus it, and show its message. Use only the first invalid
        // field, as the browser would.
        onInvalidCapture={(event) => {
          if (invalidSeen.current) return;
          invalidSeen.current = true;
          setTimeout(() => {
            invalidSeen.current = false;
          }, 0);
          if (event.target instanceof HTMLElement && hiddenTabOf(event.target) !== null) reveal(event.target, true);
        }}
      >
        <fieldset disabled={!canConfigure} className="grid gap-6">
          <TabPanel base={TABS_BASE} id="agente" active={tab === "agente"}>
            <Panel title={t.identity}>
              <div className="grid gap-4 md:grid-cols-2">
                <Field label={t.name}>
                  <TextInput value={draft.name} onChange={(event) => set("name", event.target.value)} required maxLength={80} />
                </Field>
                <Field label={t.role} hint={t.roleHint}>
                  <TextInput value={draft.roleLabel} onChange={(event) => set("roleLabel", event.target.value)} maxLength={80} />
                </Field>
                {/* Language applies to all three components, from what the agent hears and says to the voice sample, so it belongs under Identity. */}
                <Field label={t.language}>
                  <TextInput mono value={draft.language} onChange={(event) => set("language", event.target.value)} required maxLength={20} />
                </Field>
              </div>
              <div className="mt-5 grid gap-1.5 border-t border-line pt-5">
                <Switch checked={draft.enabled} onChange={(next) => set("enabled", next)} label={t.enabledLabel} />
                <p className="text-[0.87rem] text-muted">{t.enabledHint}</p>
              </div>
            </Panel>

            <Panel title={t.conversation}>
              <div className="grid gap-4">
                <Field label={t.greeting} hint={t.greetingHint}>
                  <TextInput value={draft.greeting} onChange={(event) => set("greeting", event.target.value)} maxLength={1000} />
                </Field>
                <Field label={t.instructions} hint={t.instructionsHint}>
                  <TextArea value={draft.instructions} onChange={(event) => set("instructions", event.target.value)} rows={9} />
                </Field>
              </div>
            </Panel>

            <Panel title={t.vocabulary} description={t.vocabularyLead}>
              <div className="max-w-xl">
                <Field label={t.vocabularyField} hint={vocabularyCountText(vocabulary.count, t)} error={vocabularyError}>
                  <TextArea
                    id={VOCABULARY_FIELD_ID}
                    value={draft.vocabulary}
                    onChange={(event) => set("vocabulary", event.target.value)}
                    rows={6}
                    spellCheck={false}
                    aria-invalid={vocabularyError ? true : undefined}
                  />
                </Field>
              </div>
            </Panel>

            <Panel title={t.voice}>
              <div className="grid gap-4 md:grid-cols-2">
                <EngineField
                  t={t}
                  engines={engines.data}
                  value={draft.engine}
                  pipelineOn={draft.pipelineOn}
                  missing={missing}
                  onChange={(nextId) => {
                    const next = engines.data?.find((candidate) => candidate.id === nextId);
                    setPieceMissing("");
                    // Pipeline never goes in `engine` because API rejects it. Keep the previous engine.
                    set("pipelineOn", next?.assembled === true);
                    if (next?.assembled === true) return;
                    set("engine", nextId);
                    // A voice belongs to an engine. Changing engines resets the voice to the default.
                    if (!next?.voices.some((voice) => voice.id === draft.voiceId)) set("voiceId", "");
                  }}
                />
                {/* Pipeline uses the voice selected in its block instead of the engine voice. */}
                {draft.pipelineOn ? null : <VoiceField t={t} engine={engine} voiceId={draft.voiceId} language={draft.language} onChange={(next) => set("voiceId", next)} />}
              </div>
              {noisyProven || draft.listeningEnvironment === "noisy" ? (
                <div className="mt-4 max-w-md">
                  <Field label={t.listeningEnvironment} hint={t.listeningEnvironmentHint}>
                    <Select value={draft.listeningEnvironment} onChange={(event) => set("listeningEnvironment", event.target.value === "noisy" ? "noisy" : "normal")}>
                      <option value="normal">{t.listeningEnvironmentNormal}</option>
                      <option value="noisy">{t.listeningEnvironmentNoisy}</option>
                    </Select>
                  </Field>
                  {noisyProven ? null : (
                    <div className="mt-2">
                      <Notice tone="warn">
                        <p>{fill(t.listeningEnvironmentUnproven, { engine: engine?.label ?? draft.engine })}</p>
                        <div>
                          <Button type="button" onClick={() => set("listeningEnvironment", "normal")}>
                            {t.listeningEnvironmentBackToNormal}
                          </Button>
                        </div>
                      </Notice>
                    </div>
                  )}
                </div>
              ) : (
                // Keep the hint visible without the field, so operators on other engines learn that the mode
                // exists.
                <p className="mt-4 max-w-md text-[0.87rem] text-muted">{t.listeningEnvironmentOnlyProven}</p>
              )}
              {backToNormalPending ? (
                <div className="mt-2 max-w-md">
                  <Notice tone="warn">
                    <p>{t.listeningEnvironmentUnsaved}</p>
                  </Notice>
                </div>
              ) : null}
              {!draft.pipelineOn && engine && engine.requiresKey && !engine.keyConfigured ? (
                <div className="mt-4">
                  <Notice tone="warn">
                    <p>{t.engineNoKey}</p>
                    <Link href="/settings/ai" className="font-bold underline underline-offset-4">
                      {t.engineKeyLink}
                    </Link>
                  </Notice>
                </div>
              ) : null}
              {!draft.pipelineOn && engine && !engine.requiresKey ? <p className="mt-4 text-[0.87rem] text-muted">{t.engineSimulated}</p> : null}
            </Panel>

            {/* When Engine is set to Pipeline, save the components (slice 6b). */}
            {pipelineEngine ? (
              <PipelineBlock
                t={t}
                pipeline={pipelineEngine}
                canConfigure={canConfigure}
                agentId={isNew ? null : id}
                data={pipelineData}
                pieces={pieces}
                onPieces={setPieces}
                engineField={{
                  pipelineOn: draft.pipelineOn,
                  engineLabel: engine?.label ?? draft.engine,
                  saved: savedPipeline,
                  // Selects Pipeline through the same configuration check as the Engine field. Saving is
                  // separate.
                  onUsePipeline:
                    missing === null
                      ? () => {
                          setPieceMissing("");
                          set("pipelineOn", true);
                        }
                      : undefined,
                }}
              />
            ) : null}

            <AgentBrains
              agentId={isNew ? null : id}
              t={t}
              engineLabel={engine?.label ?? draft.engine}
              analysis={draft.analysis}
              onChange={(next, accept) => {
                set("analysis", next);
                setAcceptUnmeasured(accept);
              }}
              costCeilingCents={costCeilingCents(draft.costCeiling)}
              analyst={analysts.data?.find((candidate) => candidate.id === draft.analystId) ?? null}
              canConfigure={canConfigure}
            />
          </TabPanel>

          <TabPanel base={TABS_BASE} id="ferramentas" active={tab === "ferramentas"}>
            <Panel title={t.tools} description={t.toolsLead}>
              {tools.data?.length === 0 ? <p className="text-muted">{t.toolsEmpty}</p> : null}
              <ul className="grid gap-1">
                {tools.data?.map((tool) => {
                  const checked = draft.tools.includes(tool.name);
                  return (
                    <li key={tool.name}>
                      <label className="grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] gap-x-3 rounded-sm px-3 py-2.5 transition-colors duration-[120ms] hover:bg-sunken has-checked:bg-sunken">
                        <input
                          type="checkbox"
                          className="mt-1 size-4 accent-(--dv-accent)"
                          checked={checked}
                          onChange={() => set("tools", checked ? draft.tools.filter((name) => name !== tool.name) : [...draft.tools, tool.name])}
                        />
                        <span className="data font-medium">{tool.name}</span>
                        <span className="col-start-2 text-[0.87rem] text-muted">{tool.description}</span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            {/* Group tools by server and select none by default. Each agent chooses its own. */}
            {mcpServers.data?.map((server) => {
              const offered = server.tools.filter((tool) => tool.allowed && tool.supported);
              if (offered.length === 0) return null;
              return (
                <fieldset key={server.slug} className="mt-4 grid gap-1" data-testid={`agent-mcp-${server.slug}`}>
                  <legend className="mb-1 px-3 text-[0.87rem] font-bold text-muted">{fill(mcpText.agentGroup, { label: server.label })}</legend>
                  {offered.map((tool) => {
                    const name = `${server.slug}__${tool.name}`;
                    const checked = draft.tools.includes(name);
                    return (
                      <label
                        key={name}
                        className="grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] gap-x-3 rounded-sm px-3 py-2.5 transition-colors duration-[120ms] hover:bg-sunken has-checked:bg-sunken"
                      >
                        <input
                          type="checkbox"
                          className="mt-1 size-4 accent-(--dv-accent)"
                          checked={checked}
                          onChange={() => set("tools", checked ? draft.tools.filter((item) => item !== name) : [...draft.tools, name])}
                        />
                        <span className="data font-medium">{tool.name}</span>
                        <span className="col-start-2 text-[0.87rem] text-muted">{tool.description}</span>
                      </label>
                    );
                  })}
                </fieldset>
              );
            })}
            </Panel>

            <Panel title={t.transfer}>
              <Field label={t.transferTo} hint={t.transferHint}>
                <TextInput mono type="tel" value={draft.transferTo} onChange={(event) => set("transferTo", event.target.value)} />
              </Field>
              <div className="mt-4 grid gap-1">
                <Switch checked={draft.transferReturns} onChange={(next) => set("transferReturns", next)} label={t.transferReturns} />
                <p className="text-[0.87rem] text-muted">{t.transferReturnsHint}</p>
              </div>
            </Panel>
            <Panel title={t.handoff} description={t.handoffLead}>
              {team.data && others.length === 0 ? <p className="text-muted">{t.handoffEmpty}</p> : null}
              <ul className="grid gap-1" aria-label={t.handoff}>
                {others.map((other) => {
                  const checked = draft.handoffTargets.includes(other.id);
                  return (
                    <li key={other.id}>
                      <label className="grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] gap-x-3 rounded-sm px-3 py-2.5 transition-colors duration-[120ms] hover:bg-sunken has-checked:bg-sunken">
                        <input
                          type="checkbox"
                          className="mt-1 size-4 accent-(--dv-accent)"
                          checked={checked}
                          onChange={() => set("handoffTargets", checked ? draft.handoffTargets.filter((target) => target !== other.id) : [...draft.handoffTargets, other.id])}
                        />
                        <span className="font-medium">{other.name}</span>
                        {other.roleLabel ? <span className="col-start-2 text-[0.87rem] text-muted">{other.roleLabel}</span> : null}
                      </label>
                    </li>
                  );
                })}
              </ul>
              <ul className="mt-4 grid list-disc gap-1 pl-5 text-[0.87rem] text-muted">
                <li>{t.handoffWhen}</li>
                <li>{t.handoffLimits}</li>
                <li>{t.handoffMax}</li>
              </ul>
            </Panel>

            <Panel title={t.analyst} description={t.analystLead}>
              <Field label={t.analyst} hint={t.analystHint}>
                <Select value={draft.analystId} onChange={(event) => set("analystId", event.target.value)} className="max-w-sm">
                  <option value="">{t.analystNone}</option>
                  {analysts.data?.map((analyst) => (
                    <option key={analyst.id} value={analyst.id}>
                      {analyst.name}
                    </option>
                  ))}
                </Select>
              </Field>
              {/* An engine without `guide` (Gemini Live, design R6, section 3.3) supports analysis but cannot receive guidance. */}
              {draft.analystId !== "" && draft.engine !== "" && !GUIDED_ENGINES.includes(draft.engine) ? (
                <div className="mt-4 max-w-md">
                  <Notice tone="warn">
                    <p>{fill(t.analystEngineUnsupported, { engine: engine?.label ?? draft.engine })}</p>
                  </Notice>
                </div>
              ) : null}
              <Link href="/settings/analysts" className="mt-4 inline-block text-[0.87rem] font-bold text-muted underline-offset-4 hover:text-ink hover:underline">
                {t.analystLink}
              </Link>
            </Panel>
          </TabPanel>

          <TabPanel base={TABS_BASE} id="depois" active={tab === "depois"}>
            <Panel title={t.followUps} description={t.followUpsLead}>
              <Field label={t.followUpOwner} hint={t.followUpOwnerHint}>
                <Select value={draft.followUpOwner} onChange={(event) => set("followUpOwner", event.target.value)} className="max-w-sm">
                  <option value="">{t.followUpOwnerTeam}</option>
                  {owners.data?.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="mt-4">
                <Field label={t.dropFollowUp} hint={t.dropFollowUpDefinition}>
                  <Select
                    value={draft.dropFollowUp}
                    onChange={(event) => set("dropFollowUp", DROP_FOLLOW_UP_OFFERED.find((mode) => mode === event.target.value) ?? "off")}
                    className="max-w-sm"
                  >
                    <option value="off">{t.dropFollowUpOff}</option>
                    <option value="task">{t.dropFollowUpTask}</option>
                    {/* Disable this unavailable option and show the reason and where to fix it below. Keep it visible if already selected. */}
                    <option value="whatsapp" disabled={whatsAppBlock !== null && draft.dropFollowUp !== "whatsapp"}>
                      {whatsAppBlock ? `${messageOption} (${t.dropFollowUpWhatsAppUnavailable})` : messageOption}
                    </option>
                    <option value="call_back" disabled={callBackBlock !== null && draft.dropFollowUp !== "call_back"}>
                      {callBackBlock ? `${t.dropFollowUpCallBack} (${t.dropFollowUpWhatsAppUnavailable})` : t.dropFollowUpCallBack}
                    </option>
                    {DROP_FOLLOW_UP_OFFERED.includes(draft.dropFollowUp) ? null : (
                      <option value={draft.dropFollowUp} disabled>
                        {t.dropFollowUpOther}
                      </option>
                    )}
                  </Select>
                </Field>
              </div>
              {whatsAppBlock ? (
                // The reason and remedy for the disabled option. Show an alert only if the selected mode
                // became unavailable. In that case the message is skipped, and each dropped call creates a
                // follow-up task.
                draft.dropFollowUp === "whatsapp" ? (
                  <div className="mt-3 max-w-prose">
                    <Notice tone="fail">
                      <p>{whatsAppBlock === "not_connected" ? t.dropFollowUpNotConnected : t.dropFollowUpNotTrusted}</p>
                      <Link href={whatsAppBlock === "not_connected" ? "/settings/whatsapp" : "/settings/whatsapp#avancado"} className="font-bold underline-offset-4 hover:underline">
                        {t.dropFollowUpFixLink}
                      </Link>
                    </Notice>
                  </div>
                ) : (
                  <p className="mt-2 max-w-prose text-[0.87rem] text-muted">
                    {whatsAppBlock === "not_connected" ? t.dropFollowUpNotConnected : t.dropFollowUpNotTrusted}{" "}
                    <Link href={whatsAppBlock === "not_connected" ? "/settings/whatsapp" : "/settings/whatsapp#avancado"} className="font-bold text-ink underline-offset-4 hover:underline">
                      {t.dropFollowUpFixLink}
                    </Link>
                  </p>
                )
              ) : null}
              {callBackBlock ? (
                // As with WhatsApp, show the reason and remedy. Use an alert only when callback is already
                // selected.
                draft.dropFollowUp === "call_back" ? (
                  <div className="mt-3 max-w-prose">
                    <Notice tone="fail">
                      <p>{t.dropFollowUpOutboundDisabled}</p>
                      <Link href="/outbound" className="font-bold underline-offset-4 hover:underline">
                        {t.dropFollowUpOutboundLink}
                      </Link>
                    </Notice>
                  </div>
                ) : (
                  <p className="mt-2 max-w-prose text-[0.87rem] text-muted">
                    {t.dropFollowUpOutboundDisabled}{" "}
                    <Link href="/outbound" className="font-bold text-ink underline-offset-4 hover:underline">
                      {t.dropFollowUpOutboundLink}
                    </Link>
                  </p>
                )
              ) : null}
              {draft.dropFollowUp === "call_back" ? (
                // Attempt count and timing (fixed in code, section 3.6), plus the do-not-call list.
                <div className="mt-4 grid max-w-prose gap-2">
                  <p className="text-[0.87rem] text-muted">{t.dropFollowUpCallBackHow}</p>
                  <p className="text-[0.87rem] text-muted">{t.dropFollowUpCallBackDoNotCall}</p>
                </div>
              ) : null}
              {draft.dropFollowUp === "whatsapp" ? (
                <div className="mt-4 grid max-w-prose gap-2">
                  <p className="text-[0.87rem] text-muted">{crmChannel === null ? t.dropFollowUpBlockRisk : t.dropFollowUpCrmRisk}</p>
                  <Field label={t.dropFollowUpMessage} hint={t.dropFollowUpMessageWarning}>
                    <TextArea
                      value={draft.dropFollowUpMessage}
                      onChange={(event) => set("dropFollowUpMessage", event.target.value)}
                      placeholder={me.data?.organizationName === undefined ? undefined : dropFollowUpDefaultMessage(draft.language, me.data.organizationName)}
                      maxLength={DROP_FOLLOW_UP_MESSAGE_MAX}
                      rows={3}
                    />
                  </Field>
                  <p className="text-[0.87rem] text-muted">{fill(t.dropFollowUpMessageLimits, { perHour: CALLER_MESSAGE_ORG_PER_HOUR, perDay: CALLER_MESSAGE_ORG_PER_DAY })}</p>
                </div>
              ) : null}
            </Panel>
          </TabPanel>

          <TabPanel base={TABS_BASE} id="avancado" active={tab === "avancado"}>
            <Panel title={t.limits} description={t.limitsLead}>
              <div className="grid grid-cols-2 gap-4">
                <Field label={t.maxMinutes}>
                  <TextInput mono type="number" min={1} max={120} value={draft.maxMinutes} onChange={(event) => set("maxMinutes", event.target.value)} required />
                </Field>
                <Field label={t.costCeiling} hint={<CostCeilingHint t={t} value={draft.costCeiling} />}>
                  <TextInput mono inputMode="decimal" value={draft.costCeiling} onChange={(event) => set("costCeiling", event.target.value)} required />
                </Field>
              </div>
              <div className="mt-4 grid gap-1">
                <Switch checked={draft.callerIdleGuard} onChange={(next) => set("callerIdleGuard", next)} label={t.callerIdleGuard} />
                <p className="text-[0.87rem] text-muted">{t.callerIdleGuardHint}</p>
              </div>
            </Panel>
            <Panel title={t.organizationSettings} description={t.organizationSettingsLead}>
              <ul className="grid gap-2">
                {(
                  [
                    ["/settings/privacy", t.organizationPrivacy],
                    ["/settings/privacy", t.organizationRecording],
                    ["/settings/integrations", t.organizationWebhooks],
                  ] as const
                ).map(([href, label]) => (
                  <li key={label}>
                    <Link href={href} className="font-bold underline-offset-4 hover:underline">
                      {label}
                    </Link>
                  </li>
                ))}
              </ul>
            </Panel>
          </TabPanel>

        </fieldset>

        {/* Only the form tabs have this footer. Tests has its own buttons. */}
        {FORM_TABS.includes(tab) ? (
          <>
            {canConfigure ? (
              <div className="sticky bottom-0 -mx-4 flex flex-wrap items-center gap-3 border-t border-line bg-bg px-4 py-3 lg:-mx-10 lg:px-10">
                <Button type="submit" variant="primary" busy={save.busy}>
                  {common.actions.save}
                </Button>
                <ActionStatus action={save} />
                {pieceMissing ? <Notice tone="fail">{pieceMissing}</Notice> : null}
                {!isNew && !confirming ? (
                  <Button variant="ghost" className="ml-auto" icon={<Trash size={18} weight="duotone" aria-hidden />} onClick={() => setConfirming(true)}>
                    {t.delete}
                  </Button>
                ) : null}
              </div>
            ) : null}

            {confirming ? (
              <Notice tone="fail">
                <p>{fill(t.deleteConfirm, { name: draft.name })}</p>
                {/* Deletion also removes the agent from any referring agent's handoff targets. */}
                {handingOffHere.length > 0 ? <p>{fill(t.deleteHandoffTargets, { name: draft.name, agents: handingOffHere.map((other) => other.name).join(", ") })}</p> : null}
                <div className="mt-1 flex flex-wrap gap-2">
                  <Button variant="danger" busy={remove.busy} onClick={() => void remove.run(() => api(`/agents/${id}`, { method: "DELETE" })).then((ok) => ok && router.replace("/agents"))}>
                    {fill(t.deleteYes, { name: draft.name })}
                  </Button>
                  <Button variant="ghost" onClick={() => setConfirming(false)}>
                    {common.actions.cancel}
                  </Button>
                </div>
                {remove.error ? <p className="text-fail">{remove.error}</p> : null}
              </Notice>
            ) : null}
          </>
        ) : null}
      </form>

      {isNew ? null : (
        <TabPanel base={TABS_BASE} id="testes" active={tab === "testes"}>
          {firstUnsaved && canConfigure ? (
            <Notice tone="warn">
              <p>{t.unsavedChanges}</p>
              <div>
                <Button type="button" onClick={() => selectTab(firstUnsaved)}>
                  {fill(t.unsavedGoTo, { tab: t.tabs[firstUnsaved] })}
                </Button>
              </div>
            </Notice>
          ) : null}
          {testsOpened ? <AgentTestsTab id={id} /> : null}
        </TabPanel>
      )}
    </div>
  );
}
