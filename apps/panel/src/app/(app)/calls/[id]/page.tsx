"use client";

import { ArrowLeft } from "@phosphor-icons/react";
import Link from "next/link";
import { use, useState, type ReactNode } from "react";
import enCommon from "../../../../i18n/en/common";
import en from "../../../../i18n/en/timeline";
import esCommon from "../../../../i18n/es/common";
import es from "../../../../i18n/es/timeline";
import { fill } from "../../../../i18n/locales";
import ptBRCommon from "../../../../i18n/pt-BR/common";
import ptBR from "../../../../i18n/pt-BR/timeline";
import { useDict, useLocale } from "../../../../i18n/provider";
import { api, useApi } from "../../../../ui/api";
import { useErrorText } from "../../../../ui/errors";
import { formatCaller, formatDateTime, formatDuration, formatMoney, secondsBetween } from "../../../../ui/format";
import { Badge, Button, Notice, Skeleton, TextInput, type Tone } from "../../../../ui/kit";
import { useLive, useNow } from "../../../../ui/live";
import { useCanConfigure } from "../../../../ui/me";
import { lastTemperature } from "../../../../ui/temperature";
import { Timeline } from "../../../../ui/timeline";
import { transcribeAlsoClassifies } from "../../../../ui/transcription";
import { Amount } from "../../costs/amount-view";
import { PieceCosts } from "./piece-costs";
import { AnalysisSection } from "./analysis-section";
import { CallerHistorySection } from "./caller-history-section";
import { ShareSection } from "./share-section";
import type { Analyst, CallDetail, CallerHistory, CallEvent, CallStatus, Engine, FollowUpList, Setting } from "../../../../ui/types";

const STATUS_TONE: Record<CallStatus, Tone> = { ringing: "accent", in_progress: "accent", transferred: "ok", completed: "neutral", failed: "fail", refused: "warn" };

export default function CallPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useDict(ptBR, en, es);
  const common = useDict(ptBRCommon, enCommon, esCommon);
  const locale = useLocale();
  const errorText = useErrorText();
  const now = useNow();
  const call = useApi<CallDetail>(`/calls/${id}`);
  const events = useApi<CallEvent[]>(`/calls/${id}/events`);
  const engines = useApi<Engine[]>("/engines");
  // The timeline reads objection labels and guidance from the current analyst configuration.
  const analysts = useApi<Analyst[]>("/analysts");
  const followUps = useApi<FollowUpList>(`/follow-ups?callId=${id}`);
  const callerHistory = useApi<CallerHistory>(`/calls/${id}/caller-history`);
  const transcription = useApi<Setting<boolean>>("/settings/calls.transcription_enabled");
  const outcomeEnabled = useApi<Setting<boolean>>("/settings/calls.outcome_enabled");
  const analysisEnabled = useApi<Setting<boolean>>("/settings/calls.analysis_enabled");
  const canConfigure = useCanConfigure();
  useLive((signal) => {
    if (signal.callId !== id) return;
    call.reload();
    events.reload();
    followUps.reload();
  });

  const back = (
    <Link href="/calls" className="inline-flex items-center gap-1.5 justify-self-start text-[0.93rem] font-bold text-muted hover:text-ink">
      <ArrowLeft size={16} weight="bold" aria-hidden />
      {t.back}
    </Link>
  );
  if (call.error && !call.data) {
    return (
      <>
        {back}
        <Notice tone="fail">{call.error.code === "not_found" ? t.notFound : errorText(call.error)}</Notice>
      </>
    );
  }
  if (!call.data) return <Skeleton lines={5} />;

  const data = call.data;
  const live = data.status === "ringing" || data.status === "in_progress";
  // Offer recording transcription only for a finished call with no speech text and with the option enabled.
  const silent = events.data !== undefined && !events.data.some((event) => event.kind === "transcript_user" || event.kind === "transcript_agent");
  const offerTranscription = !live && silent && canConfigure && transcription.data?.value === true;
  // Transcription requeues the summary. If outcome or analysis is enabled, the summary queues paid
  // classification, so warn next to the button before the click as well as recording it in the ledger
  // afterward.
  const classificationWarning = transcribeAlsoClassifies({ outcome: outcomeEnabled.data?.value === true, analysis: analysisEnabled.data?.value === true });
  const temperature = events.data ? lastTemperature(events.data) : null;
  const seconds = secondsBetween(data.answeredAt ?? data.startedAt, data.endedAt ?? now);
  const facts: Array<[string, ReactNode, boolean]> = [
    [t.facts.agent, data.agentName ?? common.noAgent, false],
    [t.facts.engine, engines.data?.find((engine) => engine.id === data.engine)?.label ?? data.engine ?? "", false],
    [t.facts.duration, formatDuration(seconds), true],
    // Use the same amount as Costs. Zero with unmeasured entries may still have cost, and mark estimated
    // amounts.
    [t.facts.cost, <Amount key="cost" cents={data.costCents} unmeasuredCount={data.unmeasuredCount} estimatedCount={data.estimatedCount} />, true],
    [t.facts.started, formatDateTime(data.startedAt, locale), true],
  ];

  return (
    <>
      <header className="grid gap-5">
        {back}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="data text-[1.75rem] leading-tight font-medium tracking-[-0.02em]">{formatCaller(data, common)}</h1>
          <Badge tone={STATUS_TONE[data.status]} live={live}>
            {common.callStatus[data.status]}
          </Badge>
          {temperature ? (
            <span title={t.temperatureBadgeHint}>
              <Badge tone={temperature.score >= 4 ? "ok" : temperature.score <= 2 ? "warn" : "neutral"}>
                {fill(t.temperatureBadge, { score: temperature.score.toLocaleString(locale, { maximumFractionDigits: 1 }) })}
              </Badge>
            </span>
          ) : null}
          <span className="text-muted">{t.direction[data.direction]}{data.channel === "phone" ? "" : ` · ${common.channel[data.channel]}`}</span>
        </div>
        {data.callBackOf ? (
          // For a callback after a dropped call, identify the original call and link back to it.
          <p className="text-muted">
            {data.callBackOfStartedAt ? fill(t.callBackOf, { time: formatDateTime(data.callBackOfStartedAt, locale) }) : t.callBackOfUnknown}{" "}
            <Link href={`/calls/${data.callBackOf}`} className="font-bold text-ink underline-offset-4 hover:underline">
              {t.callBackOfLink}
            </Link>
          </p>
        ) : null}
        {/* Show metrics inline with dividers instead of using a card grid. */}
        <dl className="grid grid-cols-2 gap-4 border-y border-line py-4 sm:flex sm:flex-wrap">
          {facts.map(([label, value, mono]) => (
            <div key={label} className="grid min-w-[9rem] gap-0.5 border-line sm:pr-6 sm:not-last:mr-6 sm:not-last:border-r">
              <dt className="text-[0.8rem] font-bold text-muted">{label}</dt>
              <dd className={`${mono ? "data" : ""} ${live && label === t.facts.duration ? "text-accent-strong" : ""}`}>
                {value}
                {label === t.facts.cost && data.costCeilingCents ? <span className="ml-2 font-sans text-[0.8rem] text-muted">{fill(t.facts.ceiling, { value: formatMoney(data.costCeilingCents, locale) })}</span> : null}
                {/* Show each agent's cost when a call had a handoff. Single-agent calls keep the standard view. */}
                {label === t.facts.cost && data.costByAgent.length > 1 ? (
                  <ul className="mt-1 grid gap-0.5 font-sans text-[0.8rem] text-muted">
                    <li>{t.facts.byAgent}</li>
                    {data.costByAgent.map((row) => (
                      <li key={row.agentId ?? "deleted"}>
                        {row.name ?? t.facts.deletedAgent} · <span className="data">
                          <Amount cents={row.costCents} unmeasuredCount={row.unmeasuredCount} estimatedCount={row.estimatedCount} />
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {/* Show component costs for Pipeline calls. Direct-engine calls keep their existing view. */}
                {label === t.facts.cost && data.costByPiece.length > 0 ? <PieceCosts rows={data.costByPiece} /> : null}
              </dd>
            </div>
          ))}
        </dl>
      </header>

      <CallerHistorySection history={callerHistory.data} t={t} common={common} locale={locale} onChanged={callerHistory.reload} />

      {data.outcome ? (
        <section className="grid max-w-[72ch] gap-1.5">
          <h2 className="text-[0.8rem] font-bold text-muted">{t.outcomeTitle}</h2>
          <p className="flex flex-wrap items-baseline gap-2">
            <span className="rounded-full border border-line px-2 py-0.5 text-[0.8rem] font-bold">{(t.outcomes as Record<string, string>)[data.outcome] ?? t.outcomes.unknown}</span>
            {typeof data.outcomeConfidence === "string" ? (
              <span className="text-[0.8rem] text-muted">{fill(t.outcomeConfidence, { value: String(Math.round(Number(data.outcomeConfidence) * 100)) })}</span>
            ) : null}
          </p>
          {data.outcomeEvidence ? <p className="text-[0.8rem] leading-relaxed text-muted">“{data.outcomeEvidence}”</p> : null}
        </section>
      ) : null}

      <AnalysisSection call={data} events={events.data} enabled={analysisEnabled.data?.value === true} live={live} t={t} />

      {data.summary || data.summaryPurged || !live ? (
        <section className="grid max-w-[72ch] gap-1.5">
          <h2 className="text-[0.8rem] font-bold text-muted">{t.summaryTitle}</h2>
          <p className={data.summary ? "text-[1.07rem] leading-relaxed whitespace-pre-line" : "text-muted italic"}>
            {data.summary ?? (data.summaryPurged ? t.summaryPurged : t.summaryPending)}
          </p>
        </section>
      ) : null}

      {/* Voicemail has no team member on the line to receive a request to stop recording. The caller heard the notice and can hang up. */}
      {live && data.voicemail ? null : live ? (
        <StopRecording
          id={id}
          title={t.stopRecordingTitle}
          why={t.stopRecordingWhy}
          send={t.stopRecordingSend}
          results={{ stopped: t.stopRecordingStopped, already_stopped: t.stopRecordingAlready, not_recording: t.stopRecordingNotRecording }}
          hint={t.stopRecordingHint}
        />
      ) : (
        <Recording id={id} title={t.recordingTitle} missing={t.recordingMissing}>
          {offerTranscription ? (
            <Transcribe
              id={id}
              title={t.transcribeTitle}
              hint={t.transcribeHint}
              warning={classificationWarning ? t.transcribeAlsoClassifies : null}
              send={t.transcribeSend}
              onDone={() => {
                call.reload();
                events.reload();
              }}
            />
          ) : null}
          {canConfigure ? <ShareSection id={id} /> : null}
        </Recording>
      )}

      {events.error && !events.data ? <Notice tone="fail">{errorText(events.error)}</Notice> : null}
      {/* Wait for analyst configuration or its error so the objection label does not flash as "fora do cadastro". */}
      {events.data && (analysts.data || analysts.error) ? (
        <Timeline events={events.data} live={live} agentName={data.agentName ?? ""} followUps={followUps.data?.items} people={followUps.data?.people} analysts={analysts.data} />
      ) : (
        <Skeleton lines={4} />
      )}
    </>
  );
}

/**
 * Show the recording when it exists and say when no file is available, such as for an old call or when
 * recording was disabled. Offer `children` (transcription) only when the file is available.
 */
function Recording({ id, title, missing, children }: { id: string; title: string; missing: string; children?: ReactNode }) {
  const [absent, setAbsent] = useState(false);
  return (
    <section className="grid max-w-[72ch] gap-1.5">
      <h2 className="text-[0.8rem] font-bold text-muted">{title}</h2>
      {absent ? <p className="text-muted">{missing}</p> : <audio controls preload="metadata" src={`/api/v1/calls/${id}/recording`} onError={() => setAbsent(true)} className="w-full" />}
      {absent ? null : children}
    </section>
  );
}

/**
 * Request transcription for a recording without text. The transcript appears in the timeline. On failure
 * report the reason, such as a missing key, expired retention, reaching the cap, or no speech.
 */
function Transcribe({ id, title, hint, warning, send, onDone }: { id: string; title: string; hint: string; warning: string | null; send: string; onDone(): void }) {
  const errorText = useErrorText();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const request = (): void => {
    setSending(true);
    setError(null);
    void api(`/calls/${id}/transcription`, { method: "POST" })
      .then(onDone)
      .catch((failure: unknown) => setError(errorText(failure)))
      .finally(() => setSending(false));
  };

  return (
    <div className="grid gap-1.5 pt-2">
      <p className="font-bold">{title}</p>
      <p className="text-[0.85rem] text-muted">{hint}</p>
      <div>
        <Button variant="secondary" busy={sending} onClick={request}>
          {send}
        </Button>
      </div>
      {warning ? <p className="text-[0.85rem] text-muted">{warning}</p> : null}
      {error ? <Notice tone="fail">{error}</Notice> : null}
    </div>
  );
}

type RecordingStop = "stopped" | "already_stopped" | "not_recording";

/**
 * During a call, the operator can ask to stop recording on behalf of the caller. The panel reports whether
 * the voice process stopped, had already stopped, or was not recording. The request itself remains on the
 * recording as evidence.
 */
function StopRecording({ id, title, why, send, results, hint }: { id: string; title: string; why: string; send: string; results: Record<RecordingStop, string>; hint: string }) {
  const errorText = useErrorText();
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<RecordingStop | null>(null);
  const [error, setError] = useState<string | null>(null);

  const request = (): void => {
    setSending(true);
    setError(null);
    void api<{ recording: RecordingStop }>(`/calls/${id}/recording/pause`, { method: "POST", body: { reason: reason.trim() || null } })
      .then((answer) => setOutcome(answer.recording))
      .catch((failure: unknown) => setError(errorText(failure)))
      .finally(() => setSending(false));
  };

  return (
    <section className="grid max-w-[72ch] gap-1.5">
      <h2 className="text-[0.8rem] font-bold text-muted">{title}</h2>
      {outcome ? (
        <Notice tone={outcome === "stopped" ? "ok" : "neutral"}>{results[outcome]}</Notice>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <TextInput
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={300}
            placeholder={why}
            aria-label={why}
            className="min-w-[16rem] flex-1"
          />
          <Button variant="secondary" busy={sending} onClick={request}>
            {send}
          </Button>
        </div>
      )}
      {error ? <Notice tone="fail">{error}</Notice> : null}
      <p className="text-[0.85rem] text-muted">{hint}</p>
    </section>
  );
}
