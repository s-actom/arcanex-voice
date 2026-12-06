"use client";

import Link from "next/link";
import { useState } from "react";
import en from "../../../../i18n/en/settings";
import es from "../../../../i18n/es/settings";
import { fill } from "../../../../i18n/locales";
import ptBR from "../../../../i18n/pt-BR/settings";
import type { SettingsDictionary } from "../../../../i18n/en/settings";
import { useDict, useLocale } from "../../../../i18n/provider";
import { useApi } from "../../../../ui/api";
import { ActionStatus, useAction } from "../../../../ui/errors";
import { Button, Field, Notice, Panel, Select, Skeleton, Switch, TextInput } from "../../../../ui/kit";
import { useCanConfigure } from "../../../../ui/me";
import type { Setting } from "../../../../ui/types";
import { matchModels } from "../brains/search";
import { put } from "../setting-api";

/** Call outcome classification defaults to off because it makes a paid provider request per call. */
function OutcomeSetting({ t }: { t: SettingsDictionary }) {
  const canConfigure = useCanConfigure();
  const setting = useApi<Setting<boolean>>("/settings/calls.outcome_enabled");
  const save = useAction();
  const enabled = setting.data?.value === true;
  return (
    <Panel title={t.outcomeTitle} description={t.outcomeLead}>
      <div className="grid max-w-xl gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <Switch
            checked={enabled}
            onChange={(next) => void save.run(() => put("calls.outcome_enabled", next || null)).then(setting.reload)}
            label={t.outcomeSwitch}
            disabled={!canConfigure || !setting.data || save.busy}
          />
          <ActionStatus action={save} />
        </div>
        <p>{t.outcomeCost}</p>
        <Notice tone={enabled ? "warn" : "neutral"}>{t.outcomeData}</Notice>
      </div>
    </Panel>
  );
}

interface BrainChoice {
  brain: string;
  model: string;
}

/** The Brains page supplies key status. Only brains with accepted keys qualify here. */
interface BrainOption {
  id: string;
  label: string;
  configured: boolean;
  keyCheck: { result: string } | null;
}

interface BrainModelOption {
  id: string;
  label: string;
  price?: unknown;
}

/**
 * Agents with their own call analysis choice (non-null `analysisBrain`) bypass the organization default.
 * Hide the list when there are none.
 */
function OwnChoices({ t }: { t: SettingsDictionary }) {
  const locale = useLocale();
  const agents = useApi<Array<{ id: string; name: string; analysisBrain?: unknown }>>("/agents");
  const own = (agents.data ?? []).filter((agent) => agent.analysisBrain !== null && agent.analysisBrain !== undefined);
  if (own.length === 0) return null;
  const names = new Intl.ListFormat(locale, { type: "conjunction" }).formatToParts(own.map((agent) => agent.name));
  let next = 0;
  return (
    <p className="text-sm">
      {own.length === 1 ? t.brainAgentsOwnOne : fill(t.brainAgentsOwnMany, { count: own.length })}{" "}
      {names.map((part, index) => {
        if (part.type !== "element") return <span key={index}>{part.value}</span>;
        const agent = own[next++];
        return agent ? (
          <Link key={index} className="font-bold underline underline-offset-4" href={`/agents/${agent.id}`}>
            {part.value}
          </Link>
        ) : null;
      })}
    </p>
  );
}

/**
 * Call outcome and analysis can use the agent's own engine or a brain and model from its cached list. Show
 * only brains with accepted keys. An unpriced model shows a persistent warning before and after saving. Send
 * `acceptUnmeasured` only for the model whose warning is visible.
 */
function AnalysisBrain({ t }: { t: SettingsDictionary }) {
  const canConfigure = useCanConfigure();
  const setting = useApi<Setting<BrainChoice>>("/settings/calls.analysis_brain");
  // Owners and administrators can open the brain list. Read-only users see the selected choice as text.
  const brains = useApi<BrainOption[]>(canConfigure ? "/brains" : null);
  const saved = setting.data?.value ?? null;
  // `undefined` refers to the current saved choice. Changing the brain clears the model and search query.
  const [picked, setPicked] = useState<{ brain: string; model: string } | undefined>(undefined);
  const [query, setQuery] = useState("");
  const brain = picked?.brain ?? saved?.brain ?? "";
  const modelId = picked ? picked.model : (saved?.model ?? "");
  const models = useApi<{ models: BrainModelOption[] }>(canConfigure && brain ? `/brains/${encodeURIComponent(brain)}/models` : null);
  const save = useAction();
  if (!setting.data || (canConfigure && !brains.data && !brains.error)) return <Skeleton lines={2} />;

  const accepted = (brains.data ?? []).filter((option) => option.configured && option.keyCheck?.result === "accepted");
  const labelOf = (id: string): string => brains.data?.find((option) => option.id === id)?.label ?? id;
  const list = models.data?.models ?? [];
  const model = list.find((item) => item.id === modelId);
  const unmeasured = model !== undefined && model.price === undefined;
  const shown = matchModels(list, query);
  // If the saved brain loses its accepted key or model, the routine skips call analysis without falling back
  // to the engine. Explain this to users who can change the choice.
  const keyGone = saved !== null && brains.data !== undefined && !accepted.some((option) => option.id === saved.brain);
  const modelGone = saved !== null && !keyGone && models.data !== undefined && brain === saved.brain && !list.some((item) => item.id === saved.model);
  const dirty = picked !== undefined && (picked.brain !== (saved?.brain ?? "") || picked.model !== (saved?.model ?? ""));

  if (!canConfigure)
    return (
      <div className="grid gap-2">
        <Field label={t.brainTitle} hint={t.brainHint}>
          <p>{saved ? fill(t.brainChosen, { brain: saved.brain, model: saved.model }) : t.brainEngine}</p>
        </Field>
        <OwnChoices t={t} />
      </div>
    );

  return (
    <form
      className="grid gap-3 border-t border-line pt-4"
      onSubmit={(event) => {
        event.preventDefault();
        const value = brain ? { brain, model: modelId, ...(unmeasured ? { acceptUnmeasured: true } : {}) } : null;
        void save.run(() => put("calls.analysis_brain", value)).then((ok) => {
          if (!ok) return;
          setPicked(undefined);
          setQuery("");
          setting.reload();
        });
      }}
    >
      <Field label={t.brainTitle} hint={t.brainHint}>
        <Select
          className="max-w-md"
          value={brain}
          onChange={(event) => {
            setPicked({ brain: event.target.value, model: "" });
            setQuery("");
          }}
        >
          <option value="">{t.brainEngine}</option>
          {accepted.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
          {/* Keep the saved brain selected after it loses its key so the warning has context. */}
          {keyGone && saved ? <option value={saved.brain}>{labelOf(saved.brain)}</option> : null}
        </Select>
      </Field>
      <OwnChoices t={t} />
      {brains.data && accepted.length === 0 && !saved ? <p className="text-sm text-muted">{t.brainNone}</p> : null}
      {keyGone && saved ? <Notice tone="fail">{fill(t.brainKeyGone, { brain: labelOf(saved.brain) })}</Notice> : null}
      {brain && !keyGone ? (
        <div className="grid max-w-md content-start gap-1.5">
          <span className="text-[0.87rem] font-bold">{t.brainModel}</span>
          <div className="grid gap-2">
            <TextInput type="search" autoComplete="off" aria-label={t.brainSearch} placeholder={t.brainSearch} value={query} onChange={(event) => setQuery(event.target.value)} />
            {models.data && shown.length === 0 ? <p className="text-sm text-muted">{t.brainSearchEmpty}</p> : null}
            <Select required aria-label={t.brainModel} value={model ? modelId : ""} onChange={(event) => setPicked({ brain, model: event.target.value })} disabled={!models.data}>
              <option value="" />
              {/* Keep the selection in the list even when the search filters it out, so the field stays stable. */}
              {(model && !shown.includes(model) ? [model, ...shown] : shown).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label === item.id ? item.id : `${item.label} (${item.id})`}
                  {item.price === undefined ? ` · ${t.brainNoPrice}` : ""}
                </option>
              ))}
            </Select>
          </div>
        </div>
      ) : null}
      {modelGone && saved ? <Notice tone="fail">{fill(t.brainModelGone, { model: saved.model })}</Notice> : null}
      {/* Show the warning when an unpriced model is selected, before and after saving. */}
      {brain && unmeasured ? <Notice tone="warn">{t.brainUnmeasured}</Notice> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="secondary" busy={save.busy} disabled={!dirty || (brain !== "" && !model)}>
          {t.brainSave}
        </Button>
        <ActionStatus action={save} />
      </div>
    </form>
  );
}

/**
 * Post-call analysis defaults to off. It includes the outcome in the same paid provider request. Owners and
 * administrators can enable it (`useCanConfigure`).
 */
function AnalysisSetting({ t }: { t: SettingsDictionary }) {
  const canConfigure = useCanConfigure();
  const setting = useApi<Setting<boolean>>("/settings/calls.analysis_enabled");
  const save = useAction();
  const enabled = setting.data?.value === true;
  return (
    <Panel title={t.analysisTitle} description={t.analysisLead}>
      <div className="grid max-w-xl gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <Switch
            checked={enabled}
            onChange={(next) => void save.run(() => put("calls.analysis_enabled", next || null)).then(setting.reload)}
            label={t.analysisSwitch}
            disabled={!canConfigure || !setting.data || save.busy}
          />
          <ActionStatus action={save} />
        </div>
        <p>{t.analysisCost}</p>
        <Notice tone={enabled ? "warn" : "neutral"}>{t.analysisData}</Notice>
        <AnalysisBrain t={t} />
      </div>
    </Panel>
  );
}

/** Recording transcription for calls without text defaults to off because it sends audio to a provider and incurs a charge. */
function TranscriptionSetting({ t }: { t: SettingsDictionary }) {
  const canConfigure = useCanConfigure();
  const setting = useApi<Setting<boolean>>("/settings/calls.transcription_enabled");
  const save = useAction();
  const enabled = setting.data?.value === true;
  // Automatic transcription requires the transcription option. That option is the operator's permission to
  // send audio to the provider.
  const auto = useApi<Setting<boolean>>("/settings/calls.auto_transcription_enabled");
  const saveAuto = useAction();
  const autoEnabled = enabled && auto.data?.value === true;
  return (
    <Panel title={t.transcriptionTitle} description={t.transcriptionLead}>
      <div className="grid max-w-xl gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <Switch
            checked={enabled}
            onChange={(next) => void save.run(() => put("calls.transcription_enabled", next || null)).then(setting.reload)}
            label={t.transcriptionSwitch}
            disabled={!canConfigure || !setting.data || save.busy}
          />
          <ActionStatus action={save} />
        </div>
        <p>{t.transcriptionCost}</p>
        <Notice tone={enabled ? "warn" : "neutral"}>{t.transcriptionData}</Notice>
        <div className="flex flex-wrap items-center gap-3">
          <Switch
            checked={autoEnabled}
            onChange={(next) => void saveAuto.run(() => put("calls.auto_transcription_enabled", next || null)).then(auto.reload)}
            label={t.autoTranscriptionSwitch}
            disabled={!canConfigure || !enabled || !auto.data || saveAuto.busy}
          />
          <ActionStatus action={saveAuto} />
        </div>
        <p>{t.autoTranscriptionCost}</p>
        {!enabled && <p>{t.autoTranscriptionNeedsManual}</p>}
      </div>
    </Panel>
  );
}

/**
 * During and after the call (settings hub design, part 5) contains the optional paid features moved from IA.
 * The components keep the same keys and API routes.
 */
export default function AfterCallSettings() {
  const t = useDict(ptBR, en, es);
  return (
    <>
      <OutcomeSetting t={t} />
      <AnalysisSetting t={t} />
      <TranscriptionSetting t={t} />
    </>
  );
}
