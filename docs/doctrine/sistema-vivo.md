<a name="doutrina-do-sistema-vivo"></a>

# System integration rule

A PR that adds a component must answer the questions below before it merges.

<a name="o-princípio-raiz"></a>

## Design principle

Arcanex Voice is responsible for a call until it records an outcome, even if the caller has already
hung up. Every component has a purpose and connects to others. System activity has a log, and
people and agents receive context when work passes between them. The agent acts independently
within limits and involves a person when it needs help.

<a name="os-sete-invariantes"></a>

## Seven requirements

Each new component needs to meet these requirements or explain why one does not apply.

<a name="1-tudo-tem-um-porquê"></a>

### 1. Give the component a purpose

Identify a need of the caller, a teammate who answers, or an operator. Who would miss the
component if it disappeared? Explain that in the PR. For an architecture change, also add a
decision record under `docs/decisions/`.

<a name="2-regra-das-duas-conexões-nenhuma-peça-é-ilha"></a>

### 2. Connect the component on both sides

Name the component that calls it and the one that reads its result. For example, the model
calls `request_approval` during a call. The tool creates a request, alerts the panel, records
timeline events, and tells the agent what to say. An unused API route, a tool that records no
result, and a write-only table have no complete connection.

<a name="3-tudo-tem-log-e-o-log-tem-tela"></a>

### 3. Record an event and show it in the panel

Record call activity in `call_events` with a type from its closed event vocabulary. The table
feeds the timeline. Add a type when a new kind of activity needs recording. In the PR, name the
event and the screen that reads it.

<a name="4-continuidade-nas-duas-direções"></a>

### 4. Carry context in both directions

- **Agent to person.** When transferring, notifying, or asking for approval, give the person
  the question, what has been discussed, and what decision is at stake. They should be able to
  act without reconstructing the conversation themselves.
- **Person to agent.** Return the decision to the agent in a form it can use, including what it
  should tell the caller.
- **No reply by the deadline.** Apply the owner's default response, notify the agent, and continue.

What does the recipient know at the handoff?

<a name="5-nada-termina-em-silêncio"></a>

### 5. Give callers audible feedback on failure

Every failure produces audio for the caller and an event for the panel. If the engine drops,
play a warning tone and transfer or end the call. Record `engine_failed`. A recorded fallback
message is on the roadmap. If the key is missing or invalid, refuse the call with a reason and
alert the panel. If a tool lacks a connector, return a clear error to the agent.

What does the caller hear, and what does the operator see?

<a name="6-a-ligação-termina-o-trabalho-não"></a>

### 6. Queue work that continues after hang-up

Queue summaries, notices, webhooks, and other post-call work. A task records attempts, errors,
and an outcome. Name any commitment the call leaves behind and the task that fulfills it.

<a name="7-autonomia-com-limite-visível"></a>

### 7. Make limits visible and configurable

The owner adjusts tool availability, maximum duration, per-call cost, and outbound calling in
the panel. Any capability that costs money or acts outside the installation needs a configurable
limit. State the limit and where the owner changes it.

<a name="a-lista-do-pr"></a>

## PR checklist

Use this in the description of a PR that adds a component:

```markdown
- [ ] Purpose: who would miss the component if it disappeared
- [ ] Connections: what calls it and what consumes the result
- [ ] Logging: the event written and the screen that reads it
- [ ] Handoff: what the recipient knows
- [ ] Failure: what the caller hears and the panel shows
- [ ] After the call: the task that fulfills a commitment, if any
- [ ] Limit: what it is and where the operator changes it
```

For an item that does not apply, write why.

<a name="o-que-esta-doutrina-não-é"></a>

## Reuse existing connections

Start with `recordEvent`, `enqueueTask`, and screens that already read events. If a component
needs a large amount of new infrastructure just to connect, check whether it belongs elsewhere.

<a name="documentos-relacionados"></a>

## Related documents

- [One file per component](um-arquivo-por-peca.md) explains where components live.
- [Data isolation](isolamento.md) defines who owns each piece of data.
- [Outbound calls](ligacoes-de-saida.md) defines the limits on calls Arcanex Voice initiates.
