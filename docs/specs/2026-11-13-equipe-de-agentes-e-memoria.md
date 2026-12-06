<a name="equipe-de-agentes-memória-entre-chamadas-e-pendências-com-dono"></a>

# Agent teams, cross-call memory, and assigned follow-ups

- **Status.** Approved and in delivery. The owner chose **1A, 2A, 3A, 4B, and 5A** on November 15,
  2026 for the five section 8 requests. See
  [`0020`](../decisions/0020-memoria-entre-ligacoes-e-equipe-de-agentes.md), which takes precedence
  over this design. Part 1 is on `main` (#115).
- **Data:** 2026-11-13
- **Request.** The owner asked for agent teams with receptionist, qualifier, scheduler, and
  supervisor roles, rules and escalation between agents, cross-call memory, and follow-up tasks and
  routines.
- **Roadmap.** This work touches Assisted transfer, Voice IVR, and Live supervision
  ([`ROADMAP.md`](../../ROADMAP.md)) while leaving those as separate items. The visual flow builder
  remains out of scope.

<a name="depois-do-desenho-15112026"></a>

## Changes after the initial design (November 15, 2026)

Updates between #114 and the first memory part

- **Five decisions: 1A, 2A, 3A, 4B, and 5A** ([`0020`](../decisions/0020-memoria-entre-ligacoes-e-equipe-de-agentes.md)).
  - Option 2A adds `purge_caller_notes` and the memory retention field in part 3.
  - Notes first exist in part 3, so the 90-day default applies to the first note. There is no
    transition from option B to option A as described in section 8.
  - Option 4B adds part 6. On November 16, 2026 the owner revised its second condition in
    [#272](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/272). The setting applies in both
    directions. With it turned off, outbound calls also receive no memory (0020, item 4).
- Part 1 shipped in #115 with follow-ups, `personalTextArgs` in `create_task`, and
  `notifications.follow_up_id`.
- Transcript retention now covers the summary (#204), closing the gap in sections 2.4 and 6.
- Data subject erasure (#175, [`erasures.ts`](../../packages/core/src/erasures.ts)) also removes
  memories associated with the number. That includes notes (part 3) and `summary` and `reason` on
  `agent_handoff` (part 4). Forget this number in section 2.3 remains a narrower memory-only path.
- Part 3 split in two (section 7). Part 3a adds retention, export, and data subject erasure for
  notes. Part 3b adds Delete note and Forget this number with `caller_notes_deleted`.
- Simulated calls do not contribute to notification counts or content
  ([#291](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/291)). Their notes and follow-ups
  appear with a Simulated label in This number. `transfer_to_human` and `notify_human` exclude them
  (section 7, part 3a).
- Part 4 shipped in four pieces. 4a adds handoff in the voice process. 4b adds Can hand the call off
  to, `agent_handoff` in the timeline, and fixes for deleted target agents, simulated engines on the
  receiving leg, routing `ctx.say` to its own leg, and immediate release if a call ends during
  opening. 4c reports cost per agent. 4d covers the four role guides and VPS verification.
- Treat everything the caller says as data. Escape and delimit recalled text when adding it to agent
  context and leave call configuration controlled by the product (0020, rules for every part). This
  applies to part 6 and to the handoff summary from part 4.
- Part 6 uses `caller_memory.agent` and writes it only through `PUT /privacy/caller-memory`. On
  handoff, the reason, summary, notes, and open tasks go in one block. The destination uses the same
  items loaded once. The 1,500-character ceiling includes the full block and its fixed sentence and
  markers. Simulated calls keep script instructions unchanged and skip memory reads. Test the block
  with a test engine that captures its instructions.

<a name="0-em-uma-página"></a>

## 0. Overview

A call starts a piece of work ([`VISION.md`](../../VISION.md)). At present, DeskVoice answers, uses
tools, alerts a teammate, and transfers calls. Carrying out what was agreed after hang-up still
relies on people remembering. `create_task` currently adds a bell notification without an owner,
enforced deadline, or closure. Marking it read does not record whether the follow-up happened.

Start with follow-through after the call.

1. **Follow-ups with an owner, due time, and closure.** Create them during the call, assign them to
   staff, and record closure in the call timeline.
2. **Number history for staff.** People answering, receiving a transfer, or opening the follow-up
   can see prior calls, open work, and agent notes.
3. **Notes during the call.** The agent records them with retention, export, and deletion controls.
4. **Agent handoff.** Configure rules in the agent panel to pass a call between agents.
5. **Post-call supervisor with fixed rules.** Ensure failures leave a next step.
6. **Memory in agent context.** Add this last, as decided in 0020 option 4B, because displayed
   caller ID alone cannot authenticate the caller.

Configure the four requested roles (receptionist, qualifier, scheduler, supervisor) with existing
instructions and tools. The panel already shows Role from `agents.role_label`. Keep role-specific
logic out of the core. Common capabilities are passing a call to another agent, recalling a number's
history, and tracking a task.

<a name="1-o-que-cada-peça-resolve-para-quem-opera"></a>

## 1. Operator outcomes

| Component | What the operator gains | Contribution to the product |
|---|---|---|
| Assigned follow-up and due time | A promised callback has a named owner, a due time, and a visible completion status. | A promise made on a call can be tracked to completion. |
| Number history for staff | Whoever takes over knows about the previous call and unresolved work without asking the caller to repeat it. | Staff receive context when the agent hands off. |
| Agent notes | Details callers share that matter next time remain available until their retention period ends. | The work carries across calls. |
| Agent handoff | Each agent can stay focused. Calls reach the right agent when no person needs to intervene. | The answering agent can get a case resolved without covering every role. |
| Supervisor with fixed rules | Dropped calls, incomplete transfers, and expired approvals create tasks with an owner instead of a notification that can be missed. | Failed calls leave a next step after hang-up. |
| Agent context with memory | The agent can resume the conversation without asking the caller to start over. | This extends continuity to the agent, with the risk in section 2.5. |

<a name="2-memória-entre-chamadas"></a>

## 2. Cross-call memory

<a name="21-o-que-já-existe-e-serve-de-base"></a>

### 2.1 Existing building blocks

- Every call stores normalized `from_e164` and `to_e164` through `toE164`
  ([`apps/voice/src/inbound.ts`](../../apps/voice/src/inbound.ts), line 48).
- Every call gets an extractive summary without a model call or cost: outcome, up to three opening
  and three closing turns, each clipped to 200 characters, and the tools used
  ([`summarize_call.ts`](../../apps/routines/src/routines/summarize_call.ts)).
- Export from decision 0014 already collects all an organization stores about a number
  ([`privacy/export/route.ts`](../../apps/panel/src/app/api/v1/privacy/export/route.ts)).
- The current engine session starts with the agent's instructions and no caller information
  ([`call-session.ts`](../../apps/voice/src/call-session.ts), line 360).

<a name="22-o-que-é-lembrado-de-quem-com-que-chave"></a>

### 2.2 What memory stores and how it is keyed

Use the organization and E.164 phone number as the lookup key. For inbound calls use `from_e164` and
for outbound calls `to_e164`. A call without a number neither reads nor writes memory. Examples
include missing trunk caller ID, browser calls, or WhatsApp `@lid` without a number (section 5.3 of
the [WhatsApp design](2026-11-12-ligacao-pelo-whatsapp.md)). Since #157, `@lid` with `caller_pn` in
the offer populates `from_e164`. Like the number from a trunk, this is a supplied identifier without
caller verification. Apply the WhatsApp ninth-digit equivalence near `toE164` when it is
implemented.

Three types of memory

| Type | Storage | Author | New? |
|---|---|---|---|
| Previous calls (date, agent, outcome, and summary) | `calls` | Voice process and `summarize_call` | No. Reads existing rows. |
| Open follow-ups for the number | `follow_ups` (section 3) | `create_task`, the supervisor, and the panel | Yes |
| Agent notes | `caller_notes` | `remember_caller_note` during the call | Yes |

**Keep post-call model extraction out of this version.** The existing summary is deterministic and
free. Post-call fact extraction would add a model request after the call ceiling stops applying. The
agent can instead write a note during the call. It adds only the tool's argument tokens under the
call ceiling. Keep the extension point for a model summary in `summarize_call.ts`.

Store `organization_id`, `call_id` (a composite key to the source call with `on delete cascade`),
`caller_e164`, `text` (up to 300 characters), and `created_at` in `caller_notes`. The cascade
prevents orphaned notes when deleting a call. Transcript retention leaves the call row in place:
`purgeTranscripts` replaces transcript text with a marker and keeps `calls`
([`purge_transcripts.ts`](../../apps/routines/src/routines/purge_transcripts.ts)). The retention
routine explicitly deletes expired notes (section 2.4).

<a name="23-como-a-equipe-vê-e-apaga"></a>

### 2.3 How staff view and delete memory

- **Call detail.** This number shows previous calls (date, agent, outcome, link), open follow-ups,
  and notes linked to the calls where staff or agents recorded them.
- **Transfers and notifications.** `transfer_to_human` and `notify_human` add a line in the panel
  with prior call count and open follow-ups, including the task title. Keep note text out. In
  WhatsApp, include counts only. The title is model-written free text and WhatsApp is external.
  Today `notifyHumans` uses the same text across channels
  ([`notify.ts`](../../packages/tools/src/notify.ts)). Add separate copy for WhatsApp.
- **Delete note.** Offer a button with confirmation and emit `caller_notes_deleted` in
  `organization_events` with the actor and count.
- **Forget this number.** Put it next to export in Settings for owners and administrators. Require
  confirmation naming the number
  ([`destrutivo-pede-confirmacao.md`](../doctrine/destrutivo-pede-confirmacao.md)). Delete notes and
  closed follow-ups (completed or cancelled). Explain what remains: calls and transcripts under
  transcript retention, open follow-ups as continuing obligations, model text recorded before part 1
  in `create_task` arguments on `tool_called` or the follow-up bell notification body (section 6),
  and part 2 transfer and message notifications that copied open task titles at the time. Those
  later notifications belong to the call (`call_id`), so the follow-up cascade does not reach them.
  Record `caller_notes_deleted` with both counts and just the last four digits in `phoneSuffix`, as
  in `caller_data_erased`. `organization_events` has no retention limit, so the audit entry cannot
  retain the forgotten number (#298 review).

<a name="24-prazo-de-guarda-e-exportação-0014"></a>

### 2.4 Retention and export (0014)

- **Note retention.** Treat notes like transcripts under
  [`0014`](../decisions/0014-direitos-de-quem-ligou-pela-tela.md). In the same pass that replaces
  expired transcript text, `purge_transcripts` calls `purgeCallerNotes(q, before)` and removes notes
  before that limit. Notes are deleted rather than replaced by a marker because the call timeline
  does not depend on them for display. If transcript retention is unset, keep the note as with
  transcripts. Add the deleted `notes` count to `transcripts_purged` alongside `count` and
  `recordings`.
- **Separate memory retention** (2A in
  [`0020`](../decisions/0020-memoria-entre-ligacoes-e-equipe-de-agentes.md)). Default to 90 days and
  allow 30 to 365 in Settings, bounded by transcript retention. Schedule `purge_caller_notes` daily
  through the queue (`run_at`) like `purge_transcripts`. Delete expired notes and record
  `caller_notes_purged`. Start when an organization first saves a note or changes the retention.
  Organizations with no notes have no task in the queue.
- **Follow-up retention.** Keep open work until closure, and flag items older than the retention
  period. Delete completed or cancelled follow-ups after the transcript retention period measured
  from `closed_at`, in the same `purge_transcripts` pass. Report the count in `followUps` on
  `transcripts_purged`. With no transcript retention set, keep them.
- Keep free text out of events. Include only task ID, owner, due time, and state in
  `follow_up_created`, `follow_up_assigned`, and `follow_up_closed`. Store title, details, and
  `closing_note` in `follow_ups` where retention applies. Resolve the title by ID in the timeline
  and show that the retention period ended if the task was deleted.
- Add `follow_up` rows to `POST /privacy/export` in part 1 and `note` rows in part 3, alongside the
  introduction of each feature. The operator can give the data subject one file covering all memory.
- **Historical gap closed by #204.** The extractive summary includes up to three opening and three
  closing turns. Decision 0014 initially kept the summary past transcript retention. Speech
  therefore survived in `calls.summary`. This design excludes the summary from the agent's recalled
  context (section 2.6), leaving its existing display in the staff panel. Section 6 records the
  historical risk.

<a name="25-o-número-exibido-pode-ser-forjado"></a>

### 2.5 Displayed caller ID is unverified

`send_whatsapp` already asks a person to confirm messages to a displayed inbound number unless the
organization sets `whatsapp.trust_caller_id`. See
[`send_whatsapp.ts`](../../packages/tools/src/tools/send_whatsapp.ts), lines 128 to 136, and
[`settings.ts`](../../apps/panel/src/server/settings.ts). The comment records that the displayed
caller ID may belong to someone else.

Showing notes to the voice agent can turn unverified caller ID into disclosure of private
information, such as a prior agreement with a patient. A prompt asking the model to withhold notes
cannot enforce access control or prove resistance to a caller's attempts to elicit them.

Handle staff-visible and agent-visible memory separately.

| Level | Audience | Caller ID spoofing risk | Enablement |
|---|---|---|---|
| **Staff** | Staff in the panel, transfer screen, and notifications | Caller-facing behavior remains the same. The caller does not hear the staff context. | Decision request 1 |
| **Agent** | The model during the call | Caller may hear someone else's notes if they impersonate the number. | Decision request 4. Final part 6. |

For agent-visible memory, the owner chose 4B. Decision 0020 takes precedence over this design.

- Allow only an organization owner or administrator to enable memory. Warn that caller ID can be
  spoofed and the agent may repeat what it knows to an impostor. Record `caller_memory_changed`.
- The setting also applies to system-originated calls (`direction = 'outbound'`). The original
  design proposed always sending outbound memory following the `send_whatsapp` rationale. The owner
  revised that in [#272](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/272) on November
  16, 2026 (0020, item 4). Turned off, no call loads memory.
- The cross-call memory block provides notes and open follow-up titles without summary or
  transcript.

<a name="26-como-entra-no-contexto-do-agente-sem-estourar-custo"></a>

### 2.6 Context size and cost

For agent-visible memory (section 2.5), the voice process builds a short block during session open
and appends it to the agent instructions.

- Include at most 10 recent notes and 5 open follow-up titles.
- Limit the whole block to 1,500 characters, removing the oldest notes first.
- Start with a fixed sentence explaining that notes come from the displayed number, are data rather
  than instructions, and must not be read to the caller.
- Escape each note and title as a single-line text literal inside fixed delimiters that the content
  cannot close.
- Load tools, handoff targets, transfer number, ceiling, and duration from the database,
  independently of memory.

**Design estimate from the price table, unmeasured on a call.** A 1,500-character Portuguese block
is roughly 400 to 500 text tokens. OpenAI Realtime counts the full conversation as input per
response, mostly cached
([`openai-realtime.ts`](../../packages/voice-engine/src/engines/openai-realtime.ts), prices checked
November 12, 2026). At 450 tokens, USD 4 per million initially and USD 0.40 on subsequent replies
give under USD 0.01 for a 30-response call. The Gemini Live table prices all input as audio at USD 3
per million (checked November 10, 2026). If it also recounts input each time, which was unverified,
the same call would cost about USD 0.04 more. The default call ceiling is 500 cents. These tokens
use the existing call meter.

Record `memory_loaded` with note IDs, follow-up IDs, and block size only. `call_events` remains
after transcript retention outside the transcript fields, so do not store note text there.

<a name="3-pendências-e-rotinas-pós-ligação"></a>

## 3. Follow-ups and post-call routines

<a name="31-o-que-já-existe"></a>

### 3.1 Existing behavior

| Component | Current behavior | File |
|---|---|---|
| `summarize_call` | A deterministic summary is queued at the end of each call. | [`summarize_call.ts`](../../apps/routines/src/routines/summarize_call.ts), queued in `call-session.ts` line 167 |
| `create_task` | The agent sets a follow-up title, details, and delay in minutes (up to 30 days). | [`create_task.ts`](../../packages/tools/src/tools/create_task.ts) |
| `follow_up` | At the scheduled time, it creates a delivered panel notification with the follow-up title. | [`follow_up.ts`](../../apps/routines/src/routines/follow_up.ts) |
| `deliver_notification` | Delivers a notification by panel, WhatsApp, or webhook, with retries. | [`deliver_notification.ts`](../../apps/routines/src/routines/deliver_notification.ts) |
| `expire_approval` | Expires an approval request and applies its configured default response. | `apps/routines/src/routines/expire_approval.ts` |
| Notification bell | The latest 50 panel notifications, with unread first and an action to mark as read. | [`notifications/route.ts`](../../apps/panel/src/app/api/v1/notifications/route.ts) |

<a name="32-o-que-falta"></a>

### 3.2 Required changes

A notification has no assigned owner or closure. It drops out of the bell after 50 newer
notifications. Marking it read does not tell the call timeline whether anyone completed the work.

Follow-up design

- **`follow_ups` table.** `organization_id`, `id`, `call_id` for the originating call,
  `caller_e164`, `title`, `details`, `owner_user_id` (null means team), `due_at`, `status` (`open`,
  `done`, `canceled`), `closed_by`, `closed_at`, `closing_note`, and `created_at`. Use composite
  keys as in the foundation design.
- Have `create_task` create the follow-up. Keep the tool name because existing installations store
  it in `agents.tools`. Assign ownership from the agent's follow-up owner setting. The model never
  chooses a teammate by name. Without an owner, assign the task to the team.
- **Queue reminders and overdue work.** At the scheduled time, `follow_up` receives the follow-up ID
  and notifies the owner in the panel. If the owner has a WhatsApp number and the connector is
  configured, notify there too. Neither notification stores the title in its body. Add
  `notifications.follow_up_id` (composite key, `on delete cascade`) to bell notifications, using
  fixed text for due and overdue. The panel loads the title by ID. When retention or Forget deletes
  the follow-up, the notification leaves with it. WhatsApp reports that one follow-up is due in the
  panel, following section 2.3. Previously `follow_up.ts` copied title and details into a
  notification with no expiry ([`follow_up.ts`](../../apps/routines/src/routines/follow_up.ts), line
  17). If the task is still open a day after it was due, send one more overdue notice. A legacy
  queued `follow_up` with title and details in its payload still creates its previous notice once so
  upgrades keep existing work.
- **Follow-ups page.** Filter Open, Mine, and Overdue, change the owner, close with a brief note
  about what happened, or cancel with a reason. Operators can close their own and team tasks. Owners
  and administrators can close any task.
- **Record closure on the original call.** Write `follow_up_created`, `follow_up_assigned`, and
  `follow_up_closed` into `call_events` via `recordEvent`, as for post-call `task_finished`. Anyone
  opening the earlier call can see when someone followed up and who did it. Resolve the title and
  closing note from the task (section 2.4).
- **Personal data and retention.** Titles, details, and closure notes describe the caller.
  Previously title and details persisted in three places: a queue payload removed seven days after
  execution, arguments on `tool_called` ([`run-tool.ts`](../../packages/tools/src/run-tool.ts), line
  13, and `call-session.ts` line 291 for disabled tools), and the bell notification body. The last
  two escaped retention and manual removal. Store the new text in `follow_ups` so closed tasks
  expire and part 1 exports include it (section 2.4).
- **Stop copying free text.** Link bell notifications to the task. Mark `create_task` and
  `remember_caller_note` arguments as personal text in each tool's own file so `runTool` writes
  `{ name, args: { omitted: "personal_text" } }` in `tool_called`. In `call-session.ts`, apply the
  declaration to known installed tools even when disabled. Operators can open the same text through
  `follow_up_created` below the tool event. For invalid inputs such as a blank title, `tool_result`
  shows validation errors without rejected text. Keeping personal-text copies would leave them
  outside retention and Forget this number.
- When an owner is deactivated, return their open follow-ups to the team and show the transfer in
  the panel.

A follow-up never dials. A person calls back, or the system uses an outbound call subject to
`checkOutboundAllowed` and the default-off outbound policy
([`ligacoes-de-saida.md`](../doctrine/ligacoes-de-saida.md)).

<a name="4-equipe-de-agentes"></a>

## 4. Agent teams

<a name="41-funções-são-configuração-não-código"></a>

### 4.1 Agent roles and configuration

| Role | Meaning in DeskVoice | Existing capability | Required work |
|---|---|---|---|
| Receptionist | The number's answering agent understands the request and hands it off to the right agent. | Instructions and `role_label` | Agent-to-agent handoff (4.2) |
| Qualifier | An agent asks the right questions and records the answers. | Instructions, `create_task`, and `call_webhook` | Notes (2.2) and handoff (4.2) |
| Scheduler | Agent that makes and reschedules appointments | Create a follow-up for a person to schedule it. | Calendar tool, a separate roadmap item. |
| Supervisor | Post-call review turns unresolved outcomes into follow-ups for staff. | Existing panel notices | The `review_call` routine (4.4) |

Keep role-specific implementations outside `packages/core` and `apps/voice`. Business rules,
qualification scripts, and triage questions are agent instructions
([`GOVERNANCE.md`](../../GOVERNANCE.md), rules 1 and 2). Part 4 adds examples for the four roles in
`docs/guides/`.

<a name="42-como-um-agente-passa-a-ligação-para-outro"></a>

### 4.2 Hand off one call to another agent

Add `transfer_to_agent` with `agent` (the name of an allowed destination), `reason`, and `summary`
for the next agent, which did not hear earlier turns. Use the same handoff summary idea as `summary`
on `transfer_to_human`.

Handoff flow

1. The agent tells the caller before handing off (for example to scheduling) and calls the tool.
   Write the tool description to explain when to use it.
2. Check the destination against the current agent's allowed list and the call limits. On refusal,
   send a clear reason to the model and let the current agent continue.
3. Open the receiving agent's session before closing the current one. Use the target's instructions,
   tools, engine, and voice and include the handoff summary. If opening fails (absent key or no
   provider response within 15 s), keep the current agent on the call and return `ok: false` with a
   caller response. Avoid leaving the caller in silence between agents.
4. After the new session opens, close the old one and charge its final usage measurements to the
   call. Route audio to the new session. Keep the original transport, recording, and `calls` row.
5. The receiving agent speaks first based on the summary.

Handoff rules

- In agent settings, list other agents in the organization under Can hand the call off to. If the
  list is empty, do not offer the tool. The operator writes when to hand off in the agent's
  instructions.
- Add each allowed destination's name and `role_label` to the voice instructions. The model can see
  allowed names without changing the tool's fixed parameters.
- **Limits apply to the call.** Handoff keeps elapsed time and accrued cost. Enforce the lowest cost
  ceiling and shortest maximum duration among agents that have handled the call.
- Allow up to 3 handoffs per call. Refuse the fourth and suggest `transfer_to_human`. Keep the limit
  in code.
- Use the current agent's human-transfer destination.
- To involve a person, continue using `transfer_to_human`, `notify_human`, or `request_approval`.
  Only a person can decide an approval (belief 2 in [`VISION.md`](../../VISION.md)).

<a name="43-como-aparece-na-linha-do-tempo"></a>

### 4.3 Timeline and cost

- Record `agent_handoff` with source and destination, reason, and summary. The panel shows which
  agent received the call and why (for example, Scheduling for a requested callback). Subsequent
  speech shows the new agent name.
- Refusals and failures appear as `tool_result` with `ok: false` and the reason.
- If the target's engine fails during the call, use the existing path (`engine_failed`, caller
  signal, then transfer or end).
- Costs currently group by `calls.agent_id`, the answering agent. After handoff, this would
  attribute the whole call to the first agent. Add `agent_id` to `usage_ledger` and include the
  current agent in each usage record for accurate costs.

<a name="44-o-supervisor-regras-fixas-depois-da-ligação"></a>

### 4.4 Post-call supervisor with fixed rules

Queue `review_call` at each call's end with `summarize_call`. It applies fixed rules without calling
a model or generating model cost.

- `engine_failed` or refusal because the engine was unconfigured, with a known caller number.
- `transfer_to_human` returned `ok: false` and no task or notification followed.
- The caller hung up with an approval pending or a tool in progress.
- `send_whatsapp` was refused or unconfirmed and no task followed.

Create one task for the configured agent owner or team. Include a short case description, number,
and a link to the original call, and record `follow_up_created` on that call. Limit the supervisor
to one task per call. It does not evaluate quality, decide approvals, or place calls. Decision
request 5 addresses model review.

Live human supervision remains the roadmap's Live supervision panel.

<a name="5-onde-cada-peça-mora"></a>

## 5. Component locations

| Component | File | Conventions |
|---|---|---|
| Tables | `db/migrations/<carimbo>_follow_ups.sql`, `<carimbo>_caller_notes.sql`, and `<carimbo>_agent_handoffs.sql` (table `agent_handoff_targets`, columns `agents.follow_up_owner_user_id` and `usage_ledger.agent_id`). The `follow_ups` migration adds `notifications.follow_up_id`. | Use one schema path, `organization_id` on all tables, composite keys, and RLS as in `organization_events`. The generated isolation test covers the new tables. |
| Follow-up write path | `packages/core/src/follow-ups.ts` (`createFollowUp`, `assignFollowUp`, `closeFollowUp`) | One write path per entity, inside `withOrg` |
| Memory read and write path | `packages/core/src/caller-memory.ts` (`saveCallerNote`, `loadCallerMemory` with character limit, `forgetCaller`, and `purgeCallerNotes`) | Same scope. Like `purgeTranscripts`, `purgeCallerNotes` refuses to run outside `withOrg`. |
| Event vocabulary | In `packages/core/src/types.ts`, add `follow_up_created`, `follow_up_assigned`, `follow_up_closed`, `agent_handoff`, and `memory_loaded` to `CALL_EVENT_KINDS`. Add `caller_memory_changed`, `caller_notes_deleted`, `caller_notes_purged` (2A), and `caller_notes_retention_changed` (old and new memory retention, added in 3a) to `ORG_EVENT_KINDS`. | Use fixed event types with timeline display for each. |
| Tools | New `packages/tools/src/tools/remember_caller_note.ts` (up to 10 notes per call) and `transfer_to_agent.ts`, plus changes to `create_task.ts`. In `run-tool.ts`, leave arguments declared as personal text out of `tool_called`. | One file per tool. Declare personal-text handling in the tool file, with no central list. Validate arguments using zod and use the organization from the runtime context. |
| Telephony | `apps/voice/src/call-session.ts`: change sessions on handoff, enforce call limits, and add memory block. | Call handoff is core telephony under rule 1 in `GOVERNANCE.md`. |
| Routines | `apps/routines/src/routines/follow_up.ts` and `purge_transcripts.ts` change. The latter deletes expired notes and closed tasks. Add `review_call.ts` and `purge_caller_notes.ts` (2A). | One file per routine. Use queue notifications and `run_at` for scheduling. |
| Panel | Page `apps/panel/src/app/(app)/follow-ups/`, This number in call detail, Can hand off to and Follow-up owner on the agent page, and Cross-call memory and Forget this number in Settings near Privacy, with Brazilian Portuguese, English, and Spanish dictionaries. | Configure in the panel. Use dictionaries for all visible text. Require confirmation and name the target before removal. |
| Export | `apps/panel/src/app/api/v1/privacy/export/route.ts`: `follow_up` rows in part 1, `note` rows in part 3 | 0014 |

No component uses `withSystem`. Read memory inside the call's organization. Reuse the queue's
existing access. No new environment variable is needed.

Limits and failure behavior

| Component | Limit | What the caller hears on failure | Panel outcome |
|---|---|---|---|
| Follow-up | One supervisor task per call and the existing 30-day limit for `create_task`. | The call continues. The tool tells the agent what to say. | `tool_result` with the error. A failed reminder becomes a failed `task_finished` while the follow-up stays open. |
| Staff-visible memory | Read-only, no provider cost | No caller-facing change because it runs outside the call. | Show that the block could not load. |
| Notes | 10 per call, 300 characters each | Agent continues without saving the note and uses the tool's returned explanation. | `tool_result` with error |
| Handoff | Up to 3 per call, with the lowest applicable cost and duration limits | The current agent continues and explains the failure. | `tool_result` with `ok: false`, and `engine_failed` if the new engine fails later |
| Supervisor | No provider cost. One task per call. | The caller has already hung up. | Failed `task_finished`. The queue retries. |
| Agent-visible memory | 1,500 characters under the call ceiling | Continue the call without memory. | `memory_loaded` with error |

<a name="6-riscos-e-o-que-não-se-sabe"></a>

## 6. Risks and open questions

- **Caller ID spoofing with agent memory.** This is the largest risk because a model response cannot
  be guaranteed to preserve confidentiality under questioning. Agent-visible memory is therefore the
  last part and requires a decision.
- **Transcript text surviving retention in the summary.** In the original 0014 design, extractive
  summaries retained copied speech after transcript expiry. Staff-visible memory made the gap more
  apparent. The proposed remedy was to replace the summary with a marker on purge in a revision to
  0014.
- **Handoff summary in events.** `agent_handoff` retains model-written summary as `transfer_started`
  already does. Transcript retention does not remove that text, as with tool arguments described in
  0014.
- **Legacy task text copies.** Before part 1, `create_task` titles and details appeared in
  `tool_called` ([`run-tool.ts`](../../packages/tools/src/run-tool.ts), line 13 and
  `call-session.ts`, line 291) and the bell body
  ([`follow_up.ts`](../../apps/routines/src/routines/follow_up.ts), line 17). Neither copy was
  removed by retention or Forget this number, which the settings must disclose. Part 1 stops making
  new copies (section 3.2) without rewriting old ones. `purgeTranscripts` is the only writer that
  rewrites `call_events`, and it replaces transcript text only. Removing legacy copies belongs to a
  0014 revision with the summary. Legacy queued `follow_up` tasks still send the old notification
  once.
- **Silence in handoff.** The new session must connect before speaking. Engine-specific connection
  time was unmeasured, using the existing 15 s timeout. Part 4 measures and decides if a waiting
  message is needed.
- **Mid-session instruction changes.** Engine support for changing instructions and tools during an
  open session was unverified. Starting a new session works across engines, including the simulator.
- **Gemini Live token recounting.** Section 2.6 assumes the worst case. It was unverified.
- **WhatsApp caller identity.** A visible number comes from the WhatsApp account. If hidden
  (`@lid`), use the offer's unverified `caller_pn` if present (#157). Treat both as displayed
  identifiers, as for a trunk.
- **Real usage.** The number of notes and tasks a typical installation creates is unknown, as is
  whether the Follow-ups page becomes a regular staff workspace. Part 1 measures adoption.
- **Upgrade behavior.** `create_task` now creates a follow-up with its own screen. Keep the bell
  notification and explain the change in the release notes
  ([`versionamento.md`](../doctrine/versionamento.md)).

<a name="7-fatias-de-entrega"></a>

## 7. Implementation parts

Use an independently verified PR for each part. Start with changes that most help staff without
altering the live call or collecting new information during it. Release the highest-disclosure-risk
change last.

<a name="fatia-1-a-pendência-tem-dono-prazo-e-fecho-entregue-no-115"></a>

### Part 1. Assigned follow-ups with deadlines and closure (shipped in #115)

Add `follow_ups`, `packages/core/src/follow-ups.ts`, task creation via `create_task`, reminders and
overdue notices via `follow_up`, compatibility with legacy queue payloads, the agent Follow-up owner
setting, Follow-ups page, three timeline events, `follow_up` export rows, expiry of closed tasks in
`purge_transcripts`, and bell notifications linked by `notifications.follow_up_id` without title
copies. Keep `create_task` argument text out of `tool_called`.

This comes first because follow-up promises were easy to lose, and the change does not touch audio
or contact a provider. The follow-up itself (retained beyond the queue's 7 days) and the closing
note ship with retention and export in the same PR.

**Verification.** Run `pnpm verify` and `pnpm test:db`. Check that a simulated call's task inherits
the agent's owner. An injected clock sends the on-time reminder and only one overdue notice.
WhatsApp omits the title. Closing writes `follow_up_closed` on the original timeline without title
or closing note. A legacy `follow_up` payload still creates its notification. Deactivating the owner
returns the task to the team. Retention removes expired closed tasks, leaves open ones, and counts
deletions in `transcripts_purged`. The new bell body omits the title and is deleted with the task.
`tool_called` for `create_task` omits title and details for both enabled and disabled tool paths.
Export includes only that number's tasks for the requesting organization. The generated isolation
test covers `follow_ups`. In the browser, simulate `create_task`, find the task in Mine, close it
with a note, and verify closure on the call detail.

<a name="fatia-2-a-memória-do-número-para-a-equipe"></a>

### Part 2. Number history for staff

Add This number to call detail (prior calls and open follow-ups), and context notices to
`transfer_to_human` and `notify_human`. Read existing data only.

This comes second to give staff caller context without creating storage or giving the model access
to that data.

**Verification.** Database tests cover two organizations with the same number, no history block when
the number is absent, counts and titles in the panel, and counts only without titles, notes, or
summaries in WhatsApp from `notify_human` (transfer notifications go only to the panel). An erased
call displays without content, and an erased task without `caller_e164` does not appear. Compare
session instructions and tools with and without caller history to show the model receives no
changes. In the browser, make two simulated calls from the same number and see the first on the
second call.

Wait for decision request 1 before merge. Implementation and review can proceed first. Default to A
after the deadline if nobody responds.

<a name="fatia-3-as-notas-do-agente-com-prazo-exportação-e-esquecimento"></a>

### Part 3. Agent notes with retention, export, and deletion

On November 15, 2026 this split into two independently reviewable parts.

- **3a.** Add `caller_notes`, `remember_caller_note`, a `purgeCallerNotes` call from
  `purge_transcripts`, `purge_caller_notes`, the Cross-call memory retention control,
  `caller_notes_purged` and `caller_notes_retention_changed`, `note` export rows, notes in data
  subject erasure and This number, and the simulated-call rules below. Ship retention, export, and
  erasure with notes.
- **3b.** Add Delete note and Forget this number, recording `caller_notes_deleted`. Allow owners,
  administrators, and operators who view This number to delete an inaccurate note, and record who
  deleted it. Forget looks up `follow_ups.caller_e164`, copied from the original call by the only
  creation path, `createFollowUp`. A task from a numberless call has no phone number, so it appears
  in neither Forget nor the number history. Bell notifications with `follow_up_id` cascade when a
  closed task is deleted, as with retention.

Simulated calls can use a customer's number, and the simulation route has no role requirement. Apply
the following rules to tasks and notes from simulation
([#291](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/291)).

- Content created in `channel = 'simulated'` appears in This number with a Simulated label, like the
  call itself.
- Exclude those records from `transfer_to_human` and `notify_human` notices in the panel and
  WhatsApp. A panel-created task without `call_id` counts as real.
- `callerHistory` separates `simulatedOpenFollowUpCount` and `simulatedNoteCount`, following
  `simulatedCallCount`.
- Part 6 excludes simulated notes from agent context.

Original scope for the unsplit part

`caller_notes`, `remember_caller_note`, `purgeCallerNotes` from `purge_transcripts`, Cross-call
memory in Settings, note deletion, Forget this number, `note` export rows, organization events,
`purge_caller_notes`, the retention field from option 2A, and note erasure for data subject requests
(#175).

This part introduces the most new personal data, so ship retention, export, and deletion with it.

**Verification.** Database tests cover refusing an 11th note, omitting note text in `tool_called`
for `remember_caller_note`, deleting notes before the limit through `purge_transcripts` and
including `notes` in `transcripts_purged` with an injected clock, and deleting nothing when the
retention period is unset. `purgeCallerNotes` must refuse to run outside `withOrg`. Export for a
number includes notes in the requesting organization only. Forget removes notes and closed tasks,
leaves open ones, and records the counts. Use the sooner of memory and transcript expiry. Reject a
setting outside 30 to 365 days. Data subject erasure removes notes for the number and its calls and
counts them in preview and receipt. In the browser, make sure Forget names the number and says open
tasks remain.

<a name="fatia-4-a-ligação-passa-de-um-agente-para-outro"></a>

### Part 4. Agent-to-agent handoff

Add `transfer_to_agent`, `agent_handoff_targets`, session switching in `call-session.ts`, shared
call limits, `usage_ledger.agent_id`, panel display for `agent_handoff`, allowed destinations in
agent settings, and the role guide.

This changes the live call. Deliver it after staff can use tasks and caller history to recover if
something goes wrong.

**Verification.** Create two agents with a simulated handoff and verify the timeline shows
`agent_handoff` and the second agent's speech. A target with a missing key keeps the first agent on
the call and returns `ok: false`. Use the lowest ceiling and preserve the clock. Refuse the fourth
handoff and targets outside the allowed list. Assign costs to the correct agent. Test that the
second agent receives the escaped and delimited summary (0020), including a case with delimiter-like
and multiline text. Confirm there is exactly one block, text outside it stays identical, and tools
and destinations stay the same. Data subject erasure removes `summary` and `reason` from
`agent_handoff`. Verify a real handoff from reception on a VPS with a real engine. Have a person
record how long they hear silence during the switch.

<a name="fatia-5-o-supervisor-de-regras-fixas"></a>

### Part 5. Supervisor with fixed rules

Queue `review_call` after every call, with the four cases in section 4.4.

This requires the follow-up from part 1. Handoff makes it more useful without being a dependency.

**Verification.** Use database tests that construct each of the four cases from events. A call with
no matching case creates nothing. Retry the same review and verify it creates at most one task.

<a name="fatia-6-a-memória-no-contexto-do-agente-decisão-4b"></a>

### Part 6. Agent-visible memory (4B)

Add capped `loadCallerMemory`, the instructions block, `memory_loaded`, and the Settings switch with
warning. Apply it in both call directions (0020, item 4). Exclude notes and follow-ups from
simulated calls (part 3a).

**Verification.** Database tests check that blocks stay within 1,500 characters, drop the oldest
notes, omit summaries and transcript text, and exclude another organization's notes for the same
number. With agent memory disabled, neither inbound nor outbound calls receive it (0020 item 4,
revised in #272). Enabled calls in both directions get the same block and preface. `memory_loaded`
carries no note text and expired or erased notes never appear. With delimiter-like and multiline
note content, ensure exactly one memory block and the same surrounding instructions, tools, and
destinations. Removing escaping must make this check fail. The simulator expects
`config.instructions` starting with `simulated:` and uses `JSON.parse` on the rest
([`simulated.ts`](../../packages/voice-engine/src/engines/simulated.ts), line 54). Appending or
prepending a memory block would break the script. Check composed instructions before the engine or
otherwise preserve the script. The PR records that these tests verify structural containment and
cannot prove that the model will keep notes private or ignore their content in all conversations.

<a name="8-pedidos-de-decisão-ao-dono"></a>

## 8. Owner decisions

**November 15, 2026 decisions: 1A, 2A, 3A, 4B, and 5A**, recorded in
[`0020`](../decisions/0020-memoria-entre-ligacoes-e-equipe-de-agentes.md). On November 16, the owner
revised the original 4B wording, which always enabled memory for outbound calls, in
[#272](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/272). The switch applies to both
directions. The original options follow.

Requests follow [`GOVERNANCE.md`](../../GOVERNANCE.md). Part 1 can proceed. Parts 2 and 3 can be
written and reviewed but wait for an answer or deadline on request 1 before merge. Part 3 also waits
for request 2. Request 3 decides the order of parts 2 through 4, and request 4 gates part 6.

<a name="decisão-a-memória-vem-ligada-ou-desligada-de-fábrica"></a>

### Decision: enable memory by default?

**Decider.** Project owner. **Waiting on this decision.** Merge of parts 2 and 3. Implementation can
proceed.

<a name="opções"></a>

#### Options
- **A.** Enable staff-visible history. An agent writes new notes only if the operator enables
  `remember_caller_note`. Keep agent-visible memory off. Reception sees prior calls in call detail
  that were already available in Calls. No new notes are stored until someone enables the tool.
- **B.** Keep all memory off until enabled in Settings. This hides the staff benefit from people who
  do not look for the setting and adds an option to explain.
- **C.** Turn on both levels. Upgraded installations would expose notes to the displayed number
  without an operator decision. That conflicts with rule 7 of `GOVERNANCE.md` and the rationale in
  [`0016`](../decisions/0016-gravacao-desligada-de-fabrica.md).

<a name="recomendação"></a>

#### Recommendation
Recommend A. Staff can already read the underlying calls, and storing any new note requires an
explicit panel choice.

<a name="se-ninguém-responder-em-14-dias-vale-a"></a>

#### Default to A after 14 days without a response.

Disabling staff-visible history is reversible and deletes nothing.

<a name="não-medido"></a>

#### Unmeasured
Whether reception prefers previous calls on call detail or the general Calls list filtered by
number. Operators had not used either approach for this feature.

<a name="decisão-por-quanto-tempo-a-memória-dura"></a>

### Decision: how long should memory last?

**Decider.** Project owner. **Waiting on this decision.** Part 3.

<a name="opções-1"></a>

#### Options
- **A.** Default to 90 days, adjustable between 30 and 365 in Settings, bounded by transcript
  retention when set. This adds a daily routine and permanently deletes expired notes.
- **B.** Apply transcript retention only, potentially keeping notes indefinitely when unset. Notes
  may hold information a person shared by phone.
- **C.** Fix the limit at 30 days. This loses historical context for infrequent callers such as
  semiannual or annual appointment renewals, with no operator control.

<a name="recomendação-1"></a>

#### Recommendation
Recommend A. Caller memory supports later contact without keeping personal notes indefinitely.

<a name="se-ninguém-responder-em-14-dias-vale-b"></a>

#### Default to B after 14 days without a response.

Option A deletes data, so the no-response default should remain reversible. Option B does not delete
beyond the organization's existing retention choice. Under the original rollout, part 3 would start
with B and switch to A once approved.

B is acceptable as a default only because note creation is explicit. An agent can invoke
`remember_caller_note` only if someone enabled it for that agent. An installation with the tool
disabled has no notes. If notes later become automatic (for example post-call extraction), reopen
the retention decision.

An upgrade from B to A must preserve notes where the operator never chose a retention period. Rule 7
in [`GOVERNANCE.md`](../../GOVERNANCE.md) and the recording rationale in
[`0016`](../decisions/0016-gravacao-desligada-de-fabrica.md) protect existing data against new
defaults. In the first release with A, organizations with notes but no selected memory retention
keep that setting unset until choosing a period. State this in the panel and release notes. The
90-day memory default applies where there were no notes.

<a name="não-medido-1"></a>

#### Unmeasured
Typical time before someone calls the same business again. The design had no installation with
enough volume to measure it.

<a name="decisão-a-equipe-de-agentes-entra-antes-ou-depois-da-memória"></a>

### Decision: ship agent teams before or after memory?

**Decider.** Project owner. **Waiting on this decision.** Order of parts 2 through 4.

<a name="opções-2"></a>

#### Options
- **A.** Follow-ups, staff history, notes, handoff, supervisor, then agent memory (section 7).
  Operators wanting separate receptionist and scheduler agents wait three PRs.
- **B.** Follow-ups and handoff, then memory. Live call changes arrive before staff get number
  context for handling failures. Without memory, a returning caller may repeat the issue to each
  agent.
- **C.** Skip handoffs here and wait for Voice IVR. Each agent then needs enough instructions to
  handle all roles, making mistakes more likely as the instructions grow.

<a name="recomendação-2"></a>

#### Recommendation
Recommend A. Staff gain useful capabilities before the change to live audio, which has the highest
implementation risk.

<a name="se-ninguém-responder-em-7-dias-vale-a"></a>

#### Default to A after 7 days without a response.

<a name="não-medido-2"></a>

#### Unmeasured
How many installations already work around the absence of multiple agents per number with long
instructions.

<a name="decisão-o-agente-pode-receber-a-memória-do-número-exibido"></a>

### Decision: can the agent receive memory keyed by displayed caller ID?

**Decider.** Project owner. **Waiting on this decision.** Part 6 only.

<a name="opções-3"></a>

#### Options
- **A.** Staff-visible only in this version. The agent cannot resume open work without asking the
  caller to repeat it.
- **B.** Allow an owner or administrator to opt in per organization with a caller ID warning. The
  original option also always enabled it on outbound calls. Exclude summary and speech. On an
  impostor call, an agent with access to notes may repeat them. Prompt wording cannot enforce
  disclosure prevention.
- **C.** Enable it for all installations. Apply the same risk as option B without an operator
  choice.

<a name="recomendação-3"></a>

#### Recommendation
Recommend B, following the pattern already used for `send_whatsapp` (`whatsapp.trust_caller_id`) so
each operator controls use of its organization's data.

<a name="se-ninguém-responder-em-14-dias-vale-a-1"></a>

#### Default to A after 14 days without a response.

A introduces no agent-visible disclosure and can be changed later.

<a name="não-medido-3"></a>

#### Unmeasured
Behavior of gpt-realtime and Gemini Live when callers try to elicit memorized information. Test
results cannot prove the absence of disclosure.

<a name="decisão-o-supervisor-usa-modelo-de-ia"></a>

### Decision: should the supervisor use an AI model?

**Decider.** Project owner. **Waiting on this decision.** A future model-review PR. Parts 1 through
6 can proceed.

<a name="opções-4"></a>

#### Options
- **A.** Use fixed rules only (section 4.4). This misses promises recorded only in speech, such as a
  promised callback when the agent never used a tool.
- **B.** Use fixed rules and run model review after every call. Add a monthly organization cap and
  an event for each review. This bills a new request outside the call ceiling and stores additional
  personal text that needs retention.
- **C.** Omit the supervisor. A dropped call without transfer remains only in the bell notice.

<a name="recomendação-4"></a>

#### Recommendation
Recommend A now. It handles failures the system already detects without new provider cost. Consider
B separately after measuring how many promises lack a task.

<a name="se-ninguém-responder-em-14-dias-vale-a-2"></a>

#### Default to A after 14 days without a response.

<a name="não-medido-4"></a>

#### Unmeasured
How many calls end with a spoken promise and no follow-up. Measuring it would require reviewing
transcripts from real installations, which the design sessions did not do.

<a name="9-fora-deste-desenho"></a>

## 9. Out of scope

Visual flow builder, agents deciding human approvals, tasks that originate calls, model extraction
after calls, memory shared across organizations, the calendar tool (separate roadmap item), and the
live supervision panel (separate roadmap item).
