<a name="roadmap-do-deskvoice"></a>

# Arcanex Voice roadmap

This roadmap lists project priorities and areas where the community can contribute. Its order
reflects priority and carries no delivery dates. For the evidence behind current capabilities,
see [What it does today](./docs/reference/capabilities.md).

<a name="horizonte"></a>

## Priorities

<a name="agora-firmar-a-fundação"></a>

### Now: validate the foundation in real installations

- Exercise Gemini Live and OpenAI Realtime with real SIP trunks and carriers.
- Test installation with more VPS providers and network configurations, including NAT and firewalls.
- Make installer and health check errors explain the action to take.
- Add screenshots to the guides as the interface settles.
- Publish the first documented carrier call. A contributor has made real calls with OpenAI
  Realtime on their own installation. The project still needs a public record of an inbound SIP
  call with audible speech and a transfer answered by a person. Report the result in an issue.
- Address the [known foundation limitations](SECURITY.md#known-foundation-limitations): record
  when a task was claimed, play a recorded message when the voice engine drops, strengthen
  isolation against SQL injection, and persist the sign-in rate limit across restarts.
- Play the recording notice before the greeting. It currently follows the greeting.
- Reject unknown fields in panel routes. At present, a misspelled field can return success
  without saving the change.

<a name="a-seguir-o-agente-faz-mais-e-o-humano-enxerga-mais"></a>

### Next: more agent actions and more visibility for people

- A voice pipeline that combines transcription, a text model, and speech synthesis as an
  alternative to direct voice engines.
- New tools for scheduling, CRM, and payments.
- An ARCANEX CRM connector.
- Assisted transfer, where the agent explains the call before handing it over.
- A live supervision panel.
- Call queues and business hours.
- WhatsApp calls answered by the agent via WaCalls, optional and disabled by default.

<a name="depois"></a>

### Later

- Voice IVR.
- Multiple businesses in one panel. The database already supports multiple organizations.
- A course for operators.

<a name="fora-do-horizonte-por-enquanto"></a>

### Outside the current roadmap

- **Visual flow builder.** Configure agents through instructions and tools.
- **Features that make mass dialing easier.** The [product rules](GOVERNANCE.md) exclude them.

<a name="frentes-abertas-para-a-comunidade"></a>

## Open areas for contributors

Each area has a size estimate, a reason, and a starting point in the code. Before starting,
claim the issue or open one, as described in [Contributing](CONTRIBUTING.md).

**S** fits in one small PR. **M** needs several PRs or one PR with a contract test.
**L** needs a design discussion before the first PR.

| Area | Size | Why | Starting point |
|---|---|---|---|
| Voice pipeline (STT + LLM + TTS) | L | Choose the voice, model, and cost independently. Use providers that lack a direct voice engine | The `VoiceEngine` interface and a new file under `packages/voice-engine/src/engines/` |
| More direct voice engines | M | Expand price and quality options for Brazilian Portuguese | The `VoiceEngine` interface. See [Adding a voice engine](docs/guides/adicionar-um-motor-de-voz.md) |
| Scheduling tool | M | Booking and rescheduling are frequent phone requests | The `Tool` interface and a new file under `packages/tools/src/tools/` |
| CRM tool | M | Identify the caller and record what was agreed | The `Tool` interface. See [Adding a tool](docs/guides/adicionar-uma-ferramenta.md) |
| Payment tool | M | Send a payment link while the caller is on the line | The `Tool` interface. Use `request_approval` when an amount is involved |
| ARCANEX CRM connector | L | Connect calls and CRM records for people who run both products | The `send_whatsapp` tool and `whatsapp.connector` configuration in `packages/tools`. The connector keeps the retained `deskcomm` protocol. See [decision 0022](docs/decisions/0022-conector-com-o-deskcomm-pelo-mcp.md) |
| WhatsApp calls | L | Many customers call businesses on WhatsApp. [WaCalls](https://github.com/JotaDev66/WaCalls) (MIT), already used in ARCANEX CRM, bridges WhatsApp calls in a self-hosted installation. It pairs the account by QR code as a linked device outside the official API. WhatsApp may block the number, so keep the feature optional, disabled by default, and subject to the outbound call rules | Call intake and audio server in `apps/voice`, and QR-code pairing in `apps/panel/src/server/whatsapp.ts`. See the [WhatsApp calling design and early decision requests](docs/specs/2026-11-12-ligacao-pelo-whatsapp.md) |
| Call queues and business hours | M | Many calls are missed after hours or when everyone is busy | Call intake in `apps/voice`, and agent and line screens in `apps/panel` |
| Voice IVR | M | Route the call to the right agent before the conversation starts | Call intake in `apps/voice`. AudioSocket already sends keypad digits |
| Assisted transfer | M | Give the person answering the transfer the context they need | The `transfer_to_human` tool in `packages/tools` and the telephony portion of the tool context |
| Live supervision panel | M | See calls in progress and intervene | `apps/panel`, using the API event stream |
| Installation behind Traefik | M | Many VPSs already have a proxy on ports 80 and 443 | `install/` and `deploy/` |
| Tools loaded from outside the repository | L | Niche tools belong outside the core. The original implementation required a fork | Tool discovery in `packages/tools`. Start with a design discussion |
| Translations | S | Maintain Portuguese and Spanish interface translations alongside English and make documentation available in more languages | Dictionaries in `apps/panel/src/i18n/` and repository documentation |
| Brazilian Portuguese latency and quality benchmarks | M | Choose a voice engine from measurements | `packages/voice-engine`, with the simulated engine as the reference script |
| Guides and course | M | Give people who do not write code a place to learn | `docs/guides/` and the repository skills |

<a name="como-uma-frente-entra-aqui"></a>

## Adding an area to the roadmap

Tie the proposal to a user need, give an entry point that avoids rewriting another component,
and follow the [product rules](GOVERNANCE.md). Open an issue or start a [GitHub discussion](https://github.com/s-actom/arcanex-voice/discussions).
