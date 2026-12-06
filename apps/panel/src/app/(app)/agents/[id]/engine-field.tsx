"use client";

import type { AgentsDictionary } from "../../../../i18n/en/agents";
import { Field, Select } from "../../../../ui/kit";
import { agentEngines, type Engine } from "../../../../ui/types";
import type { PipelineMissing } from "./pipeline-pieces";

/**
 * Explain why Pipeline is unavailable with the server reason or the missing organization component (slice
 * 6b). Use the general message for unknown reasons and keep it hidden while loading.
 */
export const pipelineOffLine = (t: AgentsDictionary, missing: PipelineMissing): string | null => (missing === "loading" ? null : (t.enginePipelineOff[missing] ?? t.enginePipelineOffUnknown));

/**
 * Start new agents with the installation's default engine or the first listed engine. Never use Pipeline as
 * the agent engine or as the fallback (slice 5b-1).
 */
export const newAgentEngine = (defaultId: string | null | undefined, engines: readonly Engine[] | undefined): string => defaultId ?? agentEngines(engines)[0]?.id ?? "";

/**
 * The "Motor de voz" field leaves existing engines unchanged. Pipeline is selectable when configured (null
 * `missing`, slice 6b). Otherwise it is disabled with an explanation. Selection shows that transcription is
 * provisional. API rejects Pipeline in `engine`. The page keeps the previous engine and stores the block's
 * components in `agents.pipeline`.
 */
export function EngineField({
  t,
  engines,
  value,
  pipelineOn,
  missing,
  onChange,
}: {
  t: AgentsDictionary;
  engines: readonly Engine[] | undefined;
  /** The `engine` engine, displayed when Pipeline is not selected. */
  value: string;
  pipelineOn: boolean;
  /** The missing Pipeline requirement, or `null` when configured. */
  missing: PipelineMissing | null;
  onChange(next: string): void;
}) {
  const pipeline = engines?.find((engine) => engine.assembled === true);
  const line = !pipeline ? null : pipelineOn ? t.pipelineTranscriberProvisional : missing === null ? t.enginePipelineReady : pipelineOffLine(t, missing);
  return (
    <div className="grid content-start gap-2">
      <Field label={t.engine}>
        <Select value={pipelineOn && pipeline ? pipeline.id : value} onChange={(event) => onChange(event.target.value)} required>
          {engines?.map((option) =>
            option.assembled === true ? (
              <option key={option.id} value={option.id} disabled={missing !== null && !pipelineOn}>
                {missing === null || pipelineOn ? t.enginePipelineOn : t.enginePipeline}
              </option>
            ) : (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ),
          )}
        </Select>
      </Field>
      {line ? <p className="text-[0.87rem] text-muted">{line}</p> : null}
    </div>
  );
}
