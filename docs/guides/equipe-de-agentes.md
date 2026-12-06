<a name="equipe-de-agentes"></a>

# Agent teams

An agent can hand off an active call to another agent in the same organization without hanging
up. An intake agent can identify the subject and route the caller to the agent responsible for it.

Use the panel to set up roles, tools, destinations, and limits. See the [November 13 design](../specs/2026-11-13-equipe-de-agentes-e-memoria.md)
(sections 4.1 and 4.2) and [decision 0020](../decisions/0020-memoria-entre-ligacoes-e-equipe-de-agentes.md)
for the original design and evidence.

<a name="as-funções-são-configuração-não-código"></a>

## Set up roles in the panel

Create a normal agent under **Agents** for every role. The instructions, enabled tools, and
available destinations define its job. A destination's name and **Role** appear in the previous
agent's instructions.

Keep your industry-specific questions, constraints, and transfer rules in the agent
instructions. See [Governance](../../GOVERNANCE.md) rules 1 and 2 and the
[clinic deployment guide](clinicas-e-consultorios.md) for an example.

<a name="recepcionista"></a>

### Receptionist

The receptionist answers the number, identifies the subject, and hands the call to the right
agent. Transfer to a person when no agent handles the request.

`transfer_to_agent` appears automatically when you select a destination. To involve a person,
use `transfer_to_human` with a transfer number, `notify_human`, or `create_task`.

```text
Answer incoming calls for the business. Greet the caller and ask how you can help. Identify the
subject before routing it.

- For orders, price questions, or questions about what we offer, tell the caller you are
  transferring them and hand off to Qualification.
- For bookings, rescheduling, or cancellations, tell the caller you are transferring them
  and hand off to Scheduling.
- Transfer other requests, or requests to speak with someone, to a person.

In one or two sentences, record the caller's name if they gave it and what they need. Include
only information that the next agent needs to avoid asking again.
```

<a name="qualificador"></a>

### Qualifier

Ask the business's intake questions, record the answers, and leave the next step with a person.

Use `create_task` to assign a follow-up to the person configured on the agent's follow-up screen.
Use `call_webhook` if an integration is registered and `notify_human` to alert the team.
`remember_caller_note` is optional and disabled by default. See [decision 0020](../decisions/0020-memoria-entre-ligacoes-e-equipe-de-agentes.md)
for what it retains and for how long.

```text
Continue the conversation from the previous agent. Read the handoff summary and ask only for
missing information, one question at a time.

1. Full name.
2. A phone number or email address for a reply, if different from the number they called from.
3. What the caller needs, in their own words.
4. When they need it.

Use create_task to record the answers. Say the team will reply without promising a deadline.
If the caller asks about a price or terms outside these instructions, say the team will answer.
```

<a name="agendador"></a>

### Scheduler

Take appointment requests for a person to act on. This design stage had no built-in calendar
lookup or booking tool. See the [roadmap](../../ROADMAP.md) for native scheduling tools.

Use `create_task`, or connect a calendar you operate with `call_webhook`. The scheduling section
of the [clinic guide](clinicas-e-consultorios.md) shows a webhook pattern that works for other businesses.

```text
Continue the conversation from the previous agent and take the appointment request. You do not
have calendar access. Leave dates and times unconfirmed.

Ask for the caller's name, the kind of appointment, and the days and times they are available.
Record this in create_task. Say that the team will call or message to confirm. Record
cancellations in the same way.
```

### Supervisor

An agent acts only during its own call. Use the panel to review notifications such as failed
transfers and engine outages, and follow-ups opened by agents. The original design described
a separate rules-based review after hang-up in section 4.4. Check the [capability evidence](../../README.md#what-it-does-today)
for when automatic follow-up became available.

<a name="como-ligar-a-passagem"></a>

## Enable handoffs

1. Create each agent with the instructions and tools for its role.
2. On the agent that hands calls off, find **Can hand the call off to**, select destinations,
   and save.
3. In the instructions, describe when to use each destination by exact name. The allowed list
   controls where the agent can hand off.
4. Test with a real engine, either by dialing the number or using **Talk to the agent**.
   The standard simulated call script does not invoke a handoff.

With no destinations selected, `transfer_to_agent` is unavailable and the engine receives no
extra instructions. With destinations enabled, Arcanex Voice adds each agent's name and role.

At handoff, the second agent opens its own engine, voice, instructions, and tools. It starts
with a fixed phrase in its configured language rather than its greeting. The Brazilian
Portuguese line is "Oi, vou continuar o seu atendimento a partir daqui." The recording notice
plays once. **Calls** keeps the answering agent on the call record and displays the handoff and
each agent's named turns in the timeline.

<a name="os-limites-como-estão-no-código"></a>

## Handoff limits

The original design checked `costCeiling`, `scheduleDuration`, and `handOff` in
[`call-session.ts`](../../apps/voice/src/call-session.ts), the
[`transfer_to_agent` tool](../../packages/tools/src/tools/transfer_to_agent.ts), and
[`handoff.ts`](../../packages/tools/src/handoff.ts).

- **Limits follow the call.** The lowest positive cost cap and shortest duration across the
  agents apply. An agent's zero cost cap cannot remove an earlier positive cap.
- **The clock starts when the call is answered.** A handoff keeps the elapsed time and cost.
  If the next agent's shorter duration has already elapsed, the farewell starts immediately.
  Its cost limit applies against usage so far as soon as the handoff happens.
- **Three handoffs per call.** The fourth request is refused and the agent is told to use
  `transfer_to_human`. This cap is fixed in code.
- **Only the configured destinations are eligible.** The tool reads the list from the database
  and rejects other names, including the current agent. It returns the allowed list and the
  current agent stays on the call.
- **A failed destination leaves the current agent on the call.** The new session opens before
  the old one closes. The old agent continues if the new key is missing or unreadable, the
  provider refuses the session, or it does not respond within 15 seconds. The failure appears in
  the tool result without a handoff event.
- **The active agent sets the human transfer number.** After a handoff, `transfer_to_human` uses
  the destination agent's configured number.

<a name="o-resumo-da-passagem-é-dado-nunca-instrução"></a>

## Handling the handoff summary

The outgoing agent writes a reason and summary for the next agent. Arcanex Voice inserts the
summary in a delimited and escaped data block. Text from the conversation cannot change the next
agent's authorized tools or destinations, which come from database configuration.

The timeline retains the summary under the conversation retention period and caller erasure
rules. Retention and erasure remove the summary with the corresponding speech and leave agent
names. See [retention and erasure](conformidade-brasil.md#guardar-e-apagar).

<a name="a-chamada-simulada"></a>

## Simulated calls

**Calls → Simulate a call** uses the simulated engine for every leg, even when a destination
has a paid engine. No organization key or provider spend is involved. The default script only
shows the answering agent. To hear a handoff, test with a real engine and its normal charges.

<a name="quanto-custa"></a>

## Costs

Each engine meters its own leg at its own rate. The call costs the sum of those legs, and the
cap applies to that sum.

- **Costs** groups charges by agent for the legs it handled, and minutes by voice engine. A
  handed-off call counts for every agent that handled a leg.
- **Call details** show cost per agent when multiple agents handled the call.
- If a destination agent is deleted later, the cost of its leg appears under the first agent.
  If the first agent was also deleted, it appears under **Deleted agent**. Call and period
  totals stay the same.

Both engines run briefly during the switch. The project had not measured whether providers
bill for overlapping sessions. See [Costs](custos.md) for per-call limits.

<a name="o-que-ainda-não-foi-medido"></a>

## Unverified behavior

- **Pause during the switch.** The next session opens first, but the gap between agents was
  unmeasured with a real engine. Test and listen before directing a live number to the team.
- **Two sessions on one key.** Provider support and account concurrency limits were unverified.
- **Fixed opening phrase.** The project had not tested whether it sounds natural after a
  handoff in each language.
- **Cost allocation.** The displayed per-agent cost had not been compared with a provider invoice.
- **Final speech from the old session.** The switch discards late audio, but its text can still
  appear under the first agent in the timeline. It may show speech the caller did not hear or
  heard only in part. The recording lacks that discarded audio. No test or live frequency
  measurement covered this case.
