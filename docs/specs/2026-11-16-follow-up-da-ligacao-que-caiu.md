<a name="follow-up-da-ligação-que-caiu-sem-conclusão"></a>

# Follow-up after a call drops before completion

- **Status.** This is a design document. Part 1 is in #367. The two requests in section 7 were
  decided on November 18 (DESA-121). Part 3 adds callbacks without a panel control in #455. The
  accompanying PR adds the control in part 4.
- **Data:** 2026-11-16
- **Request.** In November roadmap item R2, the owner requested follow-up for calls that drop before
  completion. Original request: "Adicionar sistema de follow-up para quando a ligação cair sem ser
  concluída". On November 13, the owner decided to let operators choose how to follow up: "deixar
  configurável, quem configura escolhe como o follow-up rola".
- **Reviewed revision.** The function, table, column, key, and event names below were checked
  against `origin/main` at `a9509bd`, except those marked **new**.
- This design extends the rules-based supervisor
  ([`2026-11-13-equipe-de-agentes-e-memoria.md`](2026-11-13-equipe-de-agentes-e-memoria.md), section
  4.4), already on `main` in [`review_call.ts`](../../apps/routines/src/routines/review_call.ts).
  The supervisor remains the only reviewer.

<a name="1-problema"></a>

## 1. Problem

Before this change, one of two things happens when a call drops.

- **The voice engine fails** (`engine_failed` or `call_refused` due to the engine). The supervisor
  (`reviewCaseOf`, case 1) creates a task for someone to call back the number.
- **The caller hangs up mid-conversation** (`end_reason = 'caller_hangup'`). No action follows
  because the system cannot tell whether the caller said goodbye or the line dropped while the agent
  was replying.

The owner wants operators to select an action for each agent when a call drops: do nothing, assign
someone a task, send the caller a WhatsApp message, or have the agent call back.

Three issues could cause failures: treating a normal hang-up as a drop, bypassing outbound policy,
and scheduling a callback for a callback.

<a name="2-a-definição-medida-de-caiu-sem-conclusão"></a>

## 2. How the supervisor identifies a dropped call

A call qualifies as dropped before completion only if it meets all four conditions. Like the current
supervisor, the rule reads only the call row and stable event fields, without asking a model.

1. **The call was inbound and answered.** `calls.direction = 'inbound'` and there is a
   `call_answered` event. Rejection before answer (`call_refused`) remains supervisor case 1.
2. **The call ended for one of these reasons** (`calls.end_reason`)
   - (a) `engine_failed` or `internal_error`: the system failed mid-conversation.
   - (b) `caller_hangup` **with an open turn**: when the line dropped, the caller had waited past
     the silence-guard deadline, or a tool was running (section 3.1). Record `agent_speaking`
     without treating it as a drop (November 16 decision after the first rejection of #367).
   - (c) `caller_hangup` **after the agent asks the caller to repeat**: the guard asked for a repeat
     (`caller_unanswered` with `action: "asked_to_repeat"`), and the caller did not speak again
     before hanging up (section 3.3). The session records whether the caller spoke in
     `callerSpokeAfterAsk` (section 3.1). A final remark before disconnect often never reaches
     `transcript_user` (November 17 decision after the third rejection of #367). The caller has
     waited beyond the prompt and their `openTurn` is `null` because asking disarms the guard
     (November 17 decision requested in the #367 review).
3. **The next step was still open.** There is no `transfer_started`, `voicemail_left`,
   `follow_up_created`, `human_notified`, or `tool_result` for `send_whatsapp` with `ok: true`.
4. **The caller has a usable number** (`toE164(from_e164)` returns a value). Follow-up requires a
   phone number.

The following endings never trigger drop follow-up: `end_call` (agent ended the call),
`transferred`, `script_finished`, `max_duration`, `cost_ceiling`, `no_answer`, `voicemail_left`, and
`caller_hangup` with a closed turn, as when a caller says goodbye and hangs up.

**Outcome classification.** `classify_call_outcome` depends on a model, is off by default
(`calls.outcome_enabled`), runs after review, and returns `unknown` when the conversation supports
no conclusion. The rule must remain measurable with or without classification. It uses session state
recorded at hang-up.

**Simulation.** A simulated call (`channel = 'simulated'`) uses the same rule and logs what would
have happened (section 3.3). It creates no task, sends no message, and makes no call. Operators can
use it to test the setting. The existing supervisor rule for simulated calls (#291) still applies.

<a name="3-contrato"></a>

## 3. Contract

<a name="31-a-vez-aberta-no-fim-da-ligação-fatia-1-appsvoicesrccall-sessionts"></a>

### 3.1 Open turn at hang-up (part 1, `apps/voice/src/call-session.ts`)

On `caller_hangup` (`transport.onHangup`), record the **new** `openTurn` field in `call_ended` with
one of these values.

| Value | When | Source |
|---|---|---|
| `agent_speaking` | Audio from the agent was queued and had yet to play | The same queue the session already discards on caller hang-up (see the #109 comment in `finish`) |
| `caller_waiting` | The caller's last turn remained unanswered **past the deadline**, and the guard forced it closed (`closed` phase) | The silence guard (`silenceGuard`, R11 part 1). During `listening`, the timer is still running and the turn counts as closed |
| `tool_running` | A tool was running or waiting for approval | `toolsRunning.size > 0`, read **before** `callEnded.abort` |
| `null` | No condition matched, so the turn was closed | |

Omit the field for all other end reasons. Capture its value at hang-up before `finish` releases
tools and drains the queue. After that, every turn appears closed.

**Only record `caller_waiting` after the deadline** (November 16 decision). The guard starts when
the caller begins to speak. Without waiting for its deadline, a normal “Can I help with anything
else?” / “No, thank you. Goodbye.” followed by a hang-up before the agent replies would count as an
open turn, and `task` would create unnecessary work. Reuse the guard timing: `AFTER_WORDS_MS` is 2.5
s after the caller's last text and `WITHOUT_WORDS_MS` is 8 s when no text arrived. The rule then
follows changes from R11 part 5. A caller who hangs up after the guard acts has waited past the
deadline.

**The `caller_waiting` state lasts only 4 s** (`AFTER_CLOSE_MS`). Once the guard asks the caller to
repeat, it disarms and the turn returns to `null`. If a caller waits past the prompt and hangs up,
`call_ended` therefore has no open turn. The reviewer handles that case from events (condition 2(c)
and section 3.3) without changing the guard or `openTurn`.

**The second field, `callerSpokeAfterAsk`** (November 17 decision after the third rejection of
#367). On `caller_hangup`, if the guard asked the caller to repeat at least once, record the boolean
`callerSpokeAfterAsk` in `call_ended`. Set it to `true` if at least one `callerActivity` with
`words: true` arrived after the last `asked_to_repeat`, and to `false` otherwise. Omit the field
when the guard never asked.

- Set the value in `on("callerActivity")` before the guard filters the signal. The guard ignores
  speech over the agent's audio, but “goodbye” over the repeat prompt still counts. Accept signals
  only from the `current()` session, as before.
- Reset the value when emitting `caller_unanswered{asked_to_repeat}`.
- Ignore `words: false`, which marks the start of speech without text. Continuous noise can produce
  this signal repeatedly, and condition 2(c) is intended to include that kind of poor connection.
- The field records a boolean without storing speech. A transcript alone cannot establish that the
  caller spoke. Gemini Live writes `transcript_user` on `flush`, which does not happen on `close()`.
  OpenAI Realtime sends `completed` after speech ends, and hang-up may cut it off. Partial words
  still reach the session as `callerActivity{words: true}`.

**Why `agent_speaking` does not count** (same decision). Most callers who hang up while the agent is
speaking have heard what they needed, sometimes including a goodbye without `end_call`. A fixed rule
cannot distinguish those calls from a dropped connection at that point. Keep recording the value in
`call_ended` for measurement, and omit it in case 5. Use the silence guard's audio estimate
(`agentAudio`) because this value only needs to be recorded. Test all four values in a real session
with a manually controlled engine, as in `follow-up-call.db.test.ts`.

<a name="32-a-escolha-do-operador-fatia-1-migration-nova"></a>

### 3.2 Operator selection (part 1, **new** migration)

- Add
  `agents.drop_follow_up text not null default 'off' check (drop_follow_up in ('off', 'task', 'whatsapp', 'call_back'))`
  (**new**). The default `off` preserves existing behavior: case 1 still opens a task, and
  `caller_hangup` with an open turn has no effect.
- Add nullable `agents.drop_follow_up_message text` (**new**, part 2) for the caller's WhatsApp
  message (section 3.5).
- The `PATCH /api/v1/agents/[id]` route accepts both fields and validates them with zod. The route
  rejects `whatsapp` or `call_back` with a reason code if unavailable (sections 3.5 and 3.6). Repeat
  the check at action time in case a prerequisite changed since saving.

<a name="33-a-revisão-fatia-1-appsroutinessrcroutinesreview_callts"></a>

### 3.3 Review (part 1, `apps/routines/src/routines/review_call.ts`)

Extend the existing post-call supervisor as follows.

- **Case 5, `call_dropped`** (**new** in `REVIEW_CASES`, with a message that the call dropped during
  the conversation). Covers condition 2(b) with `openTurn` of `caller_waiting` or `tool_running`,
  condition 2(a) when an inbound answered call ends in `internal_error` (with a null `openTurn` on
  the event), and condition 2(c) when the caller hangs up after the repeat prompt. Case 1 keeps its
  existing behavior and excludes `internal_error`. This preserves existing behavior under `off` and
  acts on `internal_error` only when an operator selected a follow-up mode.
- **Read the answering agent's mode** from `calls.agent_id`. After a transfer, still use the
  original answering agent, whose owner currently receives the task. Use that single setting for the
  call.
- Include `call_answered`, `transfer_started`, and `openTurn` from `call_ended` in the event query.
  For condition 2(c), also read the order of `caller_unanswered`, `transcript_user`, and
  `transcript_agent`.

**Condition 2(c) from events** (November 17 decision). It requires `caller_hangup` with a `null`
`openTurn`, an explicit `false` for `callerSpokeAfterAsk` in `call_ended`, and one or more
`caller_unanswered` events with `action: "asked_to_repeat"`. After the last matching event, require
the following.
- No `transcript_user`.
- At most one `transcript_agent`, which may represent the repeat prompt itself if the engine
  transcribes it. Count the events without reading text. Two or more mean the agent answered, so
  this condition fails.

Order events by timeline `at` and use `id` to break ties. Emit `drop_follow_up` with
`case: "call_dropped"` and `openTurn: "caller_waiting"` to represent the review result. Keep the
session's `call_ended` value as `null`.

Behavior by mode for cases 1 and 5

| Mode | Case 1 (system failure) | Case 5 (hung up with an open turn) |
|---|---|---|
| `off` (default) | Create a task as before | No action, as before |
| `task` | Create a task | Create a task |
| `whatsapp` | Message the caller. Create a task only if the message fails. | Same behavior |
| `call_back` | Schedule a callback. Create a task only if it does not happen. | Same behavior |

Cases 2, 3, and 4 keep their existing behavior. The `follow_ups_one_review_per_call_idx` index
enforces at most one supervisor task per call. Fallback tasks from `whatsapp` and `call_back` use
the same `source = 'review_call'`.

**New event `drop_follow_up`** (**new** in `CALL_EVENT_KINDS`). Record it on the original call when
section 2 applies and the mode is not `off`. The payload has fixed fields only:
`{ case: "engine_failed" | "call_dropped", mode, action, simulated, openTurn }`. Set `action` to
`task_opened`, `whatsapp_queued`, `call_back_scheduled`, or `skipped`. For the last case, use one of
`do_not_call`, `mode_unavailable`, `recent_follow_up`, or `org_limit` in `reason`. On simulation use
`simulated: true` and report the action that would have run. The event stores no call text.

**Limit follow-up to one per number in 24 hours.** Before messaging or scheduling a callback, check
for `whatsapp_queued` or `call_back_scheduled` on the same number in any of the organization's calls
over the last 24 hours. If found, emit `skipped` with `recent_follow_up` and use the task path.
Caller ID can be forged, so this limit helps prevent unwanted messages or callbacks to third
parties.

**Apply an organization-wide message cap.** In `whatsapp` mode, allow at most 3 caller messages in a
rolling 60 minutes and 20 in a rolling 24 hours (`CALLER_MESSAGE_ORG_PER_HOUR` and
`CALLER_MESSAGE_ORG_PER_DAY`, fixed constants). Count the organization's `notifications` with
`audience = 'caller'` created in the window, including failed notifications and erasures (which null
`target` but keep the row). Simulations create no notification and do not count. Over the limit,
emit `skipped` with `org_limit` and open a fallback task whose title asks for a callback and says
the caller message exceeded the organization cap. Serialize both the per-number and per-organization
checks with an organization `pg_advisory_xact_lock`.

**Check in this order in `whatsapp` mode:** do-not-call list, prerequisites, the 24-hour per-number
cap, and the organization cap. A blocked number never creates a fallback task, even if a
prerequisite is missing. The `task` mode stays as it is.

<a name="34-pendência-fatia-1"></a>

### 3.4 Follow-up task (part 1)

In `task` mode and on fallback from other modes, call `createFollowUp` as the supervisor does. Use
the fixed title from `reviewTitle(caller, case)` and the configured owner in
`agents.follow_up_owner_user_id`. Add only the case 5 and fallback messages, for example, “The
message to the caller failed” or “Callback did not happen,” followed by the fixed reason.

<a name="35-mensagem-no-whatsapp-para-quem-ligou-fatia-2"></a>

### 3.5 WhatsApp message to the caller (part 2)

**Use a fixed body for owner notifications**
([`follow_up.ts`](../../apps/routines/src/routines/follow_up.ts), lines 6 to 13). Notification
bodies (`notifications.body`) have no timed expiry, and WhatsApp is external to the installation.
Keep the follow-up task's title, which describes the caller, out of the body.

The same reasons apply to caller messages, with one more: the number may belong to somebody else,
for example when caller ID is forged or the voice line and WhatsApp account have different users.

- **Use fixed text written by the operator per agent** in `agents.drop_follow_up_message`. Limit it
  to 300 characters and allow no template variables or conversation details, including a name, time,
  or subject. If blank, use the dictionary default in the answering agent's language. Its sole
  interpolation is the organization's name from `organizations.name`, set by the system to identify
  the sender. The original pt-BR example reads "Olá, aqui é
  <organização>. Sua ligação para nós caiu antes de terminarmos. Se ainda precisar, ligue de novo
  neste número." Next to the field, explain that the message goes to the number that called, which
  may belong to someone else. The operator should identify the organization and include no
  conversation details. Explain that this may be the first message to that number from the PBX's
  WhatsApp account, which may lead to WhatsApp restriction or blocking, and show the organization
  cap (section 3.3).
- Require a WhatsApp connector (`hasWhatsAppConnector`).
- **Require `whatsapp.trust_caller_id`** (`TRUST_CALLER_ID_KEY` in `send_whatsapp.ts`). This setting
  means the organization already authorized messages to the caller's number without human
  confirmation. Confirmation is unavailable once the call has dropped. Without this setting, disable
  the mode and explain why in the panel.
- **Honor the do-not-call list for messages.** A number in `do_not_call` receives no message. Emit
  `skipped` with `do_not_call` and create no task.
- **Reuse notifications for delivery.** Insert a `notifications` row with `channel = 'whatsapp'`,
  the caller's number in `target`, and the original `call_id`. Queue the existing
  `deliver_notification` task, which already delivers to a `target`.
- Add
  **`notifications.audience text not null default 'team' check (audience in ('team', 'caller'))`**
  to distinguish team notifications from caller messages and identify what erasure must cover.
- **Erase the number on request from the data subject.** At the time, `erasures.ts` (line 198)
  changed the `body` but left the `target`. For `audience = 'caller'`, also null out `target` so the
  notification no longer retains the erased number. Verify with a database test.
- **Delivery failure.** If `deliver_notification` marks a message as failed, the routine opens a
  fallback task for `audience = 'caller'` with a `call_id` and emits `drop_follow_up_result` (3.7)
  with `whatsapp_failed`.
- **Check the do-not-call list again at send time** (0.50.0 cold review). A number can be added
  between review and delivery or between attempts. Before sending a message with
  `audience = 'caller'`, `deliver_notification` checks `do_not_call` using E.164. If it is listed,
  send nothing. Mark the notification `failed` without retrying or creating a task, and record
  `drop_follow_up_result` with `whatsapp_do_not_call` on the original call.

<a name="36-a-ia-liga-de-volta-fatias-3-e-4"></a>

### 3.6 Callback by the voice agent (parts 3 and 4)

A callback is an outbound call and follows every rule in
[`ligacoes-de-saida.md`](../doctrine/ligacoes-de-saida.md). The default is `off`. Place calls only
through `startOutboundCall`, which calls `checkOutboundAllowed` in the same transaction that creates
the outbound call. The `outbound-requires-policy` repository check still applies. Show that the new
path ends in `startOutboundCall` in the PR.

**Availability.** Enable `call_back` only with `outbound_policy.enabled`. With outbound calls
disabled, the panel disables this mode and links to Outbound calls to enable them and declare a
purpose and legal basis. If the policy later turns off, the review emits `skipped` with
`mode_unavailable` and opens a task.

**New `call_backs` table** (part 3): `organization_id`, `id`, `origin_call_id` (composite key
referencing `calls`), `agent_id`, `to_e164`, `attempt` (1 to N), `due_at`, `status` (`scheduled`,
`due`, `placed`, `refused`, `expired`, `cancelled`), nullable `result_call_id` (composite key
referencing `calls`), nullable `refusal_code` (an `OutboundRefusalCode` or `originate_failed`), and
`created_at`. Use the same RLS pattern as `follow_ups`. The unique index on
`(organization_id, origin_call_id, attempt)` prevents duplicate attempt numbers.

**New `calls.call_back_of uuid` column.** Use a composite key referencing the original call. The
callback detail labels and links the original call with its time. The original detail lists every
attempt.

Callback flow

1. For case 1 or 5 in `call_back` mode, `review_call` checks the do-not-call list and the 24-hour
   per-number cap. If both pass, insert `call_backs` for attempt 1
   (`due_at` is the original call's end plus the delay) and queue the
   **new** `call_back` task with `run_at = due_at`. Then emit `drop_follow_up` with
   `call_back_scheduled`. The queue's `run_at` supplies the timing, as for other routines.
2. At the scheduled time, the `call_back` routine in apps/routines checks that the row is still
   `scheduled` and that the original call was not erased. It sets `due` and calls `pg_notify` on the
   **new** `call_backs` channel. The voice process handles Asterisk and places the call.
3. The voice process listens on `call_backs` following `approvals.ts` and `listen`. At startup or on
   notification, it claims `due` rows with `for update skip locked`. For each, it invokes
   `startOutboundCall({ organizationId, agentId, toE164, callBackOf })`. Apply the policy when
   placing the call, because the calling window, daily cap, or list may have changed in 30 minutes.
4. On a policy rejection, set `status = 'refused'` and store the reason in `refusal_code`. As
   before, store the rejection as a `refused` call with `call_refused`. A `due` row older than 1
   hour (for example if voice was offline) becomes `expired` without dialing.
5. Any callback end queues `review_call` for the callback, including `no_answer`, which
   `asterisk-transport.ts` currently records without going through `finish`. For an outbound call
   with `call_back_of`, skip section 2 so a callback cannot generate another callback. Record the
   outcome on the original call (3.7) and apply these rules.
   - **Answered** (`call_answered`): finish. A second drop never schedules another callback.
   - **Unanswered with attempts remaining:** schedule the next one using the current time plus
     the interval as `due_at`.
   - **Unanswered on the last attempt, refused with a reason other than `do_not_call`, or expired:**
     open the fallback task.
   - **Refused due to `do_not_call`:** record the result only. A number on the list also should not
     get a call from a teammate.

**Callback instructions.** Use the same agent and add a fixed line when `calls.call_back_of` is
non-null. Tell the agent this is a callback for a call that dropped from this number, and instruct
it to introduce itself, explain why it called, and ask whether the person still needs help. This
line includes no previous conversation content. Cross-call memory (R13), if enabled, loads the usual
information for this number through its existing path. Play the usual recording notice.

**Cost.** The callback uses the agent's normal cost ceiling (`cost_ceiling_cents`), records its own
`cost_cents`, and appears in Costs under that agent. Record its `costCents` on the original call's
result. The original timeline shows the total.

**Loop prevention.** Test each of the four constraints.

- Only an inbound call can generate a callback, which is an outbound call.
- Enforce the unique index on the original call and attempt.
- Fix the maximum in code at no more than 3 attempts.
- Allow one callback per number every 24 hours.

The person-level attempt cap and per-line daily cap in `checkOutboundAllowed` also apply, as they do
to all outbound calls.

**Attempts and timing.** The November 18 decision fixes one attempt 30 minutes after the call ends.
Never shorten the delay below 30 minutes or move the attempt to the next calling window. If a call
drops at 19:50 and the window ends at 20:00, the callback is rejected as `outside_window` and
becomes a task. A teammate can decide whether a later call would help when the person did not
request one.

**Scope under the outbound doctrine.** The doctrine rules out automatic, predictive, or progressive
dialers and list imports. A callback starts with a call the person made to the organization. Allow
at most one callback per call and per number per day. There is no manual number entry or list input.
It qualifies as returning contact within the doctrine's limits, but the caller did not specifically
ask for a callback. Keep it off by default and require an existing outbound policy declaration.
Decision request 2 (section 7) asks whether to state this in the doctrine.

<a name="37-a-linha-do-tempo-fatias-2-a-4"></a>

### 3.7 Timeline (parts 2 to 4)

In addition to `drop_follow_up` on the original call (3.3), record the following event.

- **`drop_follow_up_result`** (**new** in `CALL_EVENT_KINDS`):
  `{ action: "whatsapp_sent" | "whatsapp_failed" | "whatsapp_do_not_call" | "call_back_placed" | "call_back_refused" | "call_back_expired" | "call_back_answered" | "call_back_not_answered", attempt?, callId?, refusalCode?, costCents? }`.

Each result has call detail text in all three languages and links to the callback when `callId`
exists. The callback heading labels the original call and its time.

<a name="38-tela-fatias-1-2-e-4-appspanelsrcappappagentsidpagetsx"></a>

### 3.8 Panel (parts 1, 2, and 4, `apps/panel/src/app/(app)/agents/[id]/page.tsx`)

Add a **When a call drops** section on the agent page near the follow-up owner setting.

- Options in order: Do nothing (default), Create a task for someone to call back, Send the caller a
  WhatsApp message, and Call back.
- Explain below the options that a call counts as dropped if the system fails, if the caller hangs
  up after waiting several seconds without a reply, if they hang up after the agent asks them to
  repeat without speaking again, or if the line drops during an agent action. A hang-up after a
  goodbye or during agent speech does not count. Part 2 adds case 2(c) to the wording (DESA-86).
- Disable unavailable options and tell the operator how to enable them. The possible reasons are no
  WhatsApp connector, WhatsApp configured without trusting caller ID, or outbound calls disabled.
- The Call back option explains that it makes one attempt 30 minutes later, within the outbound
  calling window, and always checks the do-not-call list.
- Part 1 shows the first two options only. Part 2 adds WhatsApp and part 4 adds Call back. Show each
  option when its path is implemented.
- Put the copy in the Brazilian Portuguese, English, and Spanish dictionaries.

<a name="4-fatias"></a>

## 4. Implementation parts

Keep each part small enough to review in one sitting and give it a fragment in `.changes/`.

1. **Definition and task.** Add `openTurn` to `call_ended` (3.1) and a migration with
   `agents.drop_follow_up`. Add case 5 and the mode to `review_call` for `off` and `task`. Cover
   simulation in `drop_follow_up`, the first two panel options, dictionaries, and tests.
2. **WhatsApp message.** Add `agents.drop_follow_up_message`, `notifications.audience`, queued
   delivery, do-not-call, the 24-hour cap, `trust_caller_id`, erasure of `target`, fallback task,
   `drop_follow_up_result`, and the panel option.
3. **Callback without the panel.** Add `call_backs`, `calls.call_back_of`, the `call_back` routine,
   the voice listener, and `startOutboundCall` with `callBackOf`. Make `no_answer` queue
   `review_call`. Cover the result, fallback, fixed instruction line, and four loop safeguards in
   tests. Only the database can reach this path in this part. State that in the PR.
4. **Callback in the panel.** Add the Call back option and unavailable states, text for
   `drop_follow_up_result`, a callback heading linked to the original, and callback cost on the
   original call.

Parts 3 and 4 touch call origination. The owner reviews both before merge.

<a name="5-critério-de-aceite"></a>

## 5. Acceptance criteria

In the agent panel, choose one of the four drop rules. Make a simulated call and close the tab
during an agent action, such as a calendar lookup. The simulated timeline shows what the selected
rule would have done. On a real dropped call, the selected action occurs and the original timeline
records each step.

Test the following in each part.

- **F1.** Test all four `openTurn` values in a real session with a manually controlled engine. A
  `caller_hangup` with a closed turn triggers nothing in any mode, as for a completed call.
  `end_call`, `transferred`, and `voicemail_left` also trigger nothing. Under `off`, keep case 1
  identical and pass existing `review_call` tests without changes. Under `task`, case 5 creates
  exactly one task even on retry. Simulation records `drop_follow_up` with `simulated: true` without
  opening a task. Following the first rejection of #367, a caller who speaks and hangs up before the
  guard deadline has a closed turn. After the deadline, use `caller_waiting` and case 5. Record
  `agent_speaking` without acting on it in any mode. An answered inbound `internal_error` opens case
  5 under `task` and does nothing under `off`. Following the November 17 #367 review, a caller who
  speaks, hears the repeat prompt, and hangs up without speaking again triggers case 5 under `task`
  (real session, manual engine), even after a longer wait such as 20 s. If the caller speaks after
  the prompt or the agent responds after it (two `transcript_agent` events), do nothing. Following
  the third rejection of #367, a caller who produces `callerActivity{words: true}` after the prompt
  but no `transcript_user` and hangs up immediately triggers no action in any mode (real session,
  manual engine). The same holds for speech over the prompt. After the prompt,
  `callerActivity{words: false}` alone still opens case 5 under `task`. If the guard never asked,
  omit the field from `call_ended`.
- **F2.** A number in `do_not_call` receives no message. A second drop for the same number within 24
  hours creates a task instead. Without `trust_caller_id`, reject the mode in the route and record
  `mode_unavailable` in the review. The body must match configured text exactly. In the test, add a
  name to the transcript and verify that it is absent from the message. Data subject erasure nulls
  `target`. Failed delivery creates the fallback task.
- **F3.** Call back only through `startOutboundCall`. A disabled policy, closed calling window,
  daily cap, or exhausted attempts for the person each produces its own refusal code and a fallback
  task. A number in `do_not_call` never receives a callback. Insert the number between scheduling
  and dialing in the test. An answered callback that drops never generates another callback. Respect
  the attempt cap. Concurrent runs of two `call_back` routines place a single call. The callback
  uses the agent's cost ceiling.
- **F4.** In browser tests, the option is disabled with an explanation when outbound policy is off.
  The original timeline shows scheduling, attempt, outcome, and cost, with a link.
- **All parts.** Pass `pnpm verify` and `pnpm test:db`. Address all human review items from
  `AGENTS.md` in the PR.

Conditions that fail acceptance

- A callback skips `checkOutboundAllowed` or applies the check at scheduling time only.
- A normal end after the caller says thank you and goodbye triggers follow-up.
- Callbacks trigger each other, or a number receives multiple callbacks in one day.
- The caller's message includes any conversation text or survives an erasure request.
- Existing installations see behavior change without the operator changing the agent mode.
- A panel option has no working path or is unavailable without an explanation.

<a name="6-fora-do-escopo"></a>

## 6. Out of scope

- Moving a callback to the next calling window or day.
- Configurable retry count and delay in the panel (section 7, request 1).
- Template variables in the message (name, time, or subject).
- Callback for an inbound WhatsApp call (`channel = 'whatsapp'`). V1 callbacks apply only to
  `channel = 'phone'`. The message mode works for both channels.
- Using the outcome or post-call analysis to decide whether a call dropped.
- Calling back after a dropped outbound call.
- Model-based review, which remains a decision in the agent-team design.

<a name="7-pedido-de-decisão"></a>

## 7. Decision requests

The **architect** owns these requests. Send them to the lead for the next batch in `GOVERNANCE.md`
format.

Decision on November 18 (DESA-121): option A for both requests.

1. **Callback attempts and delay.** Option A fixes one attempt after 30 minutes. Option B fixes up
   to two attempts 30 minutes apart. Option C lets the operator choose between one and three
   attempts with a minimum interval of 30 minutes. If nobody responds, default to A at the start of
   part 3.
2. **Should the outbound doctrine explicitly allow callbacks for dropped calls?** Option A adds a
   line in the out-of-scope section of `ligacoes-de-saida.md`, distinguishing one callback per
   inbound call and per number per day from dialers. Option B leaves the doctrine as it is and
   records the interpretation in section 3.6. If nobody responds, use B. The owner controls the
   doctrine.

<a name="8-não-medido"></a>

## 8. Unmeasured

- **Whether `openTurn` distinguishes a drop from saying goodbye.** The rule can be measured but had
  yet to be verified on a real call. The November 16 decision excludes callers who hang up
  immediately after saying goodbye, before the guard deadline, or while the agent is speaking. It
  also excludes actual drops while the agent speaks or in the first few seconds after a caller's
  question. Their frequency is unknown. A silent drop after the agent reply and before the caller
  speaks is also excluded. The November 17 decision includes callers who wait for the repeat prompt
  and hang up without speaking again, even after a long wait. This can include the rare caller who
  says goodbye, waits more than 6.5 s without a reply, hears the prompt, and hangs up. It is unknown
  whether a repeat prompt produces `transcript_agent` (the rule accepts zero or one) or whether all
  engines send `callerActivity{words: true}` for short remarks just before hang-up. When an engine
  does not, saying goodbye after the prompt can still open a task. R11 part 5 measures this with the
  same events. Part 1 usage will provide daily case 5 counts, including how many the team closes as
  misclassified.
- Whether `silenceGuard` already exposes an open caller turn without a change. The design assumes it
  can, based on R11 part 1, without a line-by-line review. Add the accessor in part 1 if needed.
- How Asterisk and the carrier respond to a callback to a number that just hung up (busy or
  voicemail). This was unverified. Answered voicemail qualifies as `call_answered` and ends retries.
- Whether WAHA can deliver to a number that has never contacted the account and whether that puts
  the account at risk. Neither WAHA nor WhatsApp documentation was checked at design time.
- Telemarketing regulation. Decision 0004 still applies. The project had not reviewed official
  texts.
- The time between a drop and `review_call` execution. The queue is expected to take seconds,
  without a measurement.
