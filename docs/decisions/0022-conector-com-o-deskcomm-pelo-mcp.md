<a name="0022-o-conector-com-o-deskcommcrm-fala-pelo-mcp-do-crm"></a>

# 0022: Use DeskcommCRM's MCP server for its connector

- **Status:** Accepted November 26, 2026
- **Date:** November 24, 2026
- **Decision maker:** The original project owner accepted the design and connector slices 1a and
  2a on November 26. The November 24 response to issue #330 chose the interface. See upstream
  [issue #330](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/330) and PRs
  [#587](https://github.com/DeskLabs-OpenSource/DeskVoice/pull/587) and
  [#580](https://github.com/DeskLabs-OpenSource/DeskVoice/pull/580).
- **Updates:** [0001](0001-fronteira-com-o-deskcomm.md)

<a name="contexto"></a>

## Context

Decision 0001 established independent projects and deferred a DeskcommCRM connector. The
scheduling tools `agenda_horarios_livres`, `agenda_marcar`, and `agenda_remarcar` use
`AgendaClient` in `packages/tools/src/connectors/agenda.ts` and stay hidden until a client is
injected. The request came from a business that takes calls and books visits. Without a
scheduling connection, the agent can only take a message.

The options were using DeskcommCRM's REST scheduling routes, which require a browser session by
design (`app/api/v1/agenda/agendamentos/route.ts` and its tests), using the CRM's MCP server at
`/api/mcp` with a `dsk_` token, or making no change.

<a name="decisão"></a>

## Decision

1. **Use DeskcommCRM's MCP server.** Scheduling calls `crm_list_event_types`, `crm_find_free_slots`,
   `crm_book_appointment`, and `crm_reschedule_appointment`. Contact lookup calls
   `crm_search_contacts`. Reuse `packages/tools/src/mcp/client.ts`. Two operations use the CRM's
   REST API with the same token: slice 1a creates a contact for a new number at
   `POST /api/v1/conversations/open-with-contact`, and slice 2 sends messages at
   `POST /api/v1/messages`. A token with `aud:mcp` is refused outside `/api/mcp`, so the connector
   needs a token that also authorizes those REST calls.
2. **Make the connector optional.** Without a CRM address and token, scheduling tools stay
   hidden, and the `deskcomm` messaging connector retains its existing behavior.
3. **Keep the products independently usable.** With the CRM unavailable, the call continues.
   The caller hears a response, the panel receives a follow-up, and the timeline gets an event.
4. **Keep scheduling rules in the CRM.** Published hours, time zone, external calendar,
   confirmation, and booking idempotency come from the CRM response.
5. **Validate CRM results before use.** Validate all responses with Zod. Map the CRM refusal
   `motivo` to a local message and turn an unknown reason into a generic error. The `mensagem`
   field is intended for the CRM's own model and stays out of the voice agent's context.
6. **Resolve the connector per organization.** Store URL and token per organization and use
   the call's organization to select its client. One organization cannot use another's client.

`AgendaClient` stays generic so other scheduling systems can provide an implementation. The
reverse connector, which would turn the CRM's call module into a thin client of the phone
system, remains as described in 0001.

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| CRM scheduling REST routes | Session-only access is a CRM product decision. The REST routes also omit MCP scheduling fields such as `publicou_horarios`, `fuso_suposto`, `agenda_externa_nunca_lida`, `ha_mais`, and `aguarda_confirmacao` |
| Separate JSON-RPC client | The existing MCP client already has a timeout, response size cap, and `safeFetch` |
| Make no change | Leaves scheduling tools hidden and booking callers with a callback request |
| Duplicate CRM scheduling rules | Copies can drift. The calendar decides whether a slot is available |

<a name="consequências"></a>

## Consequences

Users with both products can schedule during a call and see the booking on the CRM contact.
The integration remains optional, and the CRM holds the scheduling rules.

- **Dependency on the CRM response format.** A shape change can break mapping. Zod validation
  converts it into an explained error instead of a false booking confirmation.
- **Another encrypted credential per organization.** The connector screen stores the `dsk_`
  token. Review changes to settings, the call session, or stored credentials with the project owner.
- **The CRM needs a public address.** `safeFetch` still refuses private destinations. A same-VPS
  connection through a private address requires a separate decision.
- **CRM limitations stay with the CRM.** Delivery of call summaries as conversation notes by
  token, token-based contact origin, creating a contact without asserting WhatsApp support,
  and idempotent rescheduling required CRM work in this design.

The upstream [issue #330](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/330) records
slice ordering. This decision covers the connection and the boundary.
