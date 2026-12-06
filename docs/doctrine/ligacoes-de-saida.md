<a name="doutrina-de-ligações-de-saída"></a>

# Outbound call policy

Outbound calling ships disabled. Every originated call must pass the code's limits. Arcanex Voice
excludes capabilities that facilitate mass dialing.

<a name="o-princípio-raiz"></a>

## Design principle

An outbound call interrupts someone who did not request the interruption. The code enforces
protections for that recipient on each call.

<a name="por-que-o-recurso-vem-desligado"></a>

## Why outbound calling starts disabled

1. **The carrier can block the business number.** In Brazil, Anatel blocks lines that show a
   pattern of short calls in bulk. A badly configured installation can put its number at risk.
2. **Rules change.** See the [Brazil compliance guide](../guides/conformidade-brasil.md) for what
   the project checked and when.
3. **Enablement is an informed decision.** An operator should know the rules before the first
   outbound call. Keep a record of the declared purpose and date.

<a name="a-lei"></a>

## Rules

<a name="1-desligado-até-o-dono-ligar-com-finalidade-declarada"></a>

### 1. Obtain the owner's declaration before enabling outbound calls

An organization's outbound policy starts disabled. The installation owner enables it in the
panel by stating the purpose of its calls and the legal basis. Both declarations are required.

<a name="2-cinco-limites-sempre-conferidos"></a>

### 2. Check five limits before every call

A shared check runs before dialing and returns a distinct reason for each refusal.

| Limit | Protection | Initial value |
|---|---|---|
| Policy enabled | Prevents calls without the required declaration | Disabled |
| Calling window | Prevents calls outside allowed hours | 9 a.m. to 8 p.m. in the organization's time zone |
| Do-not-call list | Stops calls to people who opted out | Empty |
| Daily limit per line | Limits call volume | 200 calls per day |
| Attempts per person | Limits repeated calls | 3 attempts |

Adjust the defaults in the panel to suit the rules that apply to your operation. The defaults
alone do not establish compliance.

<a name="3-aviso-de-gravação"></a>

### 3. Play the recording notice

Start the call with a notice that the conversation is recorded. Record the notice as a timeline
event so an operator can confirm it played.

<a name="4-número-se-compara-normalizado"></a>

### 4. Normalize numbers before comparison

Normalize callers and do-not-call entries to international format. For example, `(31) 99999-8888`
and `+55 31 99999 8888` identify the same number.

<a name="5-um-caminho-só"></a>

### 5. Use one origination path

All call origination goes through the shared check. Tests, internal callers, and tools follow
this path.

<a name="o-que-não-entra-no-projeto"></a>

## Excluded capabilities

Triage rejects the following under rule 3 of [Governance](../../GOVERNANCE.md):

- Importing a number list for dialing.
- Automatic, predictive, or progressive dialing.
- Removing or disabling any of the five limits.
- Relaxing a default limit.
- Rotating source numbers to evade blocking.
- Placing calls without identifying the source number.
- Originating calls outside the shared check.

Appointment reminders, delivery confirmations, and requested callbacks fit within the limits.
Those limits apply regardless of the use case.

A callback after an incomplete inbound call is allowed when it is initiated by that call.
Permit at most one callback per call and one per number in 24 hours. Apply the shared check
within the same day's calling window. Do not schedule it for the next day or let a callback
generate another callback.

A transfer to a teammate is part of an existing call. It dials the fixed team number set on
the agent or IVR option while the caller waits, and happens when the agent's handling ends. It
does not enter the outbound policy or installation-level outbound lock.

<a name="o-que-o-projeto-não-faz-por-você"></a>

## Operator responsibility

The operator is responsible for the calls their installation places. Consult a qualified
professional about the legal basis and whether prior consent is required. Carriers and Anatel
apply their own criteria, which can change. Arcanex Voice cannot guarantee that a line stays unblocked.

<a name="verificação"></a>

## Verification

- Test each refusal and its reason: policy disabled, outside permitted hours, number listed,
  daily cap reached, and attempts exhausted.
- Test that free-form numbers are normalized before matching the do-not-call list.
- In a PR that changes call origination, show that it goes through the shared check.

<a name="documentos-relacionados"></a>

## Related documents

- [Decision 0004](../decisions/0004-ligacoes-de-saida-desligadas.md) records the alternatives.
- [Brazil compliance guide](../guides/conformidade-brasil.md) lists what to check before enabling outbound calls.
