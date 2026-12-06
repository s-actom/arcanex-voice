<a name="0007-endereço-de-operadora-compartilhado-entre-organizações-falha-fechado"></a>

# 0007: Shared carrier addresses fail closed across organizations

- **Status:** Accepted
- **Date:** November 11, 2026
- **Decision maker:** Foundation author after three security review rounds. The project owner can revisit it.

<a name="contexto"></a>

## Context

Asterisk can identify a line by its registered carrier account or by the source address. IP-authenticated
carriers offer only the second path. The same carrier can send calls for several organizations
from one address, and the installation cannot prove which organization owns that address.

Review rejected two earlier proposals. Taking all overlapping lines offline lets one organization
break another's line by reusing its address. Giving the address to the first line could deliver
another organization's calls to it. That proposal also kept the registration order in a file
that could be removed.

<a name="decisão"></a>

## Decision

- Match by source only for numeric IP addresses or ranges. Hostnames are ineligible.
- If overlapping lines belong to the same organization, one gets the address and other IP
  lines are rejected as duplicate configuration.
- If the address overlaps across organizations, none can match by address. Registration lines
  still match their account. IP-authenticated lines stay offline. The panel reports that another
  line in the installation uses the address, without identifying it.
- Match by registered account before matching by address.

<a name="alternativas-descartadas"></a>

## Alternatives considered

- **Have an administrator verify address ownership.** Revisit when the panel supports multiple
  companies. The original panel exposed one organization and did not need that workflow.
- **Route only by called number.** This could let one organization claim another's number.

<a name="consequências"></a>

## Consequences

Calls that cannot be attributed safely are refused, so the call, transcript, and cost do not go
to the wrong organization. On a shared installation, overlapping IP-authenticated lines may
both go offline. At this foundation stage, only a VPS administrator could create a second
organization, which constrained who could cause this conflict.

Implementers sharing one carrier across clients should use registered lines or separate
installations. Revisit address ownership checks when the panel supports multiple organizations.
