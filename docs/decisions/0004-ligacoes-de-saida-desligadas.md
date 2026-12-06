<a name="0004-ligações-de-saída-existem-e-vêm-desligadas"></a>

# 0004: Outbound calls are disabled by default

- **Status:** Accepted
- **Date:** November 10, 2026
- **Decision maker:** Original project owner

<a name="contexto"></a>

## Context

Appointment reminders, delivery confirmations, and a requested callback can benefit from an
outbound agent call. Without limits the same capability enables mass dialing.

The original design recorded Anatel's practice of blocking lines with many short calls. Press
reports said new criteria would apply from November 12, 2026 and that Provisional Measure
1,396/2026 awaited regulation. The project had not reviewed the official texts. Verify them
before deciding how to operate. The default must account for open source installations run by
people who may not already know the rules.

<a name="decisão"></a>

## Decision

Provide outbound calling disabled by default. The operator enables it from the panel after
declaring the purpose and legal basis. One shared policy check applies a daily cap per line,
the do-not-call list, a calling window, and a per-person retry limit. Calls include a recording
notice. Decline contributions that make bulk dialing easier. See the [outbound policy](../doctrine/ligacoes-de-saida.md).

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Exclude outbound calling | People with legitimate uses may build a fork without safeguards. A guarded implementation can support them |
| Enable it by default with limits | The first outbound call should follow a deliberate operator decision |
| Enable it with an environment variable | Requires SSH and hides operator intent in a configuration file |
| Document limits as recommendations | Code must enforce the protections every time a call starts |
| Delegate outbound calls to an extension | This puts a sensitive capability outside the project's tests and review |

<a name="consequências"></a>

## Consequences

A new installation cannot make unsolicited outbound calls. Legitimate use cases can run within
limits. Triage can apply the written policy without asking the owner.

Operators seeking volume will need a different product. Defaults reflect the project's choices
and may need adjustment to meet the rules for a specific operation. The operator is responsible
for their use of the installation. Revisit this decision after checking official blocking
criteria and the law's implementing rules.
