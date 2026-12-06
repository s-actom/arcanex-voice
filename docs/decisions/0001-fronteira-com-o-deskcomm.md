<a name="0001-fronteira-com-o-deskcommcrm"></a>

# 0001: Boundary with DeskcommCRM

- **Status:** Accepted
- **Date:** November 10, 2026
- **Decision maker:** Original project owner
- **Updated by:** [0022](0022-conector-com-o-deskcomm-pelo-mcp.md), which defines the DeskcommCRM connector boundary.

<a name="contexto"></a>

## Context

DeskcommCRM already had an AI telephony module. The project observed three limits:

- The voice agent did not return the call outcome to the rest of the system.
- Connecting a trunk required editing a file over SSH.
- Calls did not count toward the spending cap.

Users wanted those capabilities. The choice was where to build them.

<a name="decisão"></a>

## Decision

Create a standalone phone system with its own repository, installation, and database. Keep
DeskcommCRM's existing call module. A later change may turn it into a thin connector. Each
project must work independently.

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Extend DeskcommCRM's module | Telephony has its own Asterisk edge, audio ports, NAT, real-time lifecycle, and regulatory risks. Fixing those limits in the CRM would change its core and require telephony-only users to install a full CRM |
| Remove telephony from DeskcommCRM and move it | Existing installations would lose a feature they already rely on |
| Build a voice-focused DeskcommCRM fork | It would inherit the separate database baseline, hosted database dependency, and shared indexes that the foundation sought to avoid |

<a name="consequências"></a>

## Consequences

Telephony can have its own implementation rules from the start. Either project can run without
the other. Outbound risks live in a system designed to handle them.

Two projects need maintenance. At the time of this decision, WhatsApp connectors and webhooks
were the only available integration paths. The current design for direct integration is in
[decision 0022](0022-conector-com-o-deskcomm-pelo-mcp.md) and the [roadmap](../../ROADMAP.md).

The AudioSocket bridge and lessons on NAT and RTP came from DeskcommCRM. See the
[third-party notices and provenance](../../CREDITS.md).
