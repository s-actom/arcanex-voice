import { CALL_BACK_COLUMNS, CALL_BACK_INTERVAL_MINUTES, CALLER_MESSAGE_ORG_PER_DAY, CALLER_MESSAGE_ORG_PER_HOUR, callerMessageBlock, createFollowUp, dropFollowUpDefaultMessage, enqueueTask, lockCall, OPEN_TURNS, organizationLimits, recordEvent, scheduleCallBack, settleCallBack, spendCapReached, withOrg, type CallBackRow, type DropFollowUpMode, type OpenTurn, type OrgQuery } from "@deskvoice/core";
import type { Routine } from "../types";

/**
 * O supervisor de regras fixas (desenho 2026-11-13-equipe-de-agentes-e-memoria, seção 4.4; registro
 * 0020, escolha 5A). Roda no fim de toda ligação, junto com `summarize_call`, e abre **uma**
 * pendência "Retornar para <número>: <o caso>" quando a ligação terminou sem próximo passo num dos
 * quatro casos abaixo. Não chama modelo e não gasta: só lê os eventos da chamada.
 *
 * Nada do que foi dito na ligação entra na pendência. A rotina nem lê a transcrição, o resumo da
 * passagem, o `reason` ou o texto das ferramentas: lê só o tipo do evento e campos estáveis (nome da
 * ferramenta, `ok`, o motivo da recusa, o id da aprovação). O título e os detalhes são texto fixo,
 * um por caso. A fala de quem ligou é dado, nunca instrução.
 *
 * O caso 5, `call_dropped` (desenho 2026-11-16-follow-up-da-ligacao-que-caiu, seções 2 e 3.3), é a
 * ligação recebida e atendida que caiu: quem ligou desligou com a vez aberta (`caller_waiting` ou
 * `tool_running`), quem ligou desligou depois do "pode repetir?" sem falar de novo (condição 2(c),
 * decisão de 17/11), ou o sistema falhou (`internal_error`, que fica fora do caso 1). Ele e o caso 1
 * seguem o modo do agente que atendeu
 * (`agents.drop_follow_up`): em `off`, o padrão, o caso 1 abre a pendência como sempre e o caso 5 não
 * faz nada, e a revisão é a de antes; em `task`, os dois abrem; em `whatsapp` (fatia 2, seção 3.5),
 * os dois mandam ao número de quem ligou o texto fixo do agente, pela fila de avisos, e a pendência
 * fica de reserva para quando a mensagem não pode sair; em `call_back` (fatia 3, seção 3.6), os dois
 * agendam uma religação, conferida de novo pela política de saída na hora de discar, e a pendência fica
 * de reserva para quando a religação não acontece.
 *
 * A revisão de uma religação (`calls.call_back_of` não nulo) **não aplica a seção 2**: religação nunca
 * gera religação. Ela só grava o resultado na ligação original e decide o que vem depois
 * (`reviewCallBack`).
 */

export const REVIEW_CASES = ["engine_failed", "transfer_failed", "caller_hung_up_waiting", "whatsapp_not_sent", "call_dropped"] as const;
export type ReviewCase = (typeof REVIEW_CASES)[number];

/** Fixed system wording for each case's title and details. */
export const CASE_PHRASE: Record<ReviewCase, string> = {
  engine_failed: "the voice engine dropped or was not ready",
  transfer_failed: "the transfer to a person failed",
  caller_hung_up_waiting: "the caller hung up while waiting for approval",
  whatsapp_not_sent: "the WhatsApp message was not sent",
  call_dropped: "the call dropped mid-conversation",
};

/** The agent's mode applies only to dropped-call cases from section 2 of the design. */
const DROP_CASES: ReadonlySet<ReviewCase> = new Set<ReviewCase>(["engine_failed", "call_dropped"]);

export const reviewTitle = (caller: string, found: ReviewCase): string => `Call back ${caller}: ${CASE_PHRASE[found]}`;

/**
 * Fixed fallback text for `whatsapp` mode when delivery to the caller fails (section 3.4 of the
 * design).
 */
export const CALLER_MESSAGE_FAILED_PHRASE = "the message to the caller was not sent";
export const callerMessageFailedTitle = (caller: string): string => `Call back ${caller}: ${CALLER_MESSAGE_FAILED_PHRASE}`;
export const CALLER_MESSAGE_FAILED_DETAILS =
  "Automatically opened because the call dropped and the WhatsApp message to the caller was not sent. Check the call timeline.";

/** One caller message per number every 24 hours within the organization (section 3.3 of the design). */
export const CALLER_MESSAGE_EVERY_MS = 24 * 60 * 60 * 1000;
/**
 * The organization cap (`CALLER_MESSAGE_ORG_PER_HOUR` and `_PER_DAY` in core) uses a rolling
 * 60-minute window.
 */
const HOUR_MS = 60 * 60 * 1000;

/** Fixed fallback text when the message would exceed the organization cap. */
export const ORG_LIMIT_PHRASE = "the message to the caller exceeded the organization’s limit";
export const orgLimitTitle = (caller: string): string => `Call back ${caller}: ${ORG_LIMIT_PHRASE}`;
export const ORG_LIMIT_DETAILS =
  "Automatically opened because the call dropped and the organization’s message limit prevented sending a WhatsApp message. Check the call timeline.";
/**
 * Fixed details for each case. Case 1 gets its own wording after a transfer because a person may
 * have answered without confirmation reaching the system.
 */
export const TRANSFERRED_DETAILS =
  "Automatically opened because the voice engine dropped or was not ready. The call was transferred, but there is no confirmation that someone answered. Check the call timeline.";
export const reviewDetails = (found: ReviewCase, transferred = false): string =>
  found === "engine_failed" && transferred
    ? TRANSFERRED_DETAILS
    : `Automatically opened because ${CASE_PHRASE[found]} and no one took the next step. Check the call timeline.`;

/**
 * `call_refused` codes for an unavailable engine (the `connectEngine` path in `call-session.ts` ).
 * Policy refusals do not count.
 */
const ENGINE_REFUSALS: ReadonlySet<string> = new Set(["engine_not_configured", "engine_not_responding", "engine_refused"]);

/** Includes only stable event fields, without free text. */
export interface ReviewEvent {
  kind: string;
  /** `payload.name` de `tool_result`. */
  name: string | null;
  /** `payload.ok` de `tool_result`. */
  ok: boolean | null;
  /** `payload.reason` in `call_refused` is a code such as `engine_not_configured`. */
  reason: string | null;
  /** `payload.approvalId` de `approval_requested` e `approval_decided`. */
  approvalId: string | null;
}

/** Call facts beyond the events that the review needs for case 5. */
export interface DropFacts {
  direction: "inbound" | "outbound";
  /** `call_ended.openTurn` exists only for `caller_hangup`. */
  openTurn: OpenTurn | null;
  /** Condition 2(c) uses `hungUpAfterAsk`. A missing value is `false`. */
  afterAsk?: boolean;
}

/**
 * Condition 2(c) events in timeline order by `at` with `id` as a tiebreaker. Only type and `action`
 * are needed.
 */
export interface TurnEvent {
  kind: "caller_unanswered" | "transcript_user" | "transcript_agent";
  /** `payload.action` de `caller_unanswered`. */
  action: string | null;
}

/**
 * Event criteria for condition 2(c) (17/11 decision). Review also requires
 * `call_ended.callerSpokeAfterAsk === false` . The guard asked the caller to repeat
 * (`caller_unanswered` with `action: "asked_to_repeat"` ). Since the last such request, there must
 * be no `transcript_user` and at most one `transcript_agent` for the request itself. The routine
 * counts events without reading text.
 */
export function hungUpAfterAsk(events: readonly TurnEvent[]): boolean {
  let last = -1;
  events.forEach((event, index) => {
    if (event.kind === "caller_unanswered" && event.action === "asked_to_repeat") last = index;
  });
  if (last < 0) return false;
  const after = events.slice(last + 1);
  return !after.some((event) => event.kind === "transcript_user") && after.filter((event) => event.kind === "transcript_agent").length <= 1;
}

/**
 * Did a `tool` fail with no subsequent event of `kinds` ? With `retried` set, a later successful
 * invocation of the same tool also closes the case.
 */
function failedWithoutFollowUp(events: readonly ReviewEvent[], tool: string, kinds: readonly string[], retried = false): boolean {
  const closes = (event: ReviewEvent): boolean => kinds.includes(event.kind) || (retried && event.kind === "tool_result" && event.name === tool && event.ok === true);
  return events.some((event, index) => event.kind === "tool_result" && event.name === tool && event.ok === false && !events.slice(index + 1).some(closes));
}

/**
 * Returns the first of five matching cases in order, or `null` . Events arrive in insertion order.
 * `endReason` is `calls.end_reason` . Without `drop` , skip case 5.
 */
export function reviewCaseOf(events: readonly ReviewEvent[], endReason: string | null, drop?: DropFacts): ReviewCase | null {
  const has = (kind: string): boolean => events.some((event) => event.kind === kind);

  // 1. The engine is unavailable or failed. A voicemail already has its own follow-up path.
  const engineDown = has("engine_failed") || events.some((event) => event.kind === "call_refused" && event.reason !== null && ENGINE_REFUSALS.has(event.reason));
  if (engineDown && !has("voicemail_left")) return "engine_failed";

  // 2. `transfer_to_human` failed and no follow-up or notification came after it.
  if (failedWithoutFollowUp(events, "transfer_to_human", ["follow_up_created", "human_notified"])) return "transfer_failed";

  // 3. The caller hung up with a requested approval still pending. `callEnded.abort` ends the wait
  // in `finish` and no `approval_decided` is written.
  if (endReason === "caller_hangup") {
    const decided = new Set(events.flatMap((event) => (event.kind === "approval_decided" && event.approvalId ? [event.approvalId] : [])));
    if (events.some((event) => event.kind === "approval_requested" && (event.approvalId === null || !decided.has(event.approvalId)))) return "caller_hung_up_waiting";
  }

  // 4. WhatsApp was rejected or unconfirmed (`ok: false`), and there was no subsequent follow-up or
  // successful retry. An invalid `to` prompts a retry.
  if (failedWithoutFollowUp(events, "send_whatsapp", ["follow_up_created"], true)) return "whatsapp_not_sent";

  // 5. An answered inbound call dropped before someone took responsibility for the next step. A
  // drop can be a system failure (`internal_error`) or the caller hanging up with an open turn
  // while still waiting after the guard's interval (`caller_waiting`) or during an agent action
  // (`tool_running`). A closed turn (`null`) is an orderly goodbye. The session records
  // `agent_speaking` without counting it because most callers hanging up during agent speech
  // already heard what they needed (16/11 decision). A closed turn (`null`) can also qualify when
  // the caller hangs up without speaking after being asked to repeat. The guard disarms when it
  // asks, so the subsequent wait is visible only in the events (condition 2(c), 17/11 decision).
  const droppedLine =
    endReason === "internal_error" ||
    (endReason === "caller_hangup" && (drop?.openTurn === "caller_waiting" || drop?.openTurn === "tool_running" || (drop?.openTurn === null && drop.afterAsk === true)));
  if (
    drop?.direction === "inbound" &&
    droppedLine &&
    has("call_answered") &&
    !["transfer_started", "voicemail_left", "follow_up_created", "human_notified"].some(has) &&
    !events.some((event) => event.kind === "tool_result" && event.name === "send_whatsapp" && event.ok === true)
  )
    return "call_dropped";

  return null;
}

/**
 * The `drop_follow_up` payload has fixed fields and no conversation text. `action` records what
 * happened, or what would have happened on a real call in a simulation.
 */
export interface DropFollowUpPayload {
  case: "engine_failed" | "call_dropped";
  mode: Exclude<DropFollowUpMode, "off">;
  action: DropFollowUpAction;
  /** Só com `action: "skipped"`. */
  reason?: DropFollowUpSkip;
  simulated: boolean;
  openTurn: OpenTurn | null;
}
export type DropFollowUpAction = "task_opened" | "whatsapp_queued" | "call_back_scheduled" | "skipped";
/**
 * Explains why the mode did not act. `do_not_call` means the caller opted out and no follow-up is
 * made. `mode_unavailable` , `recent_follow_up` , and `org_limit` trigger the fallback follow-up.
 */
export type DropFollowUpSkip = "do_not_call" | "mode_unavailable" | "recent_follow_up" | "org_limit";

/**
 * The WhatsApp `drop_follow_up_result` payload. Callback results use `CallBackResultPayload` in
 * core. `whatsapp_do_not_call` means the number joined the do-not-call list before delivery, so no
 * message was sent.
 */
export interface DropFollowUpResultPayload {
  action: "whatsapp_sent" | "whatsapp_failed" | "whatsapp_do_not_call";
}

/**
 * Checks what `whatsapp` mode can do at review time. First check whether the number opted out, even
 * without the prerequisites. Opt-out permits neither a send nor a fallback. With prerequisites
 * missing, send nothing. A number contacted within 24 hours cannot receive another message, and the
 * organization cap also prevents delivery. The per-number limit counts real calls across the
 * organization.
 */
async function whatsAppAction(q: OrgQuery, caller: string | null, now: Date): Promise<{ action: DropFollowUpAction; reason?: DropFollowUpSkip }> {
  if (caller !== null && (await q.one("select 1 from do_not_call where organization_id = $1 and e164 = $2", [q.organizationId, caller]))) return { action: "skipped", reason: "do_not_call" };
  if ((await callerMessageBlock(q)) !== null) return { action: "skipped", reason: "mode_unavailable" };
  // A simulated call without a number has no per-number limit to check, but the organization cap
  // still applies. The organization lock spans the transaction so concurrent reviews cannot both
  // pass the count checks. The second sees the first notification at both limits.
  await lockFollowUpsOfOrganization(q);
  // The `caller` notification is created only in the same transaction as `drop_follow_up` with
  // `whatsapp_queued` . A simulation creates no notification. Counting either counts the same
  // action, and the date index limits the search to 24 hours. Count all notifications, including
  // failures and erased calls, because erasure nulls `target` but keeps the row.
  const counts = await q.one<{ hour: number; day: number; same: boolean }>(
    `select count(*) filter (where created_at > $2)::int as hour, count(*)::int as day, coalesce(bool_or(target = $4), false) as same
       from notifications
      where organization_id = $1 and audience = 'caller' and created_at > $3`,
    [q.organizationId, new Date(now.getTime() - HOUR_MS), new Date(now.getTime() - CALLER_MESSAGE_EVERY_MS), caller],
  );
  if (caller !== null && counts?.same) return { action: "skipped", reason: "recent_follow_up" };
  // A scheduled callback to the same number also counts. The limit is one follow-up per number
  // every 24 hours regardless of answering agent mode.
  if (caller !== null && (await q.one("select 1 from call_backs where organization_id = $1 and to_e164 = $2 and created_at > $3", [q.organizationId, caller, new Date(now.getTime() - CALLER_MESSAGE_EVERY_MS)])))
    return { action: "skipped", reason: "recent_follow_up" };
  if ((counts?.hour ?? 0) >= CALLER_MESSAGE_ORG_PER_HOUR || (counts?.day ?? 0) >= CALLER_MESSAGE_ORG_PER_DAY) return { action: "skipped", reason: "org_limit" };
  return { action: "whatsapp_queued" };
}

/**
 * Hold the organization lock through commit so concurrent reviews in either mode count the
 * per-number and organization limits one at a time.
 */
const lockFollowUpsOfOrganization = (q: OrgQuery): Promise<number> => q.exec("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`drop_follow_up_whatsapp:${q.organizationId}`]);

/**
 * Checks what `call_back` mode can do at scheduling time (section 3.6, step 1). Follow WhatsApp
 * order. An opted-out number gets neither a callback nor a follow-up. The mode is unavailable when
 * outbound policy is off, the installation blocks outbound calls, or monthly spend reached the cap.
 * A number contacted by callback or message within 24 hours cannot receive another follow-up. Only
 * phone calls (`channel = 'phone'`) receive callbacks. WhatsApp falls back as for an unavailable
 * mode. A simulation performs the same checks without writing. `startOutboundCall` reruns the full
 * policy at dial time. The schedule, daily cap, or do-not-call list can change in 30 minutes.
 */
async function callBackAction(q: OrgQuery, caller: string | null, channel: string, now: Date): Promise<{ action: DropFollowUpAction; reason?: DropFollowUpSkip }> {
  if (caller !== null && (await q.one("select 1 from do_not_call where organization_id = $1 and e164 = $2", [q.organizationId, caller]))) return { action: "skipped", reason: "do_not_call" };
  if (channel !== "phone" && channel !== "simulated") return { action: "skipped", reason: "mode_unavailable" };
  const policy = await q.one<{ enabled: boolean }>("select enabled from outbound_policy where organization_id = $1", [q.organizationId]);
  if (!policy?.enabled) return { action: "skipped", reason: "mode_unavailable" };
  // The installation lock (slice 7b) stops scheduling while outbound calls are blocked. A
  // previously scheduled callback still goes through `checkOutboundAllowed` at dial time, which
  // refuses with `outbound_not_allowed` .
  const limits = await organizationLimits(q);
  if (!limits.outboundAllowed) return { action: "skipped", reason: "mode_unavailable" };
  // The monthly spending cap (slice 7c) also prevents scheduling at the cap. The outbound gate
  // rechecks at dial time and refuses with `spend_cap_reached` . Pass the already loaded limits
  // without reading them again.
  if ((await spendCapReached(q, now, limits)).reached) return { action: "skipped", reason: "mode_unavailable" };
  if (caller === null) return { action: "call_back_scheduled" };
  await lockFollowUpsOfOrganization(q);
  const since = new Date(now.getTime() - CALLER_MESSAGE_EVERY_MS);
  const recent = await q.one(
    `select 1 where exists (select 1 from call_backs where organization_id = $1 and to_e164 = $2 and created_at > $3)
                 or exists (select 1 from notifications where organization_id = $1 and audience = 'caller' and target = $2 and created_at > $3)`,
    [q.organizationId, caller, since],
  );
  if (recent) return { action: "skipped", reason: "recent_follow_up" };
  return { action: "call_back_scheduled" };
}

/**
 * Reviews a callback (section 3.6, step 5). It bypasses section 2, records `drop_follow_up_result`
 * with cost on the original call, and lets `settleCallBack` decide what follows. `call_answered`
 * completes the attempt even if the call drops again. Lock `call_backs` first. The voice process
 * locks the row in `due` while dialing. If the callback ends before it writes `placed` , review
 * waits and then sees the associated call. A refused attempt or one the PBX could not originate was
 * already settled by the voice process. A replay writes nothing.
 */
async function reviewCallBack(q: OrgQuery, callId: string, originCallId: string, now: Date): Promise<ReviewResult> {
  const rows = await q.many<CallBackRow>(
    `select ${CALL_BACK_COLUMNS} from call_backs where origin_call_id = $1 and (result_call_id = $2 or status = 'due') order by attempt for update`,
    [originCallId, callId],
  );
  const row = rows.find((candidate) => candidate.result_call_id === callId);
  if (!row || row.status !== "placed") return "skipped";
  const done = await q.one(
    "select 1 from call_events where call_id = $1 and kind = 'drop_follow_up_result' and payload->>'callId' = $2 and payload->>'action' in ('call_back_answered', 'call_back_not_answered')",
    [originCallId, callId],
  );
  if (done) return "already_reviewed";
  const result = await q.one<{ answered: boolean; cost_cents: number | null }>(
    "select exists (select 1 from call_events where call_id = $1 and kind = 'call_answered') as answered, cost_cents from calls where id = $1",
    [callId],
  );
  const costCents = result?.cost_cents ?? 0;
  await settleCallBack(q, row, result?.answered ? { action: "call_back_answered", callId, costCents } : { action: "call_back_not_answered", callId, costCents }, now);
  return "call_back_result";
}

const openTurnOf = (value: unknown): OpenTurn | null => (OPEN_TURNS as readonly unknown[]).includes(value) ? (value as OpenTurn) : null;

/**
 * Call review result used by tests. `simulated` means the simulation recorded what would have
 * happened. `messaged` means a caller message was queued. `do_not_call` means the caller opted out
 * and nothing was sent or opened. `call_back_scheduled` means a callback was scheduled.
 * `call_back_result` means review recorded a callback result on the original call.
 */
export type ReviewResult = "opened" | "no_case" | "skipped" | "already_reviewed" | "simulated" | "messaged" | "do_not_call" | "call_back_scheduled" | "call_back_result";

/**
 * Reviews a call and creates a follow-up when appropriate inside the `q` transaction. Lock the call
 * row with `for update` first so concurrent reviews wait and see the earlier result. The partial
 * unique index `follow_ups_one_review_per_call_idx` enforces uniqueness. Erasure at the data
 * subject's request takes the same lock before writing, so it removes an existing follow-up or
 * prevents it from being created.
 */
export async function reviewCall(q: OrgQuery, callId: string, now: Date): Promise<ReviewResult> {
  const call = await q.one<{
    agent_id: string | null;
    channel: string;
    direction: "inbound" | "outbound";
    erased: boolean;
    caller: string | null;
    end_reason: string | null;
    mode: DropFollowUpMode | null;
    message: string | null;
    language: string | null;
    organization: string;
    call_back_of: string | null;
    ended_at: Date | null;
  }>(
    `select c.agent_id, c.channel, c.direction, c.erased_at is not null as erased, c.end_reason, c.call_back_of, c.ended_at,
            case when c.direction = 'outbound' then c.to_e164 else c.from_e164 end as caller,
            a.drop_follow_up as mode, a.drop_follow_up_message as message, a.language, o.name as organization
       from calls c join organizations o on o.id = c.organization_id left join agents a on a.id = c.agent_id
      where c.id = $1 for update of c`,
    [callId],
  );
  // The call may be gone or belong to another organization when review starts. Do nothing and let
  // the queue continue. Likewise skip erased calls so a follow-up cannot restore the number.
  if (!call) return "skipped";
  // A callback never schedules another callback. Its review skips section 2 and records only the
  // result on the original call.
  if (call.call_back_of !== null) return reviewCallBack(q, callId, call.call_back_of, now);
  if (call.erased) return "skipped";
  // Apply the answering agent's mode (`calls.agent_id`), regardless of other agents the call passed
  // through. If that agent was deleted, use `off` .
  const mode: DropFollowUpMode = call.mode ?? "off";
  const simulated = call.channel === "simulated";
  // A simulation is an operator test (same rule as #291) and never opens a follow-up. In an enabled
  // mode, it only records the action a real call would have taken. There is no callback without a
  // number.
  if (simulated && mode === "off") return "skipped";
  if (!simulated && call.caller === null) return "skipped";
  if (!simulated && (await q.one("select 1 from follow_ups where call_id = $1 and source = 'review_call'", [callId]))) return "already_reviewed";
  // `whatsapp` mode can finish without a follow-up if it sends a message or the number opted out.
  // The event marks completion and prevents another send on replay.
  if (await q.one("select 1 from call_events where call_id = $1 and kind = 'drop_follow_up'", [callId])) return "already_reviewed";

  const events = await q.many<ReviewEvent>(
    `select kind,
            case when kind = 'tool_result' then payload->>'name' end as name,
            case when kind = 'tool_result' and jsonb_typeof(payload->'ok') = 'boolean' then (payload->>'ok')::boolean end as ok,
            case when kind = 'call_refused' then payload->>'reason' end as reason,
            case when kind in ('approval_requested', 'approval_decided') then payload->>'approvalId' end as "approvalId"
       from call_events
      where call_id = $1 and kind in ('engine_failed', 'call_refused', 'voicemail_left', 'tool_result', 'follow_up_created', 'human_notified', 'approval_requested', 'approval_decided', 'transfer_started', 'call_answered')
      order by id`,
    [callId],
  );
  // Keep only stable fields from `call_ended` , including the open turn at hang-up and whether the
  // caller spoke after the last request to repeat.
  const ended = await q.one<{ open_turn: unknown; spoke_after_ask: unknown }>(
    "select payload->'openTurn' as open_turn, payload->'callerSpokeAfterAsk' as spoke_after_ask from call_events where call_id = $1 and kind = 'call_ended' order by id desc limit 1",
    [callId],
  );
  const openTurn = openTurnOf(ended?.open_turn);
  // Condition 2(c) checks only the session result, turn event types, and request `action` .
  // `callerSpokeAfterAsk` must be `false` . A missing `transcript_user` does not prove silence
  // because the last words before hang-up often go untranscribed. A missing field is not enough, as
  // it can indicate an older recording or a call without a repeat request.
  const afterAsk =
    call.end_reason === "caller_hangup" &&
    openTurn === null &&
    ended?.spoke_after_ask === false &&
    hungUpAfterAsk(
      await q.many<TurnEvent>(
        `select kind, case when kind = 'caller_unanswered' then payload->>'action' end as action
           from call_events
          where call_id = $1 and kind in ('caller_unanswered', 'transcript_user', 'transcript_agent')
          order by at, id`,
        [callId],
      ),
    );
  const found = reviewCaseOf(events, call.end_reason, { direction: call.direction, openTurn, afterAsk });
  // In `off` mode, case 5 takes no action and review follows the previous behavior.
  if (found === null || (found === "call_dropped" && mode === "off")) return "no_case";
  // `drop_follow_up` applies only to answered inbound calls (section 2, condition 1). Pre-answer
  // refusals and outbound calls keep the standard case 1 behavior without the event.
  const answeredInbound = call.direction === "inbound" && events.some((event) => event.kind === "call_answered");
  const dropped = DROP_CASES.has(found) && mode !== "off" && answeredInbound;
  // Under condition 2(c), review treats the turn as waiting. `call_ended` still holds `null` .
  const report = (outcome: { action: DropFollowUpAction; reason?: DropFollowUpSkip }): Promise<void> => {
    const payload: DropFollowUpPayload = {
      case: found as DropFollowUpPayload["case"],
      mode: mode as DropFollowUpPayload["mode"],
      action: outcome.action,
      ...(outcome.reason !== undefined && { reason: outcome.reason }),
      simulated,
      openTurn: found === "call_dropped" && afterAsk ? "caller_waiting" : openTurn,
    };
    return recordEvent(q, callId, "drop_follow_up", payload, now);
  };
  // `task` creates the follow-up. `whatsapp` checks prerequisites, the do-not-call list, and limits
  // just before acting. `call_back` checks the list, outbound policy, and per-number limit before
  // scheduling, then rechecks the full policy at dial time. The dashboard accepts `call_back` only
  // with outbound policy on (slice 4). If policy is disabled later, review records
  // `mode_unavailable` .
  const outcome =
    dropped && mode === "whatsapp"
      ? await whatsAppAction(q, call.caller, now)
      : dropped && mode === "call_back"
        ? await callBackAction(q, call.caller, call.channel, now)
        : { action: "task_opened" as const };
  if (simulated) {
    if (!dropped) return "skipped";
    await report(outcome);
    return "simulated";
  }
  const caller = call.caller;
  if (caller === null) return "skipped";
  if (outcome.action === "whatsapp_queued") {
    // Notification path (section 3.5). Inserts a row in `notifications` and queues the usual
    // `deliver_notification` task. The body uses the agent's fixed text or the system default in
    // the agent's language, including the organization name. Review does not read or include the
    // transcript.
    const body = call.message ?? dropFollowUpDefaultMessage(call.language, call.organization);
    const notice = await q.one<{ id: string }>(
      "insert into notifications (organization_id, call_id, channel, audience, target, body, created_at) values ($1, $2, 'whatsapp', 'caller', $3, $4, $5) returning id",
      [q.organizationId, callId, caller, body, now],
    );
    if (!notice) throw new Error(`Caller message for call ${callId} was not created`);
    await enqueueTask(q, { kind: "deliver_notification", payload: { notificationId: notice.id }, callId, runAt: now });
    await report(outcome);
    return "messaged";
  }
  if (outcome.action === "call_back_scheduled") {
    // Attempt 1 is due at call end plus the callback interval. The queue controls
    // when the `call_back` routine wakes.
    const endedAt = call.ended_at ?? now;
    await scheduleCallBack(q, { originCallId: callId, agentId: call.agent_id, toE164: caller, attempt: 1, dueAt: new Date(endedAt.getTime() + CALL_BACK_INTERVAL_MINUTES * 60 * 1000) }, now);
    await report(outcome);
    return "call_back_scheduled";
  }
  // An opt-out means no message and no follow-up asking someone to call back.
  if (outcome.reason === "do_not_call") {
    await report(outcome);
    return "do_not_call";
  }
  const orgLimit = outcome.reason === "org_limit";
  await createFollowUp(
    q,
    {
      callId,
      agentId: call.agent_id,
      title: orgLimit ? orgLimitTitle(caller) : reviewTitle(caller, found),
      details: orgLimit ? ORG_LIMIT_DETAILS : reviewDetails(found, events.some((event) => event.kind === "transfer_started")),
      dueAt: now,
      origin: { source: "review_call", case: found },
    },
    now,
  );
  if (dropped) await report(outcome);
  return "opened";
}

/**
 * When caller message delivery ends (`notifications.audience = 'caller'`), record
 * `drop_follow_up_result` on the original call (section 3.7). If delivery failed, open the
 * supervisor's fallback follow-up (`source = 'review_call'`, once per call). `deliver_notification`
 * calls this on success and after the final failed attempt inside the `q` transaction. Replays
 * produce no duplicate results or follow-ups. An erased call gets no follow-up because it would
 * restore its phone number.
 */
export async function recordCallerMessageResult(q: OrgQuery, callId: string, action: DropFollowUpResultPayload["action"], now: Date): Promise<void> {
  const { erased } = await lockCall(q, callId);
  if (await q.one("select 1 from call_events where call_id = $1 and kind = 'drop_follow_up_result'", [callId])) return;
  await recordEvent(q, callId, "drop_follow_up_result", { action } satisfies DropFollowUpResultPayload, now);
  if (action !== "whatsapp_failed" || erased) return;
  const call = await q.one<{ agent_id: string | null; caller: string | null }>("select agent_id, from_e164 as caller from calls where id = $1", [callId]);
  if (!call?.caller) return;
  if (await q.one("select 1 from follow_ups where call_id = $1 and source = 'review_call'", [callId])) return;
  await createFollowUp(
    q,
    { callId, agentId: call.agent_id, title: callerMessageFailedTitle(call.caller), details: CALLER_MESSAGE_FAILED_DETAILS, dueAt: now, origin: { source: "review_call", case: "caller_message_failed" } },
    now,
  );
}

const routine: Routine = {
  kind: "review_call",
  async run(task, deps) {
    const { callId } = task;
    if (callId === null) throw new Error("review_call needs a task with callId");
    await withOrg(deps.db, task.organizationId, (q) => reviewCall(q, callId, deps.clock.now()));
  },
};

export default routine;
