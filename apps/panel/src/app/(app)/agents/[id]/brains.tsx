"use client";

import Link from "next/link";
import { useState } from "react";
import { fill } from "../../../../i18n/locales";
import type { AgentsDictionary } from "../../../../i18n/en/agents";
import { useApi } from "../../../../ui/api";
import { Field, Notice, Panel, Select, TextInput } from "../../../../ui/kit";
import type { Setting } from "../../../../ui/types";
import { matchModels } from "../../settings/brains/search";
import { analysisView, type AnalysisDraft, type AnalysisStatus, type BrainModelOption, type BrainOption } from "./analysis-choice";

// Non-brain picker values. Brain IDs are directory names and cannot contain "@".
const ENGINE_VALUE = "@engine";
const INVALID_VALUE = "@invalid";

/**
 * "Cérebros deste agente" (R4 design, slice 5, §3.4). Each row names one job. The voice engine handles
 * conversation without a picker. Its conversation brain comes from R5. Call analysis can inherit the current
 * organization choice, use this agent's own engine, or use a saved model from a brain with an accepted key.
 * The live analyst has a separate panel linked here.
 */
export function AgentBrains({
  agentId,
  t,
  engineLabel,
  analysis,
  onChange,
  costCeilingCents,
  analyst,
  canConfigure,
}: {
  /** `null` for a new agent with no saved choice. */
  agentId: string | null;
  t: AgentsDictionary;
  engineLabel: string;
  analysis: AnalysisDraft;
  /** `acceptUnmeasured` means the selected model has no price and its warning is visible. */
  onChange(next: AnalysisDraft, acceptUnmeasured: boolean): void;
  costCeilingCents: number;
  analyst: { name: string } | null;
  canConfigure: boolean;
}) {
  const organization = useApi<Setting<{ brain: string; model: string }>>("/settings/calls.analysis_brain");
  // Only owners and administrators can open the brain list. Read-only users see the saved choice as text,
  // with its label and warnings. `analysis-status` calculates those warnings using the same `analysisView`.
  const brains = useApi<BrainOption[]>(canConfigure ? "/brains" : null);
  const status = useApi<AnalysisStatus>(canConfigure || agentId === null ? null : `/agents/${encodeURIComponent(agentId)}/analysis-status`);
  const [query, setQuery] = useState("");
  const chosenBrain = analysis.kind === "brain" ? analysis.brain : "";
  const models = useApi<{ models: BrainModelOption[] }>(canConfigure && chosenBrain ? `/brains/${encodeURIComponent(chosenBrain)}/models` : null);

  // The warnings and Model field's `required` come from the tested `analysisView` rules. This component only
  // reads them.
  const view = analysisView({ analysis, brains: brains.data, models: models.data?.models });
  const { brain, modelId, accepted, models: list, model, required, unmeasuredOf } = view;
  // For read-only users, the route returns warnings for the only choice this page has, the saved one.
  const problems = status.data?.problems ?? [];
  const keyGone = canConfigure ? view.keyGone : problems.includes("key_gone");
  const modelGone = canConfigure ? view.modelGone : problems.includes("model_gone");
  const unmeasured = canConfigure ? view.unmeasured : problems.includes("unmeasured");
  const labelOf = (id: string): string => (!canConfigure && id === brain && status.data?.brainLabel ? status.data.brainLabel : view.labelOf(id));
  const shown = matchModels(list, query);

  const orgValue = organization.data?.value ?? null;
  const today = orgValue ? fill(t.readChosen, { brain: labelOf(orgValue.brain), model: orgValue.model }) : t.readOrganizationEngine;
  const followOrganization = organization.data ? fill(t.readOrganization, { current: today }) : fill(t.readOrganization, { current: "…" });
  const selectValue = analysis.kind === "organization" ? "" : analysis.kind === "engine" ? ENGINE_VALUE : analysis.kind === "invalid" ? INVALID_VALUE : brain;

  const readOnlyText =
    analysis.kind === "organization"
      ? followOrganization
      : analysis.kind === "engine"
        ? t.readEngine
        : analysis.kind === "brain"
          ? fill(t.readChosen, { brain: labelOf(analysis.brain), model: analysis.model })
          : t.readInvalidOption;

  return (
    <Panel title={t.brains} description={t.brainsLead}>
      <div className="grid gap-5">
        <Field label={t.talkLabel}>
          <p>{fill(t.talkEngine, { engine: engineLabel })}</p>
        </Field>

        <div className="grid gap-3 border-t border-line pt-5">
          <Field label={t.readLabel} hint={t.readHint}>
            {canConfigure ? (
              <Select
                className="max-w-md"
                value={selectValue}
                onChange={(event) => {
                  const value = event.target.value;
                  // Reselecting the same brain keeps its model.
                  if (analysis.kind === "brain" && value === analysis.brain) return;
                  setQuery("");
                  onChange(value === "" ? { kind: "organization" } : value === ENGINE_VALUE ? { kind: "engine" } : { kind: "brain", brain: value, model: "" }, false);
                }}
              >
                <option value="">{followOrganization}</option>
                <option value={ENGINE_VALUE}>{t.readEngine}</option>
                {accepted.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
                {/* Keep the selected brain visible if it loses its key so the warning has context. */}
                {keyGone ? <option value={brain}>{labelOf(brain)}</option> : null}
                {analysis.kind === "invalid" ? (
                  <option value={INVALID_VALUE} disabled>
                    {t.readInvalidOption}
                  </option>
                ) : null}
              </Select>
            ) : (
              <p>{readOnlyText}</p>
            )}
          </Field>
          {analysis.kind === "invalid" ? <Notice tone="fail">{t.readInvalid}</Notice> : null}
          {keyGone ? <Notice tone="fail">{fill(canConfigure ? t.readKeyGone : t.readKeyGoneAsk, { brain: labelOf(brain) })}</Notice> : null}
          {canConfigure && brain && !keyGone ? (
            <div className="grid max-w-md content-start gap-1.5">
              <span className="text-[0.87rem] font-bold">{t.readModel}</span>
              <div className="grid gap-2">
                <TextInput type="search" autoComplete="off" aria-label={t.readSearch} placeholder={t.readSearch} value={query} onChange={(event) => setQuery(event.target.value)} />
                {models.data && shown.length === 0 ? <p className="text-sm text-muted">{t.readSearchEmpty}</p> : null}
                <Select
                  required={required}
                  aria-label={t.readModel}
                  value={model ? modelId : ""}
                  onChange={(event) => {
                    onChange({ kind: "brain", brain, model: event.target.value }, unmeasuredOf(event.target.value));
                  }}
                  disabled={!models.data}
                >
                  <option value="" />
                  {/* Keep the selection in the list even when the search filters it out, so the field stays stable. */}
                  {(model && !shown.includes(model) ? [model, ...shown] : shown).map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label === item.id ? item.id : `${item.label} (${item.id})`}
                      {item.price === undefined ? ` · ${t.readNoPrice}` : ""}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
          ) : null}
          {modelGone ? <Notice tone="fail">{fill(canConfigure ? t.readModelGone : t.readModelGoneAsk, { model: modelId })}</Notice> : null}
          {/* Show the warning when an unpriced model is selected, before and after saving. */}
          {unmeasured ? (
            <Notice tone="warn">
              <p>{t.readUnmeasured}</p>
              {costCeilingCents <= 0 ? <p className="font-bold">{t.readUnmeasuredNoCeiling}</p> : null}
            </Notice>
          ) : null}
        </div>

        <p className="border-t border-line pt-5 text-[0.87rem] text-muted">
          {analyst ? (
            <Link href="/settings/analysts" className="font-bold text-ink underline-offset-4 hover:underline">
              {fill(t.liveAnalyst, { name: analyst.name })}
            </Link>
          ) : (
            t.liveAnalystNone
          )}
        </p>
      </div>
    </Panel>
  );
}
