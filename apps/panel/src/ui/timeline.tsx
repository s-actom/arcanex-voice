"use client";

import { ArrowsClockwise, ArrowsLeftRight, BellRinging, CheckCircle, ClockCountdown, Coins, DotsNine, Gauge, type Icon, ListChecks, MinusCircle, PhoneIncoming, PhoneOutgoing, PhoneX, Record as RecordIcon, SealQuestion, WarningOctagon, Wrench, XCircle } from "@phosphor-icons/react";
import Link from "next/link";
import type { ReactNode } from "react";
import en from "../i18n/en/timeline";
import es from "../i18n/es/timeline";
import { fill } from "../i18n/locales";
import ptBR from "../i18n/pt-BR/timeline";
import { useDict, useLocale } from "../i18n/provider";
import { classifyReasonCode } from "./classify-reason";
import { formatClock, formatDateTime, formatMoney, formatPhone } from "./format";
import type { Analyst, CallEvent, FollowUp, Person } from "./types";

type NodeTone = "neutral" | "accent" | "ok" | "fail" | "speech" | "speech-agent";
interface Row {
  key: string;
  at: string;
  tone: NodeTone;
  icon?: Icon;
  side?: "left";
  body: ReactNode;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Pair each `tool_called` with the `tool_result` that answers it and show them together. */
function pairTools(events: CallEvent[]): Array<{ event: CallEvent; result?: CallEvent }> {
  const used = new Set<string>();
  const out: Array<{ event: CallEvent; result?: CallEvent }> = [];
  events.forEach((event, index) => {
    if (used.has(event.id)) return;
    if (event.kind !== "tool_called") return void out.push({ event });
    const result = events.slice(index + 1).find((next) => next.kind === "tool_result" && next.payload.name === event.payload.name && !used.has(next.id));
    if (result) used.add(result.id);
    out.push({ event, result });
  });
  return out;
}

function Card({ title, tone, children }: { title: ReactNode; tone?: "accent" | "fail"; children?: ReactNode }) {
  const border = tone === "accent" ? "border-accent" : tone === "fail" ? "border-fail/50" : "border-line";
  return (
    <div className={`grid max-w-[52ch] gap-1.5 rounded-sm border bg-surface px-4 py-3 ${border}`}>
      <p className="font-bold">{title}</p>
      {children}
    </div>
  );
}

type TimelineDictionary = typeof ptBR;
/** Timeline text for a `drop_follow_up`, showing the action taken or why it was skipped. */
type DropFollowUpShown = keyof TimelineDictionary["events"]["drop_follow_up"]["simulated"];
/** Fixed copy for a callback refusal (`refusalCode`). Map unknown codes to `unknown` without displaying raw text. */
type CallBackRefusalShown = keyof TimelineDictionary["events"]["drop_follow_up_result"]["refusals"];
/** Callback actions in `drop_follow_up_result` (design section 3.7). */
const CALL_BACK_RESULTS = ["call_back_placed", "call_back_refused", "call_back_expired", "call_back_answered", "call_back_not_answered"] as const;
type CallBackResultShown = (typeof CALL_BACK_RESULTS)[number];
const isCallBackResult = (action: unknown): action is CallBackResultShown => (CALL_BACK_RESULTS as readonly unknown[]).includes(action);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "Ligação não analisada: <motivo>" from the `analysis_not_done` payload. Share its message between timeline
 * and call detail so both surfaces show the cap or failure.
 */
export function analysisNotDoneText(e: TimelineDictionary["events"], payload: Record<string, unknown>): string {
  const code = classifyReasonCode(payload);
  const known = Object.hasOwn(e.analysis_not_done_reasons, code) ? e.analysis_not_done_reasons[code] : undefined;
  return fill(e.analysis_not_done, { reason: known ? fill(known, { model: text(payload.model) }) : code });
}

/**
 * Speech filter marks attached to caller utterances (`read` in the payload): "pode ser fundo" and the likely
 * reading. Show these as suggestions and keep the original transcription above.
 */
function SpeechMarks({ read, e, confidence }: { read: unknown; e: TimelineDictionary["events"]; confidence(value: number | null): string }) {
  if (typeof read !== "object" || read === null) return null;
  const marks = read as { background?: { confidence?: unknown }; suggestion?: { term?: unknown; confidence?: unknown } };
  const background = typeof marks.background?.confidence === "number" ? marks.background.confidence : null;
  const suggestion = typeof marks.suggestion?.term === "string" && typeof marks.suggestion.confidence === "number" ? marks.suggestion : null;
  if (background === null && suggestion === null) return null;
  return (
    <div className="mt-1 grid gap-0.5 border-t border-line pt-1 text-[0.8rem] text-muted">
      {background !== null ? <p>{fill(e.speech_marks.background, { confidence: confidence(background) })}</p> : null}
      {suggestion !== null ? <p>{fill(e.speech_marks.suggestion, { term: String(suggestion.term), confidence: confidence(Number(suggestion.confidence)) })}</p> : null}
      <p className="italic">{e.speech_marks.note}</p>
    </div>
  );
}

/** "(escolha do agente)" when the brain that analyzed or failed to analyze the call was the agent's selection. */
const byAgent = (e: TimelineDictionary["events"], payload: Record<string, unknown>): string => (payload.choiceFrom === "agent" ? ` ${e.choice_agent}` : "");

const Quiet = ({ children }: { children: ReactNode }) => <p className="pt-1 text-muted">{children}</p>;
/** Placeholder for text removed at the caller's request (`erased` in the payload). */
const Erased = ({ children }: { children: ReactNode }) => <p className="text-[0.87rem] text-muted italic">{children}</p>;
/** What the simulated call withheld (`withheld` in the payload), including the channel that would have received the notice. */
const Withheld = ({ channels, label }: { channels: unknown; label: string }) =>
  Array.isArray(channels) && channels.length > 0 ? (
    <p className="text-[0.87rem] text-muted">{fill(label, { channels: channels.map((channel) => (channel === "whatsapp" ? "WhatsApp" : String(channel))).join(", ") })}</p>
  ) : null;

/**
 * Build the call timeline from `call_events` events. Utterances read as conversation, with the caller on one
 * side and agent on the other. Other events are milestones with icons.
 */
export function Timeline({
  events,
  live,
  agentName,
  followUps = [],
  people = [],
  analysts,
}: {
  events: CallEvent[];
  live: boolean;
  agentName: string;
  /** Call follow-ups. The event stores only the ID. Read the title and note here. */
  followUps?: FollowUp[];
  /** Names of people referenced in follow-up events, including the owner and the person who closed it. */
  people?: Person[];
  /**
   * Current analysts. Their events store only the objection's `key`, and the panel looks up the current
   * label and guidance (design R6, section 3.5). If that list failed to load, show "uma objeção" without
   * exposing raw `key`.
   */
  analysts?: Analyst[];
}) {
  const t = useDict(ptBR, en, es);
  const locale = useLocale();
  const e = t.events;
  const nameOf = (id: unknown): string => people.find((person) => person.id === id)?.name ?? t.removedPerson;
  const reason = (code: unknown): string => {
    const key = text(code);
    return Object.hasOwn(t.reasons, key) ? t.reasons[key as keyof typeof t.reasons] : key;
  };
  /**
   * Failed pipeline component (`engine_failed`, `call_refused`, and `pipeline_turn_failed`). Build the
   * message from the code. Raw provider text stays out of the timeline. For an unpriced component
   * (`pipeline_piece_unpriced`, 3b-2), name the model. For missing consent (`pipeline_piece_unconfirmed`,
   * section 9.1), show where to confirm. For a simulated component outside tests
   * (`pipeline_piece_test_only`, slice 5c), explain it is test-only. Without `detail`, the component is not
   * installed. Without `piece`, the event is not from the pipeline.
   */
  const pipelineLine = (p: Record<string, unknown>): string | null => {
    const kind = text(p.piece);
    if (kind === "") return null;
    const code = text(p.detail);
    const why =
      text(p.reason) === "pipeline_piece_unpriced"
        ? fill(e.pipeline.unpriced, { model: text(p.model) })
        : text(p.reason) === "pipeline_piece_unconfirmed"
          ? e.pipeline.unconfirmed
          : text(p.reason) === "pipeline_piece_test_only"
          ? e.pipeline.testOnly
          : code === ""
          ? e.pipeline.notInstalled
          : ((Object.hasOwn(e.pipeline.reasons, code) ? e.pipeline.reasons[code] : undefined) ?? e.pipeline.unknown);
    return fill(e.pipeline.line, { piece: (Object.hasOwn(e.pipeline.pieces, kind) ? e.pipeline.pieces[kind] : undefined) ?? kind, id: text(p.pieceId), reason: why });
  };

  /** Format pipeline milliseconds as seconds with up to two decimals. 300 ms becomes "0,3 s". */
  const pipelineSeconds = (ms: unknown): string => (Number(ms) / 1000).toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 2 });

  // After a handoff, the agent's speech includes the speaker ID (`agentId`). Look up the name in the
  // handoff, which records both agents.
  const handoffNames = new Map<string, string>();
  for (const event of events) {
    if (event.kind !== "agent_handoff") continue;
    for (const side of [event.payload.from, event.payload.to]) {
      if (typeof side === "object" && side !== null && "id" in side && "name" in side) handoffNames.set(text(side.id), text(side.name));
    }
  }
  const speakerOf = (payload: Record<string, unknown>): string => (text(payload.agentId) ? handoffNames.get(text(payload.agentId)) : undefined) ?? (agentName || t.speakers.agent);
  const sideName = (side: unknown): string => (typeof side === "object" && side !== null && "name" in side ? text(side.name) : "");

  const objectionOf = (analystId: unknown, key: unknown) => analysts?.find((analyst) => analyst.id === analystId)?.objections.find((objection) => objection.key === key);
  const objectionName = (analystId: unknown, key: unknown): string => objectionOf(analystId, key)?.label ?? (analysts ? e.analyst_objection_removed : e.analyst_objection_unread);
  // Show "Este motor ainda não recebe orientação" once per call, at the first undelivered objection.
  const firstUnsupported = events.find((event) => event.kind === "analyst_guidance" && event.payload.outcome === "engine_unsupported")?.id;

  const confidence = (value: number | null): string => (value ?? 0).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  // A filter read that arrived on time without a note is already marked on the utterance.
  const shown = events.filter((event) => !(event.kind === "caller_speech_read" && event.payload.onTime === true && (event.payload.finished === null || event.payload.finished === undefined)));

  const rows: Row[] = pairTools(shown).map(({ event, result }, index, all): Row => {
    const p = event.payload;
    const base = { key: event.id, at: event.at };
    const previousEvent = all[index - 1]?.event;
    const previous = previousEvent?.kind;
    switch (event.kind) {
      case "transcript_user":
      case "transcript_agent": {
        const user = event.kind === "transcript_user";
        return {
          ...base,
          tone: user ? "speech" : "speech-agent",
          side: user ? "left" : undefined,
          body: (
            <div className={`grid max-w-[46ch] gap-0.5 rounded-md px-4 py-2.5 ${user ? "bg-sunken" : "border border-line bg-surface"}`}>
              {previous !== event.kind || (!user && text(previousEvent?.payload.agentId) !== text(p.agentId)) ? (
                <span className="text-[0.8rem] font-bold text-muted">{user ? t.speakers.user : speakerOf(p)}</span>
              ) : null}
              {p.purged === true ? <p className="text-muted italic">{p.erased === true ? e.transcript_erased : e.transcript_purged}</p> : <p className="leading-relaxed">{text(p.text)}</p>}
              {p.source === "stt" ? <p className="text-[0.8rem] text-muted">{e.transcript_from_recording}</p> : null}
              {user && p.purged !== true ? <SpeechMarks read={p.read} e={e} confidence={confidence} /> : null}
            </div>
          ),
        };
      }
      case "transcription_failed": {
        // The provider returned no transcript for the recording. Keep the reason in the timeline as well as
        // the ledger. The code and HTTP remain available to the operator.
        const code = classifyReasonCode(p);
        const said = e.transcription_failed_body[code];
        return {
          ...base,
          tone: "fail",
          icon: WarningOctagon,
          body: (
            <Card tone="fail" title={e.transcription_failed}>
              <p className="text-muted">{said ? fill(said, { model: text(p.model) }) : e.transcription_failed_unknown}</p>
              {text(p.reason) ? <p className="data text-[0.87rem] text-muted">{text(p.reason)}{typeof p.status === "number" ? ` · HTTP ${p.status}` : ""}</p> : null}
            </Card>
          ),
        };
      }
      case "call_started": {
        const outbound = p.direction === "outbound";
        const said = outbound ? e.call_started_outbound : p.channel === "whatsapp" ? e.call_started_whatsapp : p.channel === "web" ? e.call_started_web : p.channel === "simulated" ? e.call_started_simulated : e.call_started;
        return { ...base, tone: "neutral", icon: outbound ? PhoneOutgoing : PhoneIncoming, body: <Quiet>{said}</Quiet> };
      }
      case "call_answered": {
        // Pipeline startup note (slice 3c-1): elapsed time for each stage and whether the voice key was
        // checked separately.
        const opening = typeof p.opening === "object" && p.opening !== null ? (p.opening as Record<string, unknown>) : undefined;
        const note = opening
          ? [
              fill(e.pipeline.opening, {
                total: pipelineSeconds(opening.totalMs),
                transcriber: pipelineSeconds(opening.transcriberMs),
                fixed: pipelineSeconds(opening.fixedSpeechMs),
                cached: Number(opening.fromCache).toLocaleString(locale),
                count: Number(opening.fixedSpeech).toLocaleString(locale),
              }),
              typeof opening.keyCheckMs === "number" ? fill(e.pipeline.openingKey, { key: pipelineSeconds(opening.keyCheckMs) }) : e.pipeline.openingNoKey,
            ].join(" ")
          : "";
        return { ...base, tone: "ok", icon: CheckCircle, body: <Quiet>{e.call_answered}{note ? ` · ${note}` : ""}</Quiet> };
      }
      case "recording_notice":
        return { ...base, tone: "neutral", icon: RecordIcon, body: <Quiet>{e.recording_notice}{text(p.text) ? `: ${text(p.text)}` : ""}</Quiet> };
      case "tool_called":
      case "tool_result": {
        const outcome = event.kind === "tool_result" ? event : result;
        const failed = outcome?.payload.ok === false;
        // The timeline omits arguments for tools that handle text about the caller.
        const omitted = event.kind === "tool_called" && typeof p.args === "object" && p.args !== null && "omitted" in p.args;
        const hasArgs = event.kind === "tool_called" && !omitted && p.args !== null && p.args !== undefined && Object.keys(p.args).length > 0;
        return {
          ...base,
          tone: failed ? "fail" : "neutral",
          icon: Wrench,
          body: (
            <Card tone={failed ? "fail" : undefined} title={<>{e.tool} <span className="font-medium">{t.names[text(p.name)] ?? text(p.name)}</span></>}>
              <p className={failed ? "text-fail" : "text-muted"}>{outcome ? text(outcome.payload.message) : e.tool_running}</p>
              {text(outcome?.payload.error) ? <p className="text-[0.87rem] text-muted">{e.tool_operator_detail}: <span className="data">{text(outcome?.payload.error)}</span></p> : null}
              {omitted ? <p className="text-[0.87rem] text-muted">{e.tool_args_omitted}</p> : null}
              {p.erased === true || outcome?.payload.erased === true ? <Erased>{e.erased}</Erased> : null}
              {hasArgs ? (
                <details className="text-[0.87rem] text-muted">
                  <summary className="cursor-pointer font-bold hover:text-ink">{e.tool_args}</summary>
                  <pre className="data mt-1.5 overflow-x-auto rounded-xs bg-sunken p-2.5 whitespace-pre-wrap text-ink">{JSON.stringify(p.args, null, 2)}</pre>
                </details>
              ) : null}
            </Card>
          ),
        };
      }
      case "tool_cancelled":
        // The provider canceled the request, such as when a caller interrupts Gemini. Its `tool_result`, if
        // available, shows what ran.
        return { ...base, tone: "neutral", icon: Wrench, body: <Quiet>{fill(e.tool_cancelled, { tool: t.names[text(p.name)] ?? text(p.name) })}</Quiet> };
      case "approval_requested":
        return {
          ...base,
          tone: "accent",
          icon: SealQuestion,
          body: (
            <Card tone="accent" title={e.approval_requested}>
              <p className="text-[1.07rem] leading-snug">{text(p.question)}</p>
              {text(p.context) ? <p className="whitespace-pre-line text-muted">{text(p.context)}</p> : null}
              {p.defaultOnTimeout === "approved" || p.defaultOnTimeout === "denied" ? <p className="text-[0.87rem] text-muted">{e.approval_default[p.defaultOnTimeout]}</p> : null}
              <Withheld channels={p.withheld} label={e.withheld} />
              {p.erased === true ? <Erased>{e.erased}</Erased> : null}
            </Card>
          ),
        };
      case "approval_decided": {
        const outcome = p.outcome === "approved" || p.outcome === "denied" ? p.outcome : "expired";
        const decision = p.decision === "approved" || p.decision === "denied" ? p.decision : undefined;
        return {
          ...base,
          tone: outcome === "approved" ? "ok" : outcome === "denied" ? "fail" : "neutral",
          icon: outcome === "approved" ? CheckCircle : outcome === "denied" ? XCircle : ClockCountdown,
          body: <Card title={e.approval_decided[outcome]}>{outcome === "expired" && decision ? <p className="text-muted">{e.approval_applied[decision]}</p> : null}</Card>,
        };
      }
      case "human_notified":
        return {
          ...base,
          tone: "neutral",
          icon: BellRinging,
          body: (
            <Card title={e.human_notified}>
              <p className="whitespace-pre-line text-muted">{text(p.message) || text(p.body)}</p>
              {Array.isArray(p.channels) && p.channels.length > 0 ? <p className="text-[0.87rem] text-muted">{fill(e.human_notified_channels, { channels: p.channels.join(", ") })}</p> : null}
              <Withheld channels={p.withheld} label={e.withheld} />
              {p.erased === true ? <Erased>{e.erased}</Erased> : null}
            </Card>
          ),
        };
      case "dtmf_sent":
        return { ...base, tone: "neutral", icon: DotsNine, body: <Quiet><span className="font-bold text-ink">{e.dtmf_sent}</span>{text(p.digits) ? <> · <span className="data">{text(p.digits)}</span></> : null}{p.erased === true ? <> · {e.erased}</> : null}</Quiet> };
      case "transfer_started":
        return {
          ...base,
          tone: "accent",
          icon: ArrowsLeftRight,
          body: (
            <Card title={e.transfer_started}>
              {text(p.to) ? <p className="data">{fill(e.transfer_to, { to: formatPhone(text(p.to)) })}</p> : null}
              {/* Keypad menu transfers record `ivr` and translate it into a message. If the agent wrote a reason, show it verbatim. */}
              {text(p.reason) ? <p className="text-muted">{p.reason === "ivr" ? e.transfer_reason_ivr : text(p.reason)}</p> : null}
              {text(p.summary) ? <p className="text-[0.87rem] text-muted">{text(p.summary)}</p> : null}
              {p.erased === true ? <Erased>{e.erased}</Erased> : null}
            </Card>
          ),
        };
      // Keypad menu (#223). Only a key that has an option reaches the timeline (`ivr_option_chosen`).
      // Unmapped keys are never recorded and have nothing to display.
      case "ivr_started":
        return { ...base, tone: "neutral", icon: DotsNine, body: <Quiet>{e.ivr_started}</Quiet> };
      case "ivr_option_chosen": {
        const action = p.action === "agent" || p.action === "transfer" || p.action === "hangup" ? p.action : null;
        const seconds = Math.max(0, Math.round(Number(p.elapsed_ms) / 1000)) || 0;
        return {
          ...base,
          tone: "accent",
          icon: DotsNine,
          body: (
            <Card title={fill(e.ivr_option_chosen, { digit: text(p.digit), label: text(p.label), seconds })}>{action ? <p className="text-muted">{e.ivr_option_action[action]}</p> : null}</Card>
          ),
        };
      }
      case "ivr_no_choice": {
        const attempt = typeof p.attempt === "number" ? p.attempt : 0;
        return { ...base, tone: "neutral", icon: ClockCountdown, body: <Quiet>{fill(p.kind === "invalid" ? e.ivr_no_choice.invalid : e.ivr_no_choice.timeout, { attempt })}</Quiet> };
      }
      case "ivr_failed": {
        const code = text(p.reason);
        const said = Object.hasOwn(e.ivr_failed_reasons, code) ? e.ivr_failed_reasons[code as keyof typeof e.ivr_failed_reasons] : e.ivr_failed_unknown;
        // The two failures requiring a menu change also create a panel notification in the bell.
        const noticed = code === "prompt_unreadable" || code === "no_person_exit";
        return {
          ...base,
          tone: "fail",
          icon: WarningOctagon,
          body: (
            <Card tone="fail" title={e.ivr_failed}>
              <p className="text-muted">{said}</p>
              {noticed ? <p className="text-[0.87rem] font-bold">{e.ivr_failed_notice}</p> : null}
            </Card>
          ),
        };
      }
      case "ivr_ended": {
        const said =
          p.reason === "no_choice"
            ? p.then === "person"
              ? e.ivr_ended.no_choice_person
              : e.ivr_ended.no_choice_hangup
            : p.reason === "option_hangup" || p.reason === "caller_hangup" || p.reason === "stopped"
              ? e.ivr_ended[p.reason]
              : null;
        return { ...base, tone: "neutral", icon: PhoneX, body: <Quiet>{said ?? e.call_ended}</Quiet> };
      }
      case "agent_handoff":
        // Retention or data subject erasure removes the reason and summary, leaving only the transferring
        // and receiving agents on the card.
        return {
          ...base,
          tone: "accent",
          icon: ArrowsLeftRight,
          body: (
            <Card title={fill(e.agent_handoff, { to: sideName(p.to) })}>
              <p className="text-muted">{fill(e.agent_handoff_from, { from: sideName(p.from) })}</p>
              {text(p.reason) ? <p className="text-muted">{text(p.reason)}</p> : null}
              {text(p.summary) ? (
                <details className="text-[0.87rem] text-muted">
                  <summary className="cursor-pointer font-bold hover:text-ink">{e.agent_handoff_summary}</summary>
                  <p className="mt-1 whitespace-pre-line">{text(p.summary)}</p>
                </details>
              ) : null}
            </Card>
          ),
        };
      case "transfer_completed":
        if (p.answered === false) {
          return {
            ...base,
            tone: "fail",
            icon: ArrowsLeftRight,
            body: <Card tone="fail" title={e.transfer_unanswered}>{text(p.status) ? <p className="data text-[0.87rem] text-muted">{text(p.status)}</p> : null}</Card>,
          };
        }
        return { ...base, tone: "ok", icon: ArrowsLeftRight, body: <Quiet>{e.transfer_completed}</Quiet> };
      case "transfer_returned":
        // The preceding event already gives the unanswered transfer's ending state. This one records the
        // return to the agent.
        return { ...base, tone: "accent", icon: ArrowsLeftRight, body: <Quiet>{fill(e.transfer_returned, { status: text(p.status) || "?" })}</Quiet> };
      case "engine_failed":
        return {
          ...base,
          tone: "fail",
          icon: WarningOctagon,
          body: (
            <Card tone="fail" title={e.engine_failed}>
              <p className="text-muted">{e.engine_failed_body}</p>
              {pipelineLine(p) !== null ? (
                <p className="text-muted">{pipelineLine(p)}</p>
              ) : text(p.reason) || text(p.error) ? (
                <p className="data text-[0.87rem] text-muted">{text(p.reason) || text(p.error)}</p>
              ) : null}
            </Card>
          ),
        };
      case "engine_resumed":
        // The engine switched its provider connection and the call continued. Gemini closes connections
        // after about 10 minutes.
        return { ...base, tone: "neutral", icon: ArrowsClockwise, body: <Quiet>{e.engine_resumed}</Quiet> };
      case "turn_latency": {
        // One event per call (item 6 in the second Vapi set). Measure from the end of caller speech to the
        // first agent audio, excluding tool-call turns. `transcript` is Gemini's approximation. With
        // `guardTurns`, show the slowest measured turn and the number of unmeasured turns. With `turns: 0`,
        // show only the unmeasured count.
        const seconds = (ms: unknown): string => (Number(ms) / 1000).toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
        const turns = Number(p.turns);
        const guardTurns = Number(p.guardTurns ?? 0);
        const guard = guardTurns === 1 ? e.turn_latency.guardOne : fill(e.turn_latency.guardMany, { count: guardTurns.toLocaleString(locale) });
        const measured =
          turns > 0
            ? fill(guardTurns > 0 ? e.turn_latency.lineMeasured : e.turn_latency.line, {
                engine: Object.hasOwn(e.turn_latency.engines, text(p.engine)) ? (e.turn_latency.engines[text(p.engine)] ?? text(p.engine)) : text(p.engine),
                p50: seconds(p.p50Ms),
                max: seconds(p.maxMs),
                turns: turns === 1 ? e.turn_latency.turnsOne : fill(e.turn_latency.turnsMany, { count: turns.toLocaleString(locale) }),
              }) + (p.source === "transcript" ? ` ${e.turn_latency.approximate}` : "")
            : "";
        const line = [measured, guardTurns > 0 ? guard : ""].filter(Boolean).join(" ");
        return { ...base, tone: "neutral", icon: ClockCountdown, body: <Quiet>{line}</Quiet> };
      }
      case "call_refused":
        return {
          ...base,
          tone: "fail",
          icon: PhoneX,
          body: (
            <Card tone="fail" title={e.call_refused}>
              <p className="text-muted">{reason(p.reason)}</p>
              {pipelineLine(p) !== null ? <p className="text-muted">{pipelineLine(p)}</p> : null}
            </Card>
          ),
        };
      case "pipeline_turn_latency": {
        // One event per answered pipeline turn (3.5, slice 3c-1) showing stage durations as numbers only.
        const line = [
          fill(e.pipeline.latency, { total: pipelineSeconds(p.totalMs), endpoint: pipelineSeconds(p.endpointMs), brain: pipelineSeconds(p.brainFirstTextMs), voice: pipelineSeconds(p.voiceFirstAudioMs) }),
          p.tool === true ? e.pipeline.latencyTool : "",
          p.endFromArrival === true ? e.pipeline.latencyArrival : "",
        ]
          .filter(Boolean)
          .join(" ");
        return { ...base, tone: "neutral", icon: ClockCountdown, body: <Quiet>{line}</Quiet> };
      }
      case "pipeline_turn_failed":
        // The component failed and the call continued, such as a brain request failure or transcription
        // notice. Only the codes reach the timeline.
        return {
          ...base,
          tone: "fail",
          icon: WarningOctagon,
          body: (
            <Card tone="fail" title={e.pipeline.turnFailed}>
              <p className="text-muted">{pipelineLine(p) ?? e.pipeline.unknown}</p>
              <p className="text-muted">{e.pipeline.turnFailedBody}</p>
            </Card>
          ),
        };
      case "voicemail_left": {
        const seconds = typeof p.recordedSeconds === "number" ? Math.max(0, Math.round(p.recordedSeconds)) : 0;
        const left = p.left === true;
        // Decision 0018, option 2A: transcribe voicemail using the number's agent key. Without an agent
        // there is no key.
        const noKey = left && p.reason === "no_agent";
        return {
          ...base,
          tone: left ? "ok" : "neutral",
          icon: RecordIcon,
          body: (
            <Quiet>
              <span className="font-bold text-ink">{left ? e.voicemail_left : e.voicemail_none}</span>
              {seconds > 0 ? ` · ${fill(e.voicemail_seconds, { seconds })}` : ""}
              {left ? null : ` — ${e.voicemail_none_body}`}
              {noKey ? ` — ${e.voicemail_no_key}` : null}
            </Quiet>
          ),
        };
      }
      case "voicemail_failed":
        return {
          ...base,
          tone: "fail",
          icon: WarningOctagon,
          body: (
            <Card tone="fail" title={e.voicemail_failed}>
              <p className="text-muted">{e.voicemail_failed_body}</p>
              {text(p.reason) ? <p className="data text-[0.87rem] text-muted">{text(p.reason)}</p> : null}
            </Card>
          ),
        };
      case "recording_skipped": {
        const mb = (value: unknown): string => Math.floor(Number(value) / 1e6).toLocaleString(locale);
        const lowDisk = p.reason === "low_disk";
        return {
          ...base,
          tone: "fail",
          icon: RecordIcon,
          body: (
            <Card tone="fail" title={e.recording_skipped}>
              <p className="text-muted">{lowDisk ? fill(e.recording_skipped_low_disk, { free: mb(p.freeBytes), min: mb(p.minFreeBytes) }) : e.recording_skipped_unavailable}</p>
              {!lowDisk && text(p.error) ? <p className="data text-[0.87rem] text-muted">{text(p.error)}</p> : null}
            </Card>
          ),
        };
      }
      case "recording_failed": {
        const body = p.reason === "disk_full" ? e.recording_failed_disk_full : p.reason === "disk_too_slow" ? e.recording_failed_disk_too_slow : e.recording_failed_write_failed;
        return {
          ...base,
          tone: "fail",
          icon: RecordIcon,
          body: (
            <Card tone="fail" title={e.recording_failed}>
              <p className="text-muted">{body}</p>
              {text(p.error) ? <p className="data text-[0.87rem] text-muted">{text(p.error)}</p> : null}
            </Card>
          ),
        };
      }
      case "recording_paused":
        return {
          ...base,
          tone: "neutral",
          icon: RecordIcon,
          body: (
            <Card title={e.recording_paused}>
              <p className="text-muted">{p.by === "human" ? e.recording_paused_human : e.recording_paused_agent}</p>
              {text(p.reason) ? <p className="text-[0.87rem] text-muted">“{text(p.reason)}”</p> : null}
              {p.reasonPurged === true ? <p className="text-[0.87rem] text-muted">{p.erased === true ? e.erased : e.recording_paused_reason_purged}</p> : null}
            </Card>
          ),
        };
      case "recording_saved": {
        // Show the fingerprint prefix on the row. The full value remains available to copy and verify
        // recordings.
        const sha256 = text(p.sha256);
        const size = (Number(p.bytes) / 1e6).toLocaleString(locale, { maximumFractionDigits: 1 });
        // Could not read the file to compute its fingerprint. The recording is saved without a fingerprint
        // (issue 278).
        if (sha256 === "") return { ...base, tone: "neutral", icon: RecordIcon, body: <p className="max-w-[52ch] pt-1 text-muted">{fill(e.recording_saved_no_hash, { size })}</p> };
        return {
          ...base,
          tone: "neutral",
          icon: RecordIcon,
          body: (
            <div className="grid max-w-[52ch] gap-1 pt-1 text-muted">
              <p>{fill(e.recording_saved, { size, hash: sha256.slice(0, 12) })}</p>
              <details className="text-[0.87rem]">
                <summary className="cursor-pointer font-bold hover:text-ink">{e.recording_saved_full}</summary>
                <p className="mt-1.5">{e.recording_saved_body}</p>
                <p className="data mt-1.5 rounded-xs bg-sunken p-2.5 break-all text-ink select-all">{sha256}</p>
              </details>
            </div>
          ),
        };
      }
      case "cost_ceiling_reached":
        return { ...base, tone: "fail", icon: Coins, body: <Card tone="fail" title={e.cost_ceiling_reached}><p className="text-muted">{e.cost_ceiling_body}</p></Card> };
      case "outcome_not_classified": {
        const body = e.outcome_not_classified_body[classifyReasonCode(p)];
        return {
          ...base,
          tone: "fail",
          icon: SealQuestion,
          body: (
            <Card tone="fail" title={`${e.outcome_not_classified}${byAgent(e, p)}`}>
              <p className="text-muted">{body ? fill(body, { model: text(p.model) }) : text(p.reason)}</p>
              {typeof p.status === "number" ? <p className="data text-[0.87rem] text-muted">{fill(e.outcome_not_classified_status, { status: String(p.status) })}</p> : null}
            </Card>
          ),
        };
      }
      case "call_analyzed":
        return { ...base, tone: "ok", icon: Gauge, body: <Quiet><span className="font-bold text-ink">{fill(e.call_analyzed, { score: String(p.score) })}{byAgent(e, p)}</span></Quiet> };
      case "analysis_not_done":
        return {
          ...base,
          tone: "fail",
          icon: Gauge,
          body: (
            <Card tone="fail" title={`${analysisNotDoneText(e, p)}${byAgent(e, p)}`}>
              {typeof p.status === "number" ? <p className="data text-[0.87rem] text-muted">{fill(e.outcome_not_classified_status, { status: String(p.status) })}</p> : null}
            </Card>
          ),
        };
      case "call_ended":
        return { ...base, tone: "neutral", icon: PhoneX, body: <Quiet><span className="font-bold text-ink">{e.call_ended}</span>{reason(p.reason) ? ` · ${reason(p.reason)}` : ""}</Quiet> };
      case "task_queued":
        return { ...base, tone: "neutral", icon: ClockCountdown, body: <Quiet>{e.task_queued}{text(p.title) || text(p.kind) ? `: ${text(p.title) || (t.names[text(p.kind)] ?? text(p.kind))}` : ""}</Quiet> };
      case "follow_up_created":
      case "follow_up_assigned":
      case "follow_up_closed": {
        const followUp = followUps.find((candidate) => candidate.id === p.followUpId);
        const closed = event.kind === "follow_up_closed";
        const status = p.status === "canceled" ? "canceled" : "done";
        const owner = p.ownerUserId === null || p.ownerUserId === undefined ? e.follow_up_team : fill(e.follow_up_owner, { name: nameOf(p.ownerUserId) });
        return {
          ...base,
          tone: closed ? (status === "done" ? "ok" : "neutral") : "accent",
          icon: closed ? (status === "done" ? CheckCircle : XCircle) : ListChecks,
          body: (
            <Card title={closed ? e.follow_up_closed[status] : event.kind === "follow_up_created" ? e.follow_up_created : e.follow_up_assigned}>
              {followUp ? <p className="text-[1.07rem] leading-snug">{followUp.title}</p> : <p className="text-muted italic">{e.follow_up_gone}</p>}
              {closed ? (
                <>
                  {followUp?.closingNote ? <p className="whitespace-pre-line">{followUp.closingNote}</p> : null}
                  <p className="text-[0.87rem] text-muted">{fill(e.follow_up_closed_by, { name: nameOf(p.closedBy) })}</p>
                </>
              ) : (
                <p className="text-[0.87rem] text-muted">
                  {p.reason === "owner_disabled" ? e.follow_up_owner_disabled : owner}
                  {event.kind === "follow_up_created" && text(p.dueAt) ? ` · ${fill(e.follow_up_due, { when: formatDateTime(text(p.dueAt), locale) })}` : ""}
                </p>
              )}
              {followUp ? (
                <Link href="/follow-ups" className="text-[0.87rem] font-bold text-muted underline-offset-4 hover:text-ink hover:underline">
                  {e.follow_up_link}
                </Link>
              ) : null}
            </Card>
          ),
        };
      }
      case "task_finished": {
        const failed = p.outcome === "failed" || text(p.error) !== "";
        return { ...base, tone: failed ? "fail" : "ok", icon: failed ? XCircle : CheckCircle, body: <Quiet>{failed ? e.task_failed : e.task_finished}{text(p.kind) ? `: ${t.names[text(p.kind)] ?? text(p.kind)}` : ""}</Quiet> };
      }
      case "webhook_delivered":
        return { ...base, tone: "ok", icon: CheckCircle, body: <Quiet>{fill(e.webhook_delivered, { name: text(p.name), status: String(p.status) })}</Quiet> };
      case "webhook_failed": {
        // Call report (slice 4 of Vapi research), with the reason code and whether the queue will retry.
        const code = text(p.reason);
        const known = Object.hasOwn(e.webhook_failed_reasons, code) ? e.webhook_failed_reasons[code] : undefined;
        const attempt = { attempt: String(p.attempt) };
        const next = code === "not_registered" || code === "erased" ? null : p.retrying === true ? fill(e.webhook_failed_retrying, attempt) : fill(e.webhook_failed_gave_up, attempt);
        return {
          ...base,
          tone: "fail",
          icon: XCircle,
          body: (
            <Card tone="fail" title={fill(e.webhook_failed, { name: text(p.name) })}>
              <p className="text-muted">{known ? fill(known, { status: String(p.status) }) : code}</p>
              {next ? <p className="text-[0.87rem] text-muted">{next}</p> : null}
            </Card>
          ),
        };
      }
      case "crm_note_sent":
        return { ...base, tone: "ok", icon: CheckCircle, body: <Quiet>{fill(e.crm_note_sent, { status: String(p.status) })}</Quiet> };
      case "crm_note_failed": {
        // Summary as a note in CRM (#330, slice 3), with the reason code and whether the queue will retry.
        const code = text(p.reason);
        const known = Object.hasOwn(e.crm_note_failed_reasons, code) ? e.crm_note_failed_reasons[code] : undefined;
        const attempt = { attempt: String(p.attempt) };
        const final = ["no_conversation", "no_whatsapp", "uncertain", "off", "erased", "no_number"].includes(code);
        const next = final ? null : p.retrying === true ? fill(e.crm_note_failed_retrying, attempt) : fill(e.crm_note_failed_gave_up, attempt);
        return {
          ...base,
          tone: "fail",
          icon: XCircle,
          body: (
            <Card tone="fail" title={e.crm_note_failed}>
              <p className="text-muted">{known ? fill(known, { status: String(p.status) }) : code}</p>
              {next ? <p className="text-[0.87rem] text-muted">{next}</p> : null}
            </Card>
          ),
        };
      }
      case "crm_note_skipped":
        // The connector no longer points to CRM, so the option is effectively disabled. Treat this as a
        // disabled feature rather than a failure.
        return { ...base, tone: "neutral", icon: MinusCircle, body: <Quiet>{e.crm_note_skipped}</Quiet> };
      case "caller_unanswered": {
        // The silence guard acted because noise kept the provider from detecting when the caller stopped
        // speaking.
        const said = p.action === "asked_to_repeat" ? e.caller_unanswered.asked_to_repeat : e.caller_unanswered.turn_closed;
        const seconds = (Number(p.waitedMs) / 1000).toLocaleString(locale, { maximumFractionDigits: 1 });
        return { ...base, tone: "neutral", icon: ClockCountdown, body: <Quiet>{fill(said, { seconds })}</Quiet> };
      }
      case "caller_idle": {
        // The agent finished speaking and the caller stayed silent. The guard prompted, reminded, or ended
        // the call.
        const said = p.action === "ended" ? e.caller_idle.ended : p.action === "asked_again" ? e.caller_idle.asked_again : e.caller_idle.asked;
        const seconds = (Number(p.silentMs) / 1000).toLocaleString(locale, { maximumFractionDigits: 1 });
        return { ...base, tone: "neutral", icon: ClockCountdown, body: <Quiet>{fill(said, { seconds })}</Quiet> };
      }
      case "transcript_discarded": {
        // The transcript only echoed the agent's vocabulary prompt, so it was discarded as caller speech.
        // The payload records only the word count, without the echoed text.
        const words = typeof p.words === "number" ? p.words : 0;
        return { ...base, tone: "neutral", icon: MinusCircle, body: <Quiet>{fill(e.transcript_discarded, { words })}</Quiet> };
      }
      case "caller_audio_missing": {
        // The WhatsApp call remained connected without caller sound. Warn without marking it as a failure
        // because a silent caller can trigger it too when WhatsApp sends exact silence.
        const seconds = Number(p.connectedSeconds).toLocaleString(locale, { maximumFractionDigits: 1 });
        return { ...base, tone: "neutral", icon: ClockCountdown, body: <Quiet>{fill(e.caller_audio_missing, { seconds })}</Quiet> };
      }
      case "memory_loaded":
        // Store the IDs and size. Note text remains in its table so retention can remove it.
        return {
          ...base,
          tone: "neutral",
          icon: ListChecks,
          body: <Quiet>{fill(e.memory_loaded, { notes: Array.isArray(p.noteIds) ? p.noteIds.length : 0, followUps: Array.isArray(p.followUpIds) ? p.followUpIds.length : 0, chars: typeof p.chars === "number" ? p.chars : 0 })}</Quiet>,
        };
      case "analyst_read": {
        // Events keep only counts and the objection key without caller text. The panel replaces the key with
        // the current label.
        if (p.onTime !== true) {
          const code = text(p.failure);
          const known = Object.hasOwn(e.analyst_read.failures, code) ? e.analyst_read.failures[code] : undefined;
          return { ...base, tone: "neutral", icon: Gauge, body: <Quiet>{fill(e.analyst_read.failed, { reason: known ? fill(known, { model: text(p.model) }) : code })}</Quiet> };
        }
        const percent = (value: unknown): string => Math.round(Number(value) * 100).toString();
        const temperature = typeof p.temperature === "object" && p.temperature !== null ? (p.temperature as Record<string, unknown>) : null;
        const objection = typeof p.objection === "object" && p.objection !== null ? (p.objection as Record<string, unknown>) : null;
        const parts = [e.analyst_read.read];
        if (temperature) parts.push(fill(e.analyst_read.temperature, { score: Number(temperature.score).toLocaleString(locale, { maximumFractionDigits: 1 }), confidence: percent(temperature.confidence) }));
        if (objection && objection.key === null) parts.push(e.analyst_read.objectionOutside);
        else if (objection && text(objection.key) !== "none") {
          const said = Number(objection.confidence) >= 0.8 ? e.analyst_read.objection : e.analyst_read.objectionBelowCut;
          parts.push(fill(said, { objection: objectionName(p.analystId, objection.key), confidence: percent(objection.confidence) }));
        } else if (objection) parts.push(e.analyst_read.noObjection);
        return { ...base, tone: "neutral", icon: Gauge, body: <Quiet>{parts.join(" ")}</Quiet> };
      }
      case "analyst_guidance": {
        const outcome = p.outcome === "delivered" || p.outcome === "stale" ? p.outcome : "engine_unsupported";
        const said = fill(e.analyst_guidance[outcome], { objection: objectionName(p.analystId, p.objection) });
        // Show the delivered guidance from the current record with its limit beside it.
        const current = outcome === "delivered" ? objectionOf(p.analystId, p.objection) : undefined;
        return {
          ...base,
          tone: outcome === "delivered" ? "accent" : "neutral",
          icon: SealQuestion,
          body: (
            <div className="grid max-w-[52ch] gap-1 pt-1 text-muted">
              <p>{said}</p>
              {outcome === "engine_unsupported" && event.id === firstUnsupported ? <p>{e.analyst_guidance.engineUnsupportedWhy}</p> : null}
              {current ? (
                <>
                  <p className="text-ink">{fill(e.analyst_guidance.current, { guidance: current.guidance })}</p>
                  <p className="text-[0.8rem] italic">{e.analyst_guidance.currentNote}</p>
                </>
              ) : null}
            </div>
          ),
        };
      }
      case "analyst_guidance_leaked":
        return { ...base, tone: "fail", icon: WarningOctagon, body: <Quiet>{fill(e.analyst_guidance_leaked, { objection: objectionName(p.analystId, p.objection) })}</Quiet> };
      case "drop_follow_up": {
        // Use structured fields for the case and what happened or would have happened in a simulation.
        const what = p.case === "engine_failed" ? e.drop_follow_up.engine_failed : e.drop_follow_up.call_dropped;
        // Use separate copy for scheduling and refusal reasons in `call_back` mode. The WhatsApp message
        // would refer to a message that was never sent.
        const callBack = p.mode === "call_back";
        const skipped = p.action === "skipped" && (p.reason === "do_not_call" || p.reason === "mode_unavailable" || p.reason === "recent_follow_up" || p.reason === "org_limit") ? p.reason : null;
        const action: DropFollowUpShown =
          p.action === "whatsapp_queued"
            ? "whatsapp_queued"
            : p.action === "call_back_scheduled"
              ? "call_back_scheduled"
              : callBack && (skipped === "do_not_call" || skipped === "mode_unavailable" || skipped === "recent_follow_up")
                ? `call_back_${skipped}`
                : skipped ?? "task_opened";
        const done = p.simulated === true ? e.drop_follow_up.simulated[action] : e.drop_follow_up[action];
        return { ...base, tone: "accent", icon: PhoneX, body: <Quiet><span className="font-bold text-ink">{what}</span> {done}</Quiet> };
      }
      case "drop_follow_up_result": {
        if (isCallBackResult(p.action)) {
          // Callback (section 3.7). Each action has its own message using only fixed fields such as attempt,
          // code, and cost. Link to the callback when it exists. Exclude conversation content.
          const r = e.drop_follow_up_result;
          const attempt = typeof p.attempt === "number" ? p.attempt : 1;
          const code = text(p.refusalCode);
          const refusal: CallBackRefusalShown = Object.hasOwn(r.refusals, code) ? (code as CallBackRefusalShown) : "unknown";
          const said = fill(r[p.action], { attempt, reason: r.refusals[refusal] });
          const cost = typeof p.costCents === "number" ? fill(r.cost, { cost: formatMoney(p.costCents, locale) }) : null;
          const callId = text(p.callId);
          const good = p.action === "call_back_answered" || p.action === "call_back_placed";
          return {
            ...base,
            tone: good ? "ok" : p.action === "call_back_not_answered" ? "neutral" : "fail",
            icon: p.action === "call_back_placed" ? PhoneOutgoing : good ? CheckCircle : XCircle,
            body: (
              <Quiet>
                {said}
                {cost ? ` ${cost}` : null}
                {UUID.test(callId) ? (
                  <>
                    {" "}
                    <Link href={`/calls/${callId}`} className="font-bold text-ink underline-offset-4 hover:underline">
                      {r.link}
                    </Link>
                  </>
                ) : null}
              </Quiet>
            ),
          };
        }
        // The caller message was sent, failed to send, or was blocked by the do-not-call list at delivery
        // time.
        const sent = p.action === "whatsapp_sent";
        const doNotCall = p.action === "whatsapp_do_not_call";
        const r = e.drop_follow_up_result;
        return {
          ...base,
          tone: sent ? "ok" : doNotCall ? "neutral" : "fail",
          icon: sent ? CheckCircle : doNotCall ? PhoneX : XCircle,
          body: <Quiet>{sent ? r.whatsapp_sent : doNotCall ? r.whatsapp_do_not_call : r.whatsapp_failed}</Quiet>,
        };
      }
      case "caller_speech_read": {
        // Show only filter results that did not become utterance marks: a late decision ("terminou" after
        // the turn), a timed-out request, and a filter that failed to start. They had no effect on the call.
        const finished = typeof p.finished === "object" && p.finished !== null && "confidence" in p.finished ? Number(p.finished.confidence) : null;
        const code = text(p.failure);
        const known = Object.hasOwn(e.caller_speech_read.reasons, code) ? e.caller_speech_read.reasons[code as keyof typeof e.caller_speech_read.reasons] : code;
        const said = p.onTime === true ? fill(e.caller_speech_read.finished, { confidence: confidence(finished) }) : code === "late" ? e.caller_speech_read.late : fill(e.caller_speech_read.failed, { reason: known });
        return { ...base, tone: "neutral", icon: SealQuestion, body: <Quiet>{said}</Quiet> };
      }
      case "transcriber_failed": {
        // The call continued with the engine after skipping the transcription component. The timeline gets
        // only the reason code. Provider text stays in the voice process log.
        const said = e.transcriber_failed.reason[text(p.reason)] ?? e.transcriber_failed.unknown;
        return {
          ...base,
          tone: "fail",
          icon: WarningOctagon,
          body: (
            <Card tone="fail" title={e.transcriber_failed.title}>
              <p className="text-muted">{said} {e.transcriber_failed.continued}</p>
              {text(p.transcriber) ? <p className="data text-[0.87rem] text-muted">{text(p.transcriber)}</p> : null}
            </Card>
          ),
        };
      }
      default:
        return { ...base, tone: "neutral", body: <Quiet>{e.unknown} <span className="data">{event.kind}</span></Quiet> };
    }
  });

  if (rows.length === 0 && !live) return <p className="text-muted">{t.empty}</p>;

  return (
    <ol className="thread" data-live={live}>
      {rows.map((row) => {
        const IconComponent = row.icon;
        return (
          <li key={row.key} className="thread-row" data-side={row.side}>
            <span className="thread-node" data-tone={row.tone}>
              {IconComponent ? <IconComponent size={16} weight="duotone" aria-hidden /> : null}
            </span>
            <div className="thread-body">{row.body}</div>
            <time className="thread-time data" dateTime={row.at}>
              {formatClock(row.at, locale)}
            </time>
          </li>
        );
      })}
      {live ? (
        <li className="thread-row">
          <span className="thread-node" data-tone="accent">
            <span className="live-dot" />
          </span>
          <div className="thread-body grid gap-0.5 pt-1">
            <p className="font-bold text-accent-strong">{t.live}</p>
            <p className="text-[0.87rem] text-muted">{t.liveHint}</p>
          </div>
        </li>
      ) : null}
    </ol>
  );
}
