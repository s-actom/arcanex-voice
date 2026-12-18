<a name="visão-do-deskvoice"></a>

# ARCANEX Voice vision

> **An open source phone system run by AI agents on your own VPS.**
> This document defines the project's positioning for the README, website, descriptions, and videos.

<a name="a-tese"></a>

## What the product does

**A phone call starts a job.**

When people call a business, they want something done. They might want to book or reschedule an
appointment, check on an order, or talk to the right person. Most of the work happens during and
after the conversation. Someone needs to look up a record, alert a colleague, ask for approval,
record what was agreed, and follow through.

Arcanex Voice agents answer the call, use tools during the conversation, bring in a person when
needed, transfer calls, and let tasks continue after the caller hangs up.

<a name="o-nome"></a>

## The name

ARCANEX is the project identity. **Voice** is the channel. Calls reach a workspace where people
and agents work together and leave with a next step.

<a name="a-palavra-central-autonomia"></a>

## Autonomy

In Arcanex Voice, autonomy means a system with components, connections, and a purpose. Agents act
independently within defined limits and involve a person when they need help.

| Principle | Implementation |
|---|---|
| Act independently | The agent answers, chooses tools, and leads the conversation |
| Work within limits | Per-call cost and duration limits, per-agent tool lists, and the outbound call policy |
| Involve people | Notification, an approval request with a deadline, or a transfer |
| Record an outcome | Every call ends with a recorded outcome and, when needed, queued tasks |

The limits give an agent room to act while keeping people in control.

<a name="sistema-vivo"></a>

## System integration

Arcanex Voice inherits the living-system doctrine from ARCANEX CRM. Its creator describes it this
way:

> **Tudo tem um porquê.** Nenhuma peça entra porque "pode ser útil".
>
> **Nenhuma peça é ilha.** Toda peça se conecta a pelo menos duas outras.
>
> **Tudo tem log.** O que aconteceu numa chamada está na linha do tempo, e a linha do tempo está na tela.
>
> **Onde a IA termina, o humano continua com contexto. E vice-versa.** Quem recebe uma transferência sabe o que já foi dito. Quando o humano decide algo, o agente recebe a decisão e segue.

Every component has a reason to exist and connects to at least two others. Call activity is
recorded and shown in the timeline. When people and agents hand work over, each gets the context
needed to carry on. The [system integration doctrine](docs/doctrine/sistema-vivo.md) turns these
principles into questions every PR must answer.

<a name="o-que-acreditamos"></a>

## What we believe

1. **Measure calls by what gets done.** A clear conversation should lead to a completed action or a next step.
2. **Keep a person in control during the call.** The agent can ask someone to approve a discount
   while the customer is on the line. The decision goes back into the conversation. If the
   request expires, the operator's default applies.
3. **Treat silence as a defect.** If the AI model drops, the caller hears a response and is
   transferred or the call ends. The panel shows what happened.
4. **Show and cap cost.** Each call displays its cost, and a cap limits provider charges.
5. **Treat telephony as a regulated channel.** Outbound calls are disabled by default, and
   Arcanex Voice excludes features that facilitate mass dialing.
6. **Put settings in the panel.** Operators should be able to enable features without SSH.

<a name="para-quem"></a>

## Who it is for

- **Businesses that answer by phone**, including clinics, offices, real estate agencies, repair
  shops, and other service providers that miss calls after hours, at lunch, or while reception is busy.
- **Implementers** who charge for installing, configuring, and maintaining Arcanex Voice for those businesses.
- **Developers** who want to contribute to an AI voice project where adding a tool starts with one file.

<a name="modelo-do-projeto-sem-letra-miúda"></a>

## How the project works

- **Fully open source under MIT.** Every edition and feature is free to use.
- **You pay for your own infrastructure.** You pay the VPS, AI, and telephony providers directly.
- **The same installation command works with any VPS that runs Docker.** The result is the same with other providers.
- **No telemetry.** The installation does not transmit usage data.
- **Implementers can charge.** The project takes no share of what you earn installing and maintaining Arcanex Voice.

<a name="relação-com-o-deskcommcrm"></a>

## Relationship with ARCANEX CRM

ARCANEX CRM retains its AI telephony module. ARCANEX Voice is an independent system built around
telephony and a companion project to ARCANEX CRM. The integration between them is the CRM connector,
not a move of the CRM telephony module.

Arcanex Voice's CRM connector keeps the retained ARCANEX CRM connector protocol (`deskcomm`
identifiers and setting keys). ARCANEX CRM exposes the same MCP contract (`/api/mcp` with the
`crm_*` tools) and `dsk_` REST token surface, so the connector can point at ARCANEX CRM. A live
end-to-end installation of both products has not been tested.

The projects share parts of their technical history, development principles, and contribution workflow. Each runs with
its own database and installation and has no dependency on the other.

<a name="o-que-seria-fracasso"></a>

## Failure criteria

The project fails its purpose if:

- The agent goes silent without an alert in the panel.
- A feature requires SSH to enable.
- Installation reports success even though calls have no audio.
- Call costs are missing or exceed the cap.
- The system makes mass dialing easier.

The [foundation non-goals](docs/specs/2026-11-10-fundacao-design.md#antiobjetivos) point to the
check, test, or review that guards each case.

<a name="como-falamos"></a>

## How we write

1. **Start with words readers know.** Say "phone system," "AI agent," "open source," and "your
   VPS" before introducing internal names.
2. **Show a working example.** Run a simulated call to show how the product works.
3. **State what has been verified.** Identify what is ready, experimental, or planned.
4. **Write calm, professional English.** Avoid empty claims, promised dates, and exaggeration.
5. **Check for generic phrasing.** If a sentence would still hold with another product name,
   replace it with a Arcanex Voice fact or remove it.

<a name="norte"></a>

## Project goal

A small Brazilian business should be able to run a phone service on its own VPS that resolves
callers' needs without a monthly software fee. Implementers should be able to make a living from
it, and contributors should be able to improve the project in public.

---

*Last reviewed November 10, 2026, when the project was founded.*
