<a name="arquitetura-do-deskvoice"></a>

# Arcanex Voice architecture

> For the underlying design and exact contracts, see the
> [foundation design](docs/specs/2026-11-10-fundacao-design.md) and
> [implementation plan](docs/plans/2026-11-10-fundacao.md).

<a name="o-desenho"></a>

## System diagram

```text
          SIP trunk (carrier)
                 │ SIP + RTP (UDP)
          ┌──────▼──────┐
          │  Asterisk   │  telephony edge, with no public HTTP interface
          └──┬───────┬──┘
     ARI (WS)│       │AudioSocket (TCP, PCM16 at 8 kHz)
          ┌──▼───────▼──┐        ┌─────────────────┐
          │  apps/voice │◄──────►│ Voice engine    │ Gemini Live / OpenAI Realtime / simulated
          │             │        └─────────────────┘
          │  Tools      │──► human notification, approval, transfer, webhook, WhatsApp
          └──────┬──────┘
                 │ Events and tasks
          ┌──────▼──────┐    LISTEN/NOTIFY   ┌──────────────┐
          │  Postgres   │◄─────────────────►│ apps/routines │ Post-call tasks
          └──────▲──────┘                   └──────────────┘
                 │
          ┌──────┴──────┐
          │  apps/panel │  Next.js panel and API, served through Caddy
          └─────────────┘
```

Three Node.js processes share three packages and run on the same VPS as Asterisk and Postgres.

<a name="peças"></a>

## Components

| Component | Responsibility |
|---|---|
| `packages/core` | Database connection, migration runner, `withOrg`, event recording, task queue, secret encryption, and configuration |
| `packages/voice-engine` | `VoiceEngine` interface, the `simulated`, `gemini-live`, and `openai-realtime` engines, and audio conversion |
| `packages/tools` | `Tool` interface, directory-based discovery, and built-in tools |
| `apps/voice` | Asterisk control (ARI), AudioSocket server, call lifecycle, outbound policy, and cost tracking |
| `apps/routines` | Queue consumer for post-call summaries, notifications, follow-up tasks, approval expiry, and transcript retention |
| `apps/panel` | Panel and API for sign-in, agents, lines, live calls, timelines, approvals, outbound calls, and cost |
| `deploy/` | Compose, Caddy, and Asterisk configuration templates |
| WAHA (`waha` service) | Third-party service that keeps the WhatsApp session paired by QR code. Its Compose profile runs only where an operator enables it in **Settings → WhatsApp**. On November 12, 2026, measurements on upstream release 0.3.0 with no number connected were about 323 MiB RAM and 3.2 GB disk, compared with about 380 MiB RAM for idle Arcanex Voice. The panel saves the request. The update agent reads the second Boolean in the response, pulls the image, starts or removes the container, and returns the service status on its next check-in. The panel (connection, QR code, status, test message), voice process (`send_whatsapp`), and routines (notification delivery) use the same client at `packages/tools/src/connectors/waha.ts`, on a fixed internal address. This version has no webhook. The panel detects connection changes when the screen next checks status. [Update decision](docs/decisions/0010-atualizar-pela-tela.md), [WhatsApp messaging decision](docs/decisions/0012-whatsapp-por-qr-code.md) |
| WaCalls (`wacalls` service) | Third-party service for WhatsApp calling that pairs the number as a linked device. The `whatsapp-calls` Compose profile builds the service locally from the [pinned WaCalls source](deploy/wacalls/README.md) only where requested in **Phone line → WhatsApp calls**. Memory and disk use have yet to be measured. The update agent installs or removes the service based on the third Boolean in the response. The voice process communicates with the service through `apps/voice/src/wacalls-client.ts`, with a token header and SSE for the QR code. The panel communicates through the voice process. The initial design slice pairs the number; call handling follows in the next slice. [Update decision](docs/decisions/0010-atualizar-pela-tela.md), [WhatsApp calling design](docs/specs/2026-11-12-ligacao-pelo-whatsapp.md) |
| `install/` | Installation, updates, health checks, backup, and restore. Includes `agent.sh`, the update agent and only Arcanex Voice process that runs outside a container. Every minute it reports the version to the panel and reads three flags: whether an update is requested, whether WhatsApp messaging is enabled, and whether WhatsApp calling is enabled. The panel requests each operation, and the update agent executes it. [Update decision](docs/decisions/0010-atualizar-pela-tela.md) |

<a name="o-caminho-de-uma-ligação"></a>

## Call flow

The event names in parentheses are recorded in `call_events`.

1. **Incoming call.** The carrier delivers the call to Asterisk over a SIP trunk. Signaling uses
   SIP and audio uses RTP over UDP.
2. **Call setup.** Asterisk hands call control to `apps/voice` via ARI. The called number selects
   an agent, and Arcanex Voice records the call (`call_started`).
3. **Refusal.** If the agent has no configured engine or its key is missing, the call is refused
   with `engine_not_configured`, and the panel gets an alert (`call_refused`). If the provider
   rejects the session (for example, because of an invalid key or exhausted credit), or the VPS
   cannot reach it, the reason is `engine_refused` and the alert includes the provider or network
   error. Use `engine_not_responding` for a provider timeout. At intake, calls beyond the
   organization's concurrent inbound call limit receive a busy signal with `inbound_limit_reached`.
4. **Answer.** Asterisk and `apps/voice` exchange audio over AudioSocket, a TCP connection that
   carries 8 kHz mono PCM16 in 20 ms frames (`call_answered`).
5. **Engine session.** `apps/voice` opens a voice engine session with the agent's instructions,
   greeting, and tools. The caller hears the recording notice (`recording_notice`) and greeting.
6. **Conversation.** Caller audio goes to the engine and the agent's speech comes back. Each
   engine converts audio to the provider's format. Each turn appears in the timeline
   (`transcript_user`, `transcript_agent`). If the caller interrupts, Arcanex Voice discards pending audio.
7. **Tool use.** `apps/voice` validates the model's input, executes the tool, and returns the
   result and speaking instructions to the model (`tool_called`, `tool_result`).
8. **Human input.** `notify_human` alerts the team in the panel. It also sends a WhatsApp message
   if a connector is available and the recipient registered a WhatsApp number (`human_notified`).
   `request_approval` creates a request with a deadline and a default response, and the call
   waits (`approval_requested`). The decision in the panel lets the call proceed
   (`approval_decided`). If the request expires, the default response applies.
9. **Transfer.** `transfer_to_human` routes the call to a person (`transfer_started`,
   `transfer_completed`).
10. **Limits.** The engine reports usage, which the cost meter converts and records in the usage
    ledger. Arcanex Voice ends the call when it reaches the agent's duration or cost limit
    (`cost_ceiling_reached`).
11. **Engine failure.** If the provider session drops mid-conversation, the caller hears a tone.
    Arcanex Voice then transfers or ends the call (`engine_failed`).
12. **Hang-up.** Arcanex Voice closes the call with a status and reason (`call_ended`) and queues the
    post-call summary (`task_queued`).
13. **Post-call work.** Postgres notifies `apps/routines`. A consumer claims and runs the task,
    retries failures, and logs the outcome (`task_finished`). Only one process can claim a task
    at a time.
14. **Panel.** The panel reads the same events. `call_events` is the timeline, and live calls
    reach the panel through a server-sent event stream.

<a name="regras-de-forma"></a>

## Implementation rules

| Rule | Summary | Reference |
|---|---|---|
| One schema path | Installation applies all migrations in order. The migrations are the source of the schema | [Schema migrations](docs/doctrine/um-caminho-de-schema.md) |
| One file per component | Discover tools, engines, routines, and interface dictionaries by directory | [Component discovery](docs/doctrine/um-arquivo-por-peca.md) |
| One authorization layer | Access product data through `withOrg`. Generate an isolation test for each table | [Isolation](docs/doctrine/isolamento.md) |
| Notification-based queue | The database notifies workers when it has tasks. Workers avoid short-interval polling | [System integration](docs/doctrine/sistema-vivo.md) |
| Configuration in the panel | `.env` stores values generated by the installer | [Repository checks](docs/doctrine/cercas.md) |
| Event logging | `call_events` drives the call timeline. Activity outside calls goes in `organization_events` | [System integration](docs/doctrine/sistema-vivo.md) |

<a name="o-que-fica-exposto-na-vps"></a>

## Network exposure on the VPS

| Port or route | Purpose | Published |
|---|---|---|
| 80 and 443 | Panel and API, behind Caddy | Yes |
| 5060 | Carrier SIP signaling | Yes |
| RTP range (UDP) | Call audio | Yes |
| Asterisk control (ARI) | `apps/voice` controls calls | Internal Docker network only |
| AudioSocket | Audio between Asterisk and `apps/voice` | Internal network only |
| Postgres | Database | Internal network only |
| WAHA (port 3000), only where enabled in the panel | WhatsApp session paired by QR code | Internal network only, with an API key. The browser receives the QR code from the panel |
| WaCalls (port 8080), only where enabled in the panel | Pairing the number for WhatsApp calls | Internal network only over both TCP and UDP. The voice process connects with a token |
| Update agent route (`/api/v1/system/agent`) | The server-side agent reports its version and reads requests | The agent calls the route from inside the panel container. Caddy returns 404, and the panel rejects proxied requests |

Arcanex Voice encrypts operator secrets such as the trunk password and AI key at rest with AES-256-GCM.

<a name="onde-olhar-a-fundo"></a>

## Further reading

- [Foundation design](docs/specs/2026-11-10-fundacao-design.md) covers goals, non-goals, and past failures addressed in the design.
- [Implementation plan](docs/plans/2026-11-10-fundacao.md) defines tables, interfaces, events, routes, and variables.
- [Decision records](docs/decisions/0001-fronteira-com-o-deskcomm.md) explain the major choices and the options considered.
- [Project rules](docs/doctrine/sistema-vivo.md) describe the conventions that govern the codebase.
- [`AGENTS.md`](AGENTS.md) records conventions for contributors and coding assistants.
- [Adding a tool](docs/guides/adicionar-uma-ferramenta.md) and [adding a voice engine](docs/guides/adicionar-um-motor-de-voz.md) explain the two extension points.
