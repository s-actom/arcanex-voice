"use client";

import { pricedBrainModels } from "@deskvoice/voice-engine/pipeline-choice";
import type { ProcessingLocation } from "@deskvoice/voice-engine/types";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import enVoice from "../../../../i18n/en/voice";
import esVoice from "../../../../i18n/es/voice";
import { fill, type Locale } from "../../../../i18n/locales";
import type { AgentsDictionary } from "../../../../i18n/en/agents";
import ptBRVoice from "../../../../i18n/pt-BR/voice";
import type { VoiceDictionary } from "../../../../i18n/en/voice";
import { useDict, useLocale } from "../../../../i18n/provider";
import { api, ApiFailure, useApi } from "../../../../ui/api";
import { useErrorText } from "../../../../ui/errors";
import { formatDateTime } from "../../../../ui/format";
import { Badge, Button, Field, Notice, Panel, Select, Skeleton } from "../../../../ui/kit";
import type { Engine, PipelineLatency } from "../../../../ui/types";
import { providerName } from "../../settings/voice/notice";
import { conversationalBrains, inList, sameChoice, usableTranscribers, type PipelineData, type PipelinePieces } from "./pipeline-pieces";
import { Listen, PIPELINE_BLOCK_ID } from "./voice-field";

/** The voice as returned by `/api/v1/synthesizers`, including key and 9.1 confirmation status. */
export interface PipelineSynthesizer {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  configured: boolean;
  /** Who confirmed sending data and when. A null `name` means the person has left the team. */
  consent: { name: string | null; at: string } | null;
}

/** Transcription from `/api/v1/transcribers`, with its key and 9.1 confirmation (slice 6). */
export interface PipelineTranscriber {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  keyConfigured: boolean;
  consent: { name: string | null; at: string } | null;
}

/** An account voice from `/api/v1/synthesizers/[id]/voices`. `previewUrl` is the provider-hosted sample. */
export interface PipelineVoice {
  id: string;
  name: string;
  languages: string[];
  previewUrl?: string;
}

/** Voices from an account, either loading, a failed route with its message, or a list with the provider failure. */
export type VoicesState = { state: "loading" } | { state: "failed"; text: string } | { state: "ready"; voices: PipelineVoice[]; failure: string | null };

/** The brain returned by `/api/v1/brains` with `chat` (slice 5b-1). */
export interface PipelineBrainOption {
  id: string;
  label: string;
  chat: boolean;
  configured: boolean;
  keyCheck: { result: string } | null;
}

export { conversationalBrains };

export interface PipelinePanelProps {
  t: AgentsDictionary;
  voiceT: VoiceDictionary;
  locale: Locale;
  /** The Pipeline engine from `/api/v1/engines`, including its unavailable marker. */
  pipeline: Engine;
  canConfigure: boolean;
  synthesizers: readonly PipelineSynthesizer[] | undefined;
  /** Real transcribers, or `undefined` while loading. */
  transcribers?: readonly PipelineTranscriber[] | undefined;
  /** Reload the list after confirming or clearing transcription confirmation. */
  onTranscribersChanged?(): void;
  brains: readonly PipelineBrainOption[] | undefined;
  /** The selected components (`shownPieces`) sent when Engine is set to Pipeline (slice 6b). */
  pieces: PipelinePieces;
  /** Change one or more components in the agent draft. */
  onPieces(next: Partial<PipelinePieces>): void;
  /** Selected brain's model list response (`/api/v1/brains/[brain]/models`), or `undefined` while loading. */
  brainModels: unknown;
  /** Account voices by ID. The panel loads each voice's list if absent, and tests provide it directly. */
  voicesOf?: Record<string, VoicesState>;
  /** Display the localized error for a voice, brain, or model request that failed and clear the loading state. */
  loadError?: string;
  /**
   * Pipeline response time for this agent (slice 5c), or `undefined` while loading. `null` identifies a new
   * agent without calls or measurements.
   */
  latency?: PipelineLatency | null;
  /**
   * Engine field (DESA-589). With a non-Pipeline engine selected, saving omits the block voice. The block
   * explains that next to the voice and offers to switch to Pipeline. When this field is absent, skip the
   * warning.
   */
  engineField?: EngineFieldState;
}

/** Engine field details needed for the voice warning (DESA-589, C1 and C2). */
export interface EngineFieldState {
  pipelineOn: boolean;
  /** Name of the current engine, from the Engine field. */
  engineLabel: string;
  /** Components saved on the agent (`agents.pipeline`), or `null` outside Pipeline. */
  saved: PipelinePieces | null;
  /**
   * Selects Pipeline in the Engine field without saving. If part of the organization configuration is
   * missing, omit the switch action and keep the warning.
   */
  onUsePipeline?: (() => void) | undefined;
}

/**
 * The block voice that saving would omit (DESA-589, C1). This requires a non-Pipeline engine, a selected
 * voice, and a choice different from the saved one or no saved choice. `pieces` contains the displayed
 * components (`shownPieces`).
 */
export const choiceOnlyOnScreen = (pipelineOn: boolean, pieces: PipelinePieces, saved: PipelinePieces | null): boolean =>
  !pipelineOn && pieces.voiceId !== "" && (saved === null || !sameChoice(pieces, saved));

/**
 * Use the saved draft after saving (DESA-589, C3), but keep prior components if the block selection remained
 * local. That keeps the choice visible and its tab marked unsaved.
 */
export function draftAfterSave<D extends { pipelineOn: boolean; pieces: PipelinePieces }>(stored: D, before: D, shown: PipelinePieces, saved: PipelinePieces | null): D {
  return choiceOnlyOnScreen(before.pipelineOn, shown, saved) ? { ...stored, pieces: before.pieces } : stored;
}

/**
 * The "Pipeline" block contains transcription, brain and model, and voice. The agent draft holds those
 * choices. Save persists them with Pipeline selected (slice 6b), and other engines keep them local. Voice
 * and transcription show the section 9.1 notice, with the confirmer and time. Transcription confirmation is
 * saved here (slice 6) because transcription has no key of its own to save.
 */
export function PipelinePanel(props: PipelinePanelProps) {
  const { t, canConfigure } = props;
  return (
    <div id={PIPELINE_BLOCK_ID}>
      <Panel title={t.pipeline} description={t.pipelineLead}>
        {canConfigure ? (
          <div className="grid gap-6">
            {props.loadError ? <Notice tone="fail">{props.loadError}</Notice> : null}
            <LatencyPart t={t} locale={props.locale} latency={props.latency} />
            <TranscriberPart {...props} />
            <BrainPart {...props} />
            <VoicePart {...props} />
          </div>
        ) : (
          <p className="text-muted">{t.pipelineReadOnly}</p>
        )}
      </Panel>
    </div>
  );
}

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <h3 className="font-bold">{title}</h3>
      {children}
    </section>
  );
}

/** Show the section 9.1 notice next to the component that sends caller data outside the server. */
function Consent({ lead, status }: { lead: string; status: string }) {
  return (
    <div className="grid gap-1 rounded-sm border border-line bg-sunken px-4 py-3 text-[0.87rem]" data-testid="pipeline-consent">
      <p>{lead}</p>
      <p className="font-bold">{status}</p>
    </div>
  );
}

/** Convert milliseconds to seconds with one decimal place. 1 240 ms becomes "1,2 s". */
const seconds = (ms: number, locale: Locale): string => (ms / 1000).toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/**
 * Show measured latency beside the choice (slice 5c). Report the median without tools, warn when it exceeds
 * the target, and show the tool-turn median separately. Use "sem medida ainda" when there are no measured
 * turns.
 */
export function LatencyPart({ t, locale, latency }: { t: AgentsDictionary; locale: Locale; latency: PipelineLatency | null | undefined }) {
  if (latency === undefined) return <Skeleton lines={1} />;
  const plain = latency?.withoutTool ?? null;
  const tool = latency?.withTool ?? null;
  return (
    <Part title={t.pipelineLatency}>
      <div className="grid gap-2" data-testid="pipeline-latency">
        <p className="text-[0.87rem] text-muted">{t.pipelineLatencyHint}</p>
        {plain ? (
          <p>{fill(plain.calls === 1 ? t.pipelineLatencyValueOne : t.pipelineLatencyValue, { value: seconds(plain.p50Ms, locale), turns: plain.turns, calls: plain.calls })}</p>
        ) : (
          <p>{tool ? t.pipelineLatencyNoneWithoutTool : t.pipelineLatencyNone}</p>
        )}
        {plain && latency && plain.p50Ms > latency.goalP50Ms ? <Notice tone="warn">{fill(t.pipelineLatencySlow, { goal: seconds(latency.goalP50Ms, locale) })}</Notice> : null}
        {tool ? <p className="text-[0.87rem] text-muted">{fill(t.pipelineLatencyTool, { value: seconds(tool.p50Ms, locale), turns: tool.turns })}</p> : null}
      </div>
    </Part>
  );
}

function TranscriberPart({ t, voiceT, locale, pipeline, transcribers, onTranscribersChanged, pieces, onPieces }: PipelinePanelProps) {
  if (pipeline.unavailable?.reason === "no_live_transcriber")
    return (
      <Part title={t.pipelineTranscriber}>
        <p className="text-muted">{t.pipelineTranscriberNone}</p>
      </Part>
    );
  if (transcribers === undefined) return <Skeleton lines={2} />;
  const usable = usableTranscribers(transcribers);
  const chosen = pieces.transcriber === "" ? (usable[0]?.id ?? "") : pieces.transcriber;
  return (
    <Part title={t.pipelineTranscriber}>
      {usable.length > 0 ? (
        <Field label={t.pipelineTranscriberChoice}>
          <Select value={chosen} onChange={(event) => onPieces({ transcriber: event.target.value })} className="max-w-sm">
            <StoredGone t={t} options={usable} id={chosen} />
            {usable.map((transcriber) => (
              <option key={transcriber.id} value={transcriber.id}>
                {transcriber.label}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {usable.length > 0 && !inList(usable, chosen) ? <Notice tone="warn">{t.pipelineStoredGoneHint}</Notice> : null}
      {/* The panel identifies today's OpenAI transcription component as provisional (decision B of DESA-398). */}
      {transcribers.length > 0 ? <p className="text-[0.87rem] text-muted">{t.pipelineTranscriberProvisional}</p> : null}
      {transcribers.map((transcriber) => (
        <TranscriberRow key={transcriber.id} t={t} voiceT={voiceT} locale={locale} transcriber={transcriber} onChanged={onTranscribersChanged} />
      ))}
    </Part>
  );
}

/**
 * Each transcription row shows its provider, the key it uses, and 9.1 confirmation (slice 6). Operators can
 * confirm sending data or clear confirmation in two steps.
 */
function TranscriberRow({ t, voiceT, locale, transcriber, onChanged }: { t: AgentsDictionary; voiceT: VoiceDictionary; locale: Locale; transcriber: PipelineTranscriber; onChanged: (() => void) | undefined }) {
  const errorText = useErrorText();
  const [state, setState] = useState<{ busy: boolean; error: string; removing: boolean }>({ busy: false, error: "", removing: false });
  const provider = providerName(voiceT, transcriber.provider);
  const run = (method: "PUT" | "DELETE"): void => {
    setState((previous) => ({ ...previous, busy: true, error: "" }));
    api(`/transcribers/${encodeURIComponent(transcriber.id)}/consent`, { method, ...(method === "PUT" && { body: { confirmedProvider: transcriber.provider } }) }).then(
      () => {
        setState({ busy: false, error: "", removing: false });
        onChanged?.();
      },
      (failure: unknown) => setState({ busy: false, error: errorText(failure), removing: false }),
    );
  };
  const status = transcriber.consent
    ? fill(t.pipelineConfirmedBy, { who: transcriber.consent.name ?? t.pipelineRemovedPerson, when: formatDateTime(transcriber.consent.at, locale) })
    : t.pipelineTranscriberUnconfirmed;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-bold">{transcriber.label}</span>
        <Badge>{provider}</Badge>
      </div>
      {transcriber.keyConfigured ? null : <p className="text-[0.87rem]">{t.pipelineTranscriberNoKey}</p>}
      {transcriber.processingLocation.kind === "this-server" ? null : (
        <>
          <Consent lead={fill(t.pipelineTranscriberNotice, { provider })} status={status} />
          <div className="flex flex-wrap gap-2">
            {transcriber.consent === null ? (
              <Button busy={state.busy} onClick={() => run("PUT")}>
                {fill(t.pipelineTranscriberConfirm, { provider })}
              </Button>
            ) : state.removing ? (
              <>
                <span className="self-center text-[0.87rem]">{fill(t.pipelineTranscriberRemoveAsk, { provider })}</span>
                <Button variant="danger" busy={state.busy} onClick={() => run("DELETE")}>
                  {t.pipelineTranscriberRemove}
                </Button>
                <Button variant="secondary" onClick={() => setState((previous) => ({ ...previous, removing: false }))}>
                  {t.pipelineTranscriberKeep}
                </Button>
              </>
            ) : (
              <Button variant="secondary" onClick={() => setState((previous) => ({ ...previous, removing: true }))}>
                {t.pipelineTranscriberRemove}
              </Button>
            )}
          </div>
          {state.error ? <Notice tone="fail">{state.error}</Notice> : null}
        </>
      )}
    </div>
  );
}

function BrainPart({ t, brains, pieces, onPieces, brainModels }: PipelinePanelProps) {
  if (brains === undefined) return <Skeleton lines={2} />;
  const options = conversationalBrains(brains);
  // Keep the saved choice even after it leaves the list (`shownPieces`), so a different choice does not
  // appear to belong to the agent.
  const brain = pieces.brain === "" ? (options[0]?.id ?? "") : pieces.brain;
  const brainGone = !inList(options, brain);
  // Use the same pricing rule as save and opening (`pricePipeline`). Offer only listed models with prices.
  const priced = brainModels === undefined || brainGone ? undefined : pricedBrainModels(brainModels);
  const model = pieces.model === "" ? (priced?.[0] ?? "") : pieces.model;
  const modelGone = priced !== undefined && priced.length > 0 && !priced.includes(model);
  return (
    <Part title={t.pipelineBrain}>
      {options.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-2">
          <Field label={t.pipelineBrain} hint={t.pipelineBrainHint}>
            <Select value={brain} onChange={(event) => onPieces({ brain: event.target.value, model: "" })}>
              <StoredGone t={t} options={options} id={brain} />
              {options.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </Select>
          </Field>
          {brainGone ? null : priced === undefined ? (
            <Skeleton lines={1} />
          ) : priced.length === 0 ? (
            <p className="text-[0.87rem] text-muted">{t.pipelineModelNone}</p>
          ) : (
            <Field label={t.pipelineModel} hint={t.pipelineModelHint}>
              <Select value={model} onChange={(event) => onPieces({ model: event.target.value })}>
                <StoredGone t={t} options={priced.map((id) => ({ id }))} id={model} />
                {priced.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {brainGone || modelGone ? (
            <div className="md:col-span-2">
              <Notice tone="warn">{t.pipelineStoredGoneHint}</Notice>
            </div>
          ) : null}
        </div>
      ) : (
        <p className="text-[0.87rem] text-muted">
          {t.pipelineBrainNone}{" "}
          <Link href="/settings/brains" className="font-bold underline underline-offset-4">
            {t.pipelineBrainsLink}
          </Link>
        </p>
      )}
    </Part>
  );
}

/**
 * Keep the saved component marked after it leaves the list but prevent selecting it again. The operator can
 * see the agent's current component, and choosing any listed component, including the first, updates the
 * draft and the save request.
 */
function StoredGone({ t, options, id }: { t: AgentsDictionary; options: readonly { id: string }[]; id: string }) {
  if (id === "" || inList(options, id)) return null;
  return (
    <option value={id} disabled>
      {fill(t.pipelineStoredGone, { piece: id })}
    </option>
  );
}

function VoicePart({ t, voiceT, locale, synthesizers, voicesOf, pieces, onPieces, engineField }: PipelinePanelProps) {
  if (synthesizers === undefined) return <Skeleton lines={3} />;
  const offPipeline: OffPipeline | undefined =
    engineField && choiceOnlyOnScreen(engineField.pipelineOn, pieces, engineField.saved) ? { engineLabel: engineField.engineLabel, onUsePipeline: engineField.onUsePipeline } : undefined;
  return (
    <Part title={t.pipelineVoice}>
      <p className="text-[0.87rem] text-muted">{t.pipelineVoicesNote}</p>
      {synthesizers.map((synthesizer) => {
        const provider = providerName(voiceT, synthesizer.provider);
        const confirmed = synthesizer.processingLocation.kind === "this-server" || synthesizer.consent !== null;
        // Offer only voices with confirmed data sharing, because the server rejects an unconfirmed save
        // (9.1).
        const chosenHere = pieces.synthesizer === synthesizer.id;
        const choice = confirmed
          ? {
              chosen: chosenHere ? pieces.voiceId : "",
              onChoose: (voiceId: string) => onPieces({ synthesizer: synthesizer.id, voiceId }),
              ...(chosenHere && offPipeline && { offPipeline }),
            }
          : undefined;
        const status = synthesizer.consent
          ? fill(t.pipelineConfirmedBy, { who: synthesizer.consent.name ?? t.pipelineRemovedPerson, when: formatDateTime(synthesizer.consent.at, locale) })
          : t.pipelineUnconfirmed;
        return (
          <div key={synthesizer.id} className="grid gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-bold">{synthesizer.label}</span>
              <Badge>{provider}</Badge>
            </div>
            {synthesizer.configured ? (
              voicesOf ? (
                <VoiceRows t={t} provider={provider} state={voicesOf[synthesizer.id] ?? { state: "loading" }} choice={choice} />
              ) : (
                <LoadVoices t={t} voiceT={voiceT} provider={provider} synthesizerId={synthesizer.id} choice={choice} />
              )
            ) : (
              <p className="text-[0.87rem]">
                {fill(t.pipelineVoiceNoKey, { provider })}{" "}
                <Link href="/settings/voice" className="font-bold underline underline-offset-4">
                  {t.pipelineVoiceLink}
                </Link>
              </p>
            )}
            {synthesizer.processingLocation.kind === "this-server" ? null : <Consent lead={fill(voiceT.confirm, { provider })} status={status} />}
          </div>
        );
      })}
    </Part>
  );
}

/** Pipeline voice selection within an account, with the selected voice or an empty value and the handler for selecting another. */
export interface VoiceChoice {
  chosen: string;
  onChoose(voiceId: string): void;
  /** Warn that the selected voice will not save because Engine is outside Pipeline (DESA-589). */
  offPipeline?: OffPipeline;
}

/** The non-Pipeline voice warning includes the current engine and the button to switch to Pipeline. */
export interface OffPipeline {
  engineLabel: string;
  onUsePipeline?: (() => void) | undefined;
}

/** Place the warning next to the selected voice (DESA-589, C1 and C2). The button changes Engine, and Save persists it. */
function OffPipelineNotice({ t, voice, provider, offPipeline }: { t: AgentsDictionary; voice: string; provider: string; offPipeline: OffPipeline }) {
  return (
    <div data-testid="pipeline-voice-off">
      <Notice tone="warn">
        <p>{fill(t.pipelineVoiceOffPipeline, { voice, provider, engine: offPipeline.engineLabel })}</p>
        {offPipeline.onUsePipeline ? (
          <div>
            <Button type="button" onClick={offPipeline.onUsePipeline}>
              {t.pipelineVoiceUsePipeline}
            </Button>
          </div>
        ) : null}
      </Notice>
    </div>
  );
}

/**
 * Each account voice shows the provider's label and a Listen button for its sample, or a message if the
 * sample is absent. With `choice` (confirmed data sharing for the account), each voice has the Pipeline
 * "Usar esta voz" (slice 6b).
 */
export function VoiceRows({ t, provider, state, choice }: { t: AgentsDictionary; provider: string; state: VoicesState; choice?: VoiceChoice | undefined }) {
  if (state.state === "loading") return <Skeleton lines={3} />;
  if (state.state === "failed") return <Notice tone="fail">{state.text}</Notice>;
  if (state.failure) return <Notice tone="warn">{state.failure}</Notice>;
  return (
    <ul className="grid max-h-[28rem] overflow-y-auto">
      {state.voices.map((voice) => (
        <li key={voice.id} className="grid gap-1 border-b border-line py-2 last:border-b-0">
          <div className="flex flex-wrap items-center gap-2">
            {choice ? (
              <label className="flex items-center gap-2 font-bold">
                <input type="radio" name="pipeline-voice" checked={choice.chosen === voice.id} onChange={() => choice.onChoose(voice.id)} aria-label={fill(t.pipelineVoiceUse, { voice: voice.name })} />
                {voice.name}
              </label>
            ) : (
              <span className="font-bold">{voice.name}</span>
            )}
            <Badge>{provider}</Badge>
            {voice.languages.map((language) => (
              <Badge key={language}>{language}</Badge>
            ))}
          </div>
          {voice.previewUrl ? (
            // The provider's sample uses no credits. `preload="none"` keeps it from loading before a click.
            <Listen
              t={t}
              voice={voice.name}
              sample={{ src: voice.previewUrl, inPortuguese: false }}
              label={fill(t.pipelineVoiceListen, { voice: voice.name })}
              failedText={t.pipelineVoiceSampleFailed}
            />
          ) : (
            <span className="text-[0.87rem] text-muted">{t.pipelineVoiceNoSample}</span>
          )}
          {choice?.offPipeline && choice.chosen === voice.id ? <OffPipelineNotice t={t} voice={voice.name} provider={provider} offPipeline={choice.offPipeline} /> : null}
        </li>
      ))}
    </ul>
  );
}

interface VoiceList {
  configured: boolean;
  voices: PipelineVoice[];
  failure: { result: keyof VoiceDictionary["results"]; status: number | null } | null;
}

/** Read the account voice list through the slice 1b route. Failures use the fixed vocabulary and omit raw provider text. */
function LoadVoices({ t, voiceT, provider, synthesizerId, choice }: { t: AgentsDictionary; voiceT: VoiceDictionary; provider: string; synthesizerId: string; choice: VoiceChoice | undefined }) {
  const errorText = useErrorText();
  const list = useApi<VoiceList>(`/synthesizers/${encodeURIComponent(synthesizerId)}/voices`);
  let state: VoicesState;
  if (list.error && !list.data) {
    const own = list.error instanceof ApiFailure && Object.hasOwn(voiceT.errors, list.error.code) ? voiceT.errors[list.error.code as keyof VoiceDictionary["errors"]] : null;
    state = { state: "failed", text: own ?? errorText(list.error) };
  } else if (!list.data) state = { state: "loading" };
  else {
    const { failure } = list.data;
    const status = failure && failure.status !== null ? ` ${fill(voiceT.status, { status: failure.status })}` : "";
    state = { state: "ready", voices: list.data.voices, failure: failure ? fill(voiceT.voicesFailed, { result: `${voiceT.results[failure.result]}${status}` }) : null };
  }
  return <VoiceRows t={t} provider={provider} state={state} choice={choice} />;
}

/** Only users who can configure these options can load the block's data, as required by the routes. The page also uses these reads in the Engine field (slice 6b). */
export function usePipelineData(canConfigure: boolean, brain: string): PipelineData & { brainModels: unknown; reloadTranscribers(): void; error: unknown } {
  const synthesizers = useApi<PipelineSynthesizer[]>(canConfigure ? "/synthesizers" : null);
  const brains = useApi<PipelineBrainOption[]>(canConfigure ? "/brains" : null);
  const transcribers = useApi<PipelineTranscriber[]>(canConfigure ? "/transcribers" : null);
  const options = conversationalBrains(brains.data);
  // Models for the displayed brain (`shownPieces`). An empty choice uses the first entry. A saved choice
  // outside the list has no model options.
  const chosen = brain === "" ? options[0] : options.find((option) => option.id === brain);
  const models = useApi<unknown>(canConfigure && chosen ? `/brains/${encodeURIComponent(chosen.id)}/models` : null);
  return {
    synthesizers: synthesizers.data,
    brains: brains.data,
    transcribers: transcribers.data,
    brainModels: models.data,
    reloadTranscribers: transcribers.reload,
    error: synthesizers.error ?? transcribers.error ?? brains.error ?? models.error,
  };
}

/** The block uses data loaded by the page and also shows the agent's measured latency. */
export function PipelineBlock({
  t,
  pipeline,
  canConfigure,
  agentId,
  data,
  pieces,
  onPieces,
  engineField,
}: {
  t: AgentsDictionary;
  pipeline: Engine;
  canConfigure: boolean;
  agentId: string | null;
  data: ReturnType<typeof usePipelineData>;
  pieces: PipelinePieces;
  onPieces(next: Partial<PipelinePieces>): void;
  engineField: EngineFieldState;
}) {
  const voiceT = useDict(ptBRVoice, enVoice, esVoice);
  const locale = useLocale();
  // The agent's measured latency (slice 5c). Skip the read for a new agent because it has no calls or
  // measurements yet.
  const latency = useApi<PipelineLatency>(canConfigure && agentId ? `/agents/${encodeURIComponent(agentId)}/pipeline-latency` : null);
  const errorText = useErrorText();
  const failed = data.error ?? latency.error;
  return (
    <PipelinePanel
      t={t}
      voiceT={voiceT}
      locale={locale}
      pipeline={pipeline}
      canConfigure={canConfigure}
      synthesizers={data.synthesizers}
      transcribers={data.transcribers}
      onTranscribersChanged={data.reloadTranscribers}
      brains={data.brains}
      pieces={pieces}
      onPieces={onPieces}
      brainModels={data.brainModels}
      latency={agentId ? latency.data : null}
      engineField={engineField}
      {...(failed && { loadError: errorText(failed) })}
    />
  );
}
