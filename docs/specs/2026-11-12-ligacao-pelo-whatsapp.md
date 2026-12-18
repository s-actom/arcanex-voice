<a name="ligação-pelo-whatsapp-atendida-pelo-agente-wacalls"></a>

# Agent-answered WhatsApp calls (WaCalls)

- **Status.** In development. Part 1 merged in #106. Part 2 is implemented and tested against a
  WaCalls mock, with no VPS proof at this point. The owner answered the section 10 decision
  requests.
- **Data:** 2026-11-12
- **Roadmap.** WhatsApp calling ([`ROADMAP.md`](../../ROADMAP.md)), size G.
- The owner approved this feature. Section 10 lists the remaining owner decisions and their
  defaults. Other implementation choices are open to review.

<a name="1-em-uma-página"></a>

## 1. Overview

The same agent answers the business's WhatsApp and telephone calls. Agent behavior, tools, recording
notice, human approval, cost and duration limits, timeline, and summary stay the same. The transport
differs, as with browser calls ([decision 0008](../decisions/0008-chamada-pelo-navegador.md)).

WaCalls is a Go service that uses a QR code to link to a number as another device. It sends call
audio to a WebRTC peer through a data channel named `pcm` as PCM16 mono at 16 kHz. WaCalls usually
connects to a person's browser. Here the peer is `apps/voice`, which connects to WaCalls on the
internal Docker network, converts 16 kHz to the system's 8 kHz, and sends audio to
`startCallSession`, as with AudioSocket and browser WebSocket.

The WebRTC peer and WaCalls share an internal network and the WhatsApp leg connects outbound, so the
design requires no new internet-facing port. ARCANEX CRM publishes a UDP port to reach the
operator's browser peer. This audio path has no browser. This was inferred from code and had yet to
be verified (section 4.2).

Section 9 lists the main risks. The published WaCalls image was from July, with only `develop`
builds. Open reports describe calls cut off at 20 seconds and missing return audio. WhatsApp may
block the number because WaCalls uses a reverse-engineered WhatsApp protocol. The first part
measures behavior before the project makes promises.

<a name="2-o-que-o-wacalls-faz-de-fato"></a>

## 2. WaCalls behavior

On November 12, 2026, the author read a clone of <https://github.com/JotaDev66/WaCalls> without
executing the software. Two project states differed materially, and most relevant functionality was
on the latter.

| Branch | Commit | Date | Features |
|---|---|---|---|
| `main` (and tag `v1.0.0`) | `edeb31f` | 25/06/2026 | Unauthenticated API (the README says "run it only on a trusted LAN"), no Docker image, and binaries in `v1.0.0` |
| `develop` | `d16a076` | 27/07/2026 | Mandatory login, automation token, webhooks, optional Postgres, published Docker image, 407 commits |

<a name="21-lido-no-código-develop-d16a076"></a>

### 2.1 Code review (`develop`, `d16a076`)

| Question | Answer | Source |
|---|---|---|
| Pairing | Scan a QR code to add a linked device through `whatsmeow`. `POST /api/sessions` creates the account and starts pairing. The code arrives by SSE (`auth-state` with `state: "qr"` and the code). | `internal/app/session/session.go:212-238` |
| Audio format | Both directions use PCM16 LE mono at 16 kHz on a WebRTC data channel labeled `pcm` created by the peer. Internally WaCalls encodes MLow (960-sample, 60 ms frames) and sends it over SRTP to the WhatsApp relays. | `internal/app/session/bridge.go:12-14, 37-47`; `internal/voip/codec/mlow/codec_test.go:15` |
| Pacing | WaCalls keeps up to four frames (240 ms) of peer audio and drops the oldest above that. Sending faster than real time loses speech. | `internal/voip/extension/audio/audio.go:71-81` |
| WebRTC peer networking | `WACALLS_WEBRTC_UDP_PORT` opens a UDP mux on the default route interface. `WACALLS_PUBLIC_IP` rewrites the candidate. Without an explicit port, WaCalls uses ephemeral ports and interface addresses. | `internal/app/webrtc.go:11-39` |
| One media leg per call | A new SDP exchange for the same call replaces and closes the previous leg. | `internal/app/session/session.go:274-290` |
| Peer disconnection | The call waits 30 s for the peer to return before ending. | `session.go:55-57, 296-305` |
| Events | SSE on `GET /api/events`: `session-list`, `session-qr`, `auth-state`, `incoming`, `incoming-claimed`, `call-status` (`starting`, `ringing`, `connected`, `reconnecting`, `ended`), `call-ended` with `reason`, `call-list` (initial snapshot), `call-quality`, `call-mark`, `call-relay`, `call-peer-mute`, and `ping`. | `internal/app/events/broker.go:118-180, 203, 222`; `callregistry.go:16-20, 63, 139, 198` |
| End reasons | `user_ended`, `declined`, `timeout`, `busy`, `cancelled`, `failed`, `do_not_disturb`, `unknown` | `internal/voip/core/types.go:32-39` |
| Timeouts | Ringing/answer timeout 60 s, media connection 30 s, reconnection 75 s, and maximum call length 4 h. The 5 s no-media threshold applies to the WhatsApp relay leg rather than the WebRTC peer (`callmanager_media.go:103-113, 122-128`). At timeout, WaCalls switches to `reconnecting` and rebuilds relays (`callmanager_relay.go:118-146`). It hangs up only if relay media fails to return within 75 s. WaCalls sends silence to WhatsApp every 60 ms when the peer sends nothing (`internal/voip/extension/audio/audio.go:101-127`). Part 2 corrected the earlier reading that the 5 s timeout ends the call. | `internal/voip/call/callmanager_timeout.go:20-25, 71-91` |
| Authentication | WaCalls requires an administrator at startup (`WACALLS_ADMIN_USER` and `WACALLS_ADMIN_PASSWORD` seed the first one). Every `/api` route requires a login cookie or `Authorization: Bearer <WACALLS_API_TOKEN>`, compared in constant time. `/healthz` is open. WaCalls also accepts the token in `?access_token=`. | `internal/app/server.go:76-91`; `internal/app/auth.go:17-53`; `internal/app/routes.go:60-64` |
| Call ownership | `X-Client-Id` identifies the owner. An owner may hold only one active call (`409 operator already on a call`). | `internal/app/handlers_call.go:107-128` |
| Answering | `POST .../calls/{id}/accept`. WaCalls does not auto-answer calls. | `handlers_call.go:107-128` |
| Outbound | `POST /api/sessions/{sid}/calls` with `{ phone }`. Build the destination directly from the digits with `types.NewJID`, without a lookup. | `internal/app/session/commands.go:27-42` |
| Caller identity | The peer arrives as a JID. For `@lid` (hidden number), WaCalls looks up the phone number in its local store. Without a match, it keeps `@lid`. | `internal/app/session/contacts.go:54-63` |
| Cap | `-max-calls-per-session`, default 8 | `cmd/server/main.go:26` |
| Pair again | `POST /sessions/{sid}/pair` replaces the WhatsApp client, but the call subsystem still uses the old client. ARCANEX CRM measured this defect (section 7). | `session.go:335-340` |

<a name="22-o-que-só-o-readme-afirma"></a>

### 2.2 Claims from the README

- "Stable": inbound and outbound calls reach `ACTIVE` with audio in both directions.
- Image size around 30 MB. The registry reported 18.5 MB compressed for amd64. On-disk size was
  unmeasured.
- The README lists `ghcr.io/jotadev66/wacalls` with `:latest`, `:develop`, `:vX.Y.Z`, and `-pure`
  variants. On November 12, 2026, the registry listed only `develop`, `develop-pure`, and `sha-*`
  tags. It did not list `latest` or `v1.0.0`.
- Signed webhooks (`call.ringing`, `call.active`, `call.ended`) use an in-memory queue that drops
  events on error.

<a name="23-imagem-licença-atividade"></a>

### 2.3 Image, license, and project activity

| Item | Finding | Verification source |
|---|---|---|
| Image | `ghcr.io/jotadev66/wacalls:develop` index `sha256:9ff52ef9455cf42125a911c38bb8c855f0cc205516cada2054e5c05546909022`, amd64 and arm64. Built July 27, 2026 from `d16a076` according to label `org.opencontainers.image.revision`. This image uses a native codec (cgo). The `develop-pure` digest is `sha256:a71693da089968950c574a8c80a99220df496de27a4cfda4f29c2457e29bb29a`. | Registry API, without pulling the image. |
| Same image as ARCANEX CRM | Yes. Same digest on ARCANEX CRM `main` when reviewed (`docker-compose.prod.yml`, `wacalls` service). | File fetched with `gh api` |
| License | MIT. The bundled MLow codec retains its original MIT license. | `LICENSE`; `internal/voip/codec/mlow/LICENSE` |
| Maintainers | JotaDev66 (owner) and Joseph Fernandes (`jobasfernandes`), who authored most of `develop`. | `git log` |
| Activity | Most recent code commit in `develop` was July 27, 2026. After that, only Dependabot PRs. The repository last received a push October 7, 2026. At review time, 316 stars, 150 forks, and 9 open issues. | GitHub API |
| Main dependency | `whatsmeow` (MPL-2.0) lists calls as unimplemented in its README. WaCalls adds its own calling layer. | `whatsmeow` README |

<a name="24-issues-abertas-que-pesam"></a>

### 2.4 Relevant open issues

- **#38 (July 14).** In `v1.0.0`, WhatsApp ends a call at 20 to 22 s even with bidirectional audio.
  No response was recorded. Whether `develop` fixes it was unknown.
- **#59 (opened November 12).** An outbound call reaches `ACTIVE` and sends audio but receives none.
  The report also says pairing with the `whatsmeow` version pinned on `main` fails with "Client
  outdated (405)". The owner's only response was "Utilize a branch develop".
- **#31 (July 2).** Requests updating `whatsmeow` for passkey-based pairing. `develop` uses a July
  13 version after the cited fix. Pairing with that version remained unverified at review time.

<a name="3-o-caminho-de-uma-ligação"></a>

## 3. Call flow

The existing `call_events` events appear in parentheses. This flow needs no new event kinds.

1. **Ringing.** Someone calls the number in WhatsApp. The main phone, linked devices, and WaCalls
   ring. WaCalls emits `incoming` and `call-status: ringing`.
2. **Admission.** The voice process receives `incoming` through an existing SSE connection. Resolve
   the organization from the WaCalls session and find its WhatsApp agent. As with trunk admission
   (`inbound.ts:57-83`), check that the agent is enabled and under the inbound limit in the
   transaction that creates `calls`. Use `direction = 'inbound'`, normalize the caller into
   `from_e164` (section 5.3), and set `to_e164` to the connected number.
3. **Leave calls unanswered when refused.** Without an enabled agent or when over the limit, record
   `call_refused` and the panel notice. Do not answer or decline the WhatsApp call, so phones and
   linked devices can still ring. Declining on one linked device might end it everywhere. The design
   did not measure that behavior.
4. **Answer.** Open WebRTC with `POST .../calls/{id}/webrtc` and a call-specific `X-Client-Id`, then
   send `POST .../accept`. The WaCalls client and ARCANEX CRM exchange SDP before accepting (spec
   18, section 5.3).
5. **Conversation.** Run `startCallSession` with the WhatsApp transport: recording notice and
   greeting (`call_started`, `call_answered`, `recording_notice`), transcripts (`transcript_user`,
   `transcript_agent`), tools, approval, and cost (`tool_called`, `tool_result`,
   `approval_requested`, `approval_decided`, `cost_ceiling_reached`). Set `channel: "whatsapp"` on
   `call_started`, matching the browser call's `channel: "web"` pattern.
6. **Audio.** For inbound audio, `resample` from 16 kHz to 8 kHz. For outbound audio, `resample`
   from 8 kHz to 16 kHz and deliver one frame every 20 ms at real-time pace (WaCalls drops audio
   above 240 ms, section 2.1). On caller interruption, `clearAudio` drains the local queue.
7. **End.** WaCalls `call-ended` triggers `onHangup` when the caller hangs up. Use
   `DELETE .../calls/{id}` on `end_call`, cost ceiling, or maximum duration. On engine failure, play
   a beep and end. If WebRTC disconnects, WaCalls waits 30 s and ends the call. Record `call_ended`
   and enqueue the summary (`task_queued`).
8. **Panel.** The call appears in Calls with channel WhatsApp and the caller's number.

<a name="4-onde-cada-peça-mora"></a>

## 4. Component locations

<a name="41-peças"></a>

### 4.1 Components

| Component | File | Responsibility |
|---|---|---|
| Service | `deploy/docker-compose.yml`, service `wacalls` in the `whatsapp-calls` profile | Digest-pinned image, `internal` network, no published ports, `wacalls-data:/data` volume, and `mem_limit` to measure in part 1 |
| Credentials | `install/_common.sh`, with `ensure_wacalls` following `ensure_waha` | Generate a random `WACALLS_API_TOKEN` and administrator username/password in `deploy/.env`. Nobody needs to open the WaCalls screen or see these values. Only services `wacalls` and `voice` receive them. |
| Enable and disable service | `install/agent.sh`, `converge_whatsapp_calls`, and third response field in the installer agent route | Follow WAHA (section 6). |
| Database | Migration for table `whatsapp_call_sessions` | `organization_id`, `service_wanted`, `session_name`, `wacalls_session_id`, `status`, `failure`, `phone_e164`, `connected_at`, `agent_id`, `updated_at`, with RLS and unique organization index as in `whatsapp_sessions`. Add the service state columns to `update_agent_status`. |
| WaCalls client | `apps/voice/src/wacalls-client.ts` | HTTP Bearer authentication, SSE with reconnect and increasing backoff, and zod validation for every response. Only the voice process calls WaCalls. |
| Channel entry and exit | `apps/voice/src/whatsapp-calls.ts` | Read SSE, resolve the session, create the call, answer, connect the peer, and start the conversation. Cache the QR code in memory for the panel and reconcile with `call-list` on each reconnect. |
| Transport | `apps/voice/src/whatsapp-transport.ts` | `CallTransport` over `pcm` with resampling |
| Pacing | `apps/voice/src/pacer.ts`, extracted from `web-transport.ts` | The 20 ms output queue lives in the browser transport (`web-transport.ts:58-98`). Reuse it for both transports instead of copying it. |
| Internal API | New routes in `apps/voice/src/internal-api.ts` | Give the panel state, QR code, connect, disconnect, and health results. |
| Panel | `apps/panel/src/server/whatsapp-calls.ts`, `apps/panel/src/app/api/v1/whatsapp-calls/` routes, Settings block, and `whatsapp-calls` dictionaries in pt-BR, en, and es | The panel talks only to the voice process. |
| Health | `apps/panel/src/server/health.ts`, with `whatsapp_calls` in `HEALTH_ORDER` | Section 5.5 |

The client belongs in `apps/voice`, since no tool calls WaCalls. WAHA remains in
`packages/tools/src/connectors/`. The QR code arrives on the same SSE stream the voice process keeps
open. The token stays in that process.

<a name="42-convenções-do-agentsmd"></a>

### 4.2 `AGENTS.md` conventions

| Convention | How this fits |
|---|---|
| One file per component | The change has one file for the transport and one for the entry point, with no tool or engine registry changes. |
| Configure in the panel | Enable the service, connect the number, pick an agent, and disable it in Settings. No SSH step. |
| Environment variables | Only the three values the installer generates. Enablement comes from the panel request. |
| Record activity | Use existing `call_events`. Connection and disconnect become `notifications`, following WAHA ([decision 0012](../decisions/0012-whatsapp-por-qr-code.md), alternatives considered). |
| `withOrg` | Resolve the organization from the WaCalls session and write within `withOrg`. Looking up a session by WaCalls ID crosses organizations. Add a scoped function in `packages/core/src/routing.ts` alongside `resolveInboundRoute`, which already handles trunk lookup. Add no new `withSystem` allowlist file. |
| Optional and off by default | The Compose profile activates only where requested, with no image pull before that. |
| Validate external input with zod | WaCalls SSE events and HTTP responses |
| Encrypted secrets | Keep installer-generated WaCalls token and password in `deploy/.env`, as for the WAHA key. No operator secrets are stored in the database for this integration. |
| Test clocks and ports | Use an injected `Clock` and a mock WaCalls server on port `0`. |

<a name="43-rede-sem-porta-nova-a-confirmar"></a>

### 4.3 Network without a published port (unverified)

According to section 2.1, without `WACALLS_WEBRTC_UDP_PORT` or `WACALLS_PUBLIC_IP`, WaCalls
advertises its container interfaces, reachable by `voice` on the `internal` network. The WhatsApp
relay leg goes outbound and the Compose `internal` network has egress. The design publishes no port.
Part 2 tests this. The fallback is a fixed `WACALLS_WEBRTC_UDP_PORT` without publishing it.

<a name="44-o-par-webrtc-no-node"></a>

### 4.4 WebRTC peer in Node

The voice process needs a WebRTC data-channel implementation. Two candidates were checked on npm on
November 12, 2026.

| Library | Version | License | Notes |
|---|---|---|---|
| `werift` | 0.27.0 | MIT | Pure TypeScript. Requires Node 22 or later, matching the project. |
| `node-datachannel` | 0.33.6 | MPL-2.0 | Native `libdatachannel` binding. The base image uses Alpine (musl), and a prebuilt binary for it was unverified. |

Recommend `werift` to avoid native code in the image. Neither was tested against WaCalls at this
point. Part 2 uses contract tests to choose.

<a name="5-ligação-com-o-que-já-existe"></a>

## 5. Existing system integration

<a name="51-teto-de-simultâneas-e-de-custo"></a>

### 5.1 Concurrent call, cost, and duration limits

- **Inbound concurrency.** WhatsApp calls count toward the same cap as carrier calls
  (`inbound.max_concurrent_calls`) under the same organization lock. Both have the same voice engine
  cost. The query in `inbound.ts:78-81` already counts calls with `to_e164` set. Update its comment
  and panel copy to include carrier and WhatsApp calls.
- **WaCalls cap.** Set `-max-calls-per-session=50`, matching the upper bound in `inboundLimitSchema`
  (1 to 50). Retain ARCANEX Voice's policy and use WaCalls as a second check.
- Reuse call cost and duration limits from `call-session.ts`. In this design, WhatsApp contributes
  no per-minute charge. Measure the engine cost as usual.

<a name="52-o-agente-que-atende"></a>

### 5.2 Answering agent

Choose one agent per connected number in Settings (`whatsapp_call_sessions.agent_id`). Without an
assigned agent, the service can run and stay connected but answers no calls. Explain that in the
panel and show a health warning.

<a name="53-quem-ligou-e-a-lista-de-não-ligar"></a>

### 5.3 Caller identity and do-not-call

- Read the phone number from the JID (`55319…@s.whatsapp.net`) and call `toE164`. ARCANEX CRM
  measured Brazilian mobile numbers registered in WhatsApp without the ninth digit (spec 18, section
  4.1). Store the number WhatsApp reports and compare both forms for contacts and do-not-call. Keep
  that equivalence in one place in `packages/core`, near `toE164`.
- For an unresolved `@lid`, leave `from_e164` null and explain in the timeline that WhatsApp did not
  provide a number. Tools targeting the call's number tell the model there is no number available.
- **Do-not-call.** This does not block answering an inbound caller. It applies to outbound calls in
  full (5.6).

<a name="54-transferência-para-humano"></a>

### 5.4 Transfer to a person

WhatsApp calls bypass Asterisk and WaCalls has no transfer operation. The first release handles
transfer requests as follows.

- The transport reports it cannot transfer. In one place in `call-session.ts`, clear `transferTo` on
  cost ceiling and engine failure and end after the usual farewell.
- Give `transfer_to_human` the channel capability in context. Return that transfer is unavailable
  and suggest leaving a message (notify_human). Do not emit `transfer_started` without a transfer.

Browser calls currently record transfers that never happen (`web-transport.ts:26-29`). The same
capability check could fix them under a separate decision.

A real transfer could place a trunk call to `transfer_to_e164` and bridge both audio legs in the
voice process. That is a separate decision in section 10, item 6.

<a name="55-saúde"></a>

### 5.5 Health

Add a `whatsapp_calls` row following `whatsappLine` (`health.ts:149-158`).

| State | Health row |
|---|---|
| Service not requested | OK, not installed |
| Requested, preparing | OK, preparing |
| Installer agent failed to start the service | Warning with the reason |
| Service running, but the voice process cannot reach SSE | Warning, service unavailable |
| Service running without a number | Warning, no number |
| Number connected without an assigned agent | Warning, no agent to answer |
| Number disconnected (`auth-state` `logged_out`) | Warning, disconnected, with the 14-day note below |
| Number connected and agent selected | ok |

WhatsApp disconnects linked devices when the main phone is unused for over 14 days ([help
center](https://faq.whatsapp.com/378279804439436/?cms_platform=android), reviewed November 12,
2026). Show that explanation on disconnect.

<a name="56-a-ligação-de-saída"></a>

### 5.6 Outbound calling

Outbound is outside the first four parts. If the owner approves (section 10, item 1), keep it
disabled by default and require `checkOutboundAllowed` with `lineE164` set to the connected number.
Enforce enabled policy, calling window, do-not-call, daily limit, and attempts per contact.
`outbound-requires-policy` already rejects alternate origination paths. Dial the address WhatsApp
registered, accounting for the optional ninth digit. For an organization with WAHA connected, reuse
its `check-exists` lookup as ARCANEX CRM does.

<a name="6-instalação-pela-tela"></a>

## 6. Installation from the panel

Follow the WAHA installation flow ([decision 0010](../decisions/0010-atualizar-pela-tela.md) and
[decision 0012](../decisions/0012-whatsapp-por-qr-code.md)).

1. Settings → WhatsApp calls shows that the service is not installed, along with measured resource
   use and the risk of losing WhatsApp access. Offer Install WhatsApp calling service to owners and
   administrators.
2. Save `service_wanted` in the panel. Add `whatsappCalls` as a third field in the installer agent
   route response. This meets decision 0010: (a) desired state only, (b) action defined by the kit
   with the image pinned in Compose, (c) reversible without losing data (keep the pairing volume),
   and (d) disk and memory checks first. Add a line to decision 0010 as for WAHA.
3. The agent starts the `whatsapp-calls` profile, sets `DESKVOICE_WHATSAPP_CALLS=on` in
   `deploy/.env`, and reports its state on the next check-in with the same codes as WAHA.
4. After the service starts, Connect number asks the voice process to open a WaCalls session with
   `POST /api/sessions` under a name derived from the organization ID. The QR code arrives over SSE.
   Poll every 5 s while the user is waiting to scan it in WhatsApp → Linked devices.
5. Choose the agent that answers inbound calls.
6. Disconnect calls `logout` followed by `DELETE` for the WaCalls session. Remove the service only
   after disconnection and require confirmation naming the number.

**Resources.** The compressed image was 18.5 MB (registry, November 12, 2026). Idle and connected
memory and on-disk size were unmeasured. Part 1 records measured values in the decision record and
panel as for WAHA. ARCANEX CRM's `mem_limit: 256m` is a configured ceiling.

Backups exclude `wacalls-data` for the same reason as `waha-sessions`: it stores live device
credentials.

<a name="7-wacalls-e-waha-no-mesmo-número"></a>

## 7. WaCalls and WAHA on the same number

**Initial device-limit reading.** WhatsApp allows up to four linked devices and the reviewed help
pages say calls ring on all linked devices at that count ([linked
devices](https://faq.whatsapp.com/378279804439436/?cms_platform=android), [multi-device call
handling](https://faq.whatsapp.com/395911122612120/?cms_platform=android), reviewed November 12,
2026). WAHA and WaCalls occupy two slots. With more than four linked devices (Meta Verified or Meta
One), the original reading was that only the primary phone rings. The design calls for displaying
that limitation.

> **November 20 revision (#489).** A WhatsApp Business account with four linked devices including
> WaCalls rang only on the phone and stopped ringing in WhatsApp Web. The earlier assumption about
> up to four devices is unreliable. The primary phone may count, or Business accounts may follow a
> different rule. The cause was unconfirmed. The screen and guide advise using at most two other
> linked devices alongside ARCANEX Voice. Health shows OK only after a WhatsApp call has been received
> since connection.

ARCANEX CRM allows both on the same number (spec 18, section 1.2, item 1). It measured calling on a
VPS on September 15, 2026 with WAHA active for the same organization (spec 18, section 4.1). It did
not publish a measurement of blocked numbers under that configuration.

Using both on one number concentrates the risk. If WhatsApp blocks it, both messaging and calling
stop. Compare `whatsapp_sessions.phone_e164` against the WaCalls number and show this warning when
they match.

> This number is also connected for messaging. Two devices are linked to the same WhatsApp number.
> If it is blocked, messaging and calling both stop. Under the original assumption about four linked
> devices, more than four devices would ring only on the phone.

If the owner disallows sharing a number (section 10, item 2), reject the second connection and
identify the service already using it.

<a name="8-o-que-vem-do-deskcommcrm"></a>

## 8. Lessons from ARCANEX CRM

Reviewed `~/ARCANEX CRM-curso` at `07238b65c8` from October 26, 2026. On November 12, ARCANEX CRM
`main` had the same image digest. The only later change to `lib/wacalls/` was `a2eb56fb6f` (October
29, added contact number).

ARCANEX CRM operators answer WaCalls from a browser. Its attempt to bridge `pcm` to OpenAI Realtime
via the browser, PR #1544, closed without merge on September 23, 2026. ARCANEX Voice would be the first
of the two to handle calls with an agent on the server.

<a name="lições-sem-código"></a>

### Lessons without copying code

| Lesson | Source |
|---|---|
| Avoid `POST /sessions/{sid}/pair`: it replaces the client but leaves dialing tied to the old one until the container restarts. To pair again, delete and recreate the session. | `lib/wacalls/client.ts:218-249`; spec 18, line 157 |
| The first QR code arrives over SSE before session creation returns its ID. Match it by name using the organization's full UUID. | `lib/wacalls/nome-da-sessao.ts:1-20`; spec 18, lines 176-189 |
| `call-status` omits direction. `call-list` includes it. Read the `call-list` snapshot on reconnect to recover calls that began while the bridge was down and are still active. | `lib/wacalls/events-bridge.ts:254-278, 534-585` |
| A `logged_out` `auth-state` means unlinked. `paired: false` with `state: "qr"` is a pending pairing. | `events-bridge.ts:169-232` |
| Use a distinct `X-Client-Id` per call. Reuse causes a 409 on simultaneous calls. | `client.ts:116-133`; spec 18, line 170 |
| Each call has one audio leg. A newer SDP exchange closes the preceding leg without notice. | spec 18, line 237 |
| WhatsApp registers many numbers without the ninth digit. Dialing the expanded form can target a nonexistent address. | spec 18, line 159 |
| The history response changed from `{rows}` to `{calls, nextCursor}` when authentication was added. | `client.ts:26-31, 169-189` |
| In `whatsmeow`, "websocket not connected" in the observed case came from the `/pair` defect. | `client.ts:218-249` |

<a name="código-que-pode-vir-com-crédito-em-creditsmd"></a>

### Reusable code with credit in `CREDITS.md`

- Adapt the call end-reason messages from `lib/wacalls/motivo-da-chamada.ts:19-39` (MIT) into the
  three-language panel dictionary.

<a name="o-que-não-serve"></a>

### Outside the reuse scope

- Browser dialing and answering UI, browser WebRTC connection, and the one-tab-with-audio rule. The
  voice path has no browser.
- Publishing the UDP port and setting `WACALLS_PUBLIC_IP` are needed in the CRM because its peer is
  a browser.
- CRM-specific `voice_calls`, pipeline activity, Supabase Realtime, and muting the conversation AI
  while the call is active.

In part 1, add WaCalls to the external software credits in `CREDITS.md` (MIT, image referenced and
not republished, unaffiliated with WhatsApp). Credit these lessons under ARCANEX CRM.

<a name="9-riscos-e-o-que-não-se-sabe"></a>

## 9. Risks and open questions

| Risk | Evidence | Mitigation |
|---|---|---|
| **Number suspension** | In the November 12, 2026 terms review, the Acceptable Use Of Our Services section described restrictions on automated access and reverse engineering, and allowed suspension ([terms](https://www.whatsapp.com/legal/terms-of-service)). WaCalls ports Meta's codec and implements call signaling without the official API. Suspension rate was unmeasured. | Disable by default and disclose the issue before installation in the panel and guide and in `SECURITY.md`. Exclude mass dialing under rule 3 in `GOVERNANCE.md`. |
| **July image in the `develop` channel** | Only `develop` had authentication and an image at the time, without a versioned release. Pairing may stop if Meta requires a newer client. Issue #59 reports this on `main`. | Pin the digest. If pairing fails in part 1, follow section 10, item 5. |
| **Call ends at 20 s** | Issue #38 covers `v1.0.0`. Behavior on `develop` was unknown. | Part 2 requires a conversation longer than two minutes. |
| **No return audio** | Issue #59 covers an outbound call on `main`. | Part 2 requires a person to hear audio in both directions. |
| **WebRTC peer in Node** | No WebRTC library was tested with WaCalls. | Contract test in part 2. |
| **Network without published ports** | Code reading only (section 4.3). | Verify in part 2. |
| **Pacing** | WaCalls discards buffered audio above 240 ms. | Pace the transport at 20 ms per frame and test with an injected clock. |
| **Agent answers before staff** | If the agent answers in under one second, the office phone may briefly ring and stop. | Section 10, item 4. |
| **Declining from a linked device** | It is unknown whether declining ends the call on every device. | The design does not decline (section 3, step 3). |
| **8 kHz audio** | WaCalls delivers 16 kHz, and ARCANEX Voice uses 8 kHz throughout. This gives fixed-line telephone voice quality. | Accepted for this capability. Changing the `VoiceEngine` audio format is separate work. |
| **Memory and disk use** | Unmeasured. | Part 1 |
| **Pairing volume on restore** | Excluded from backup, like WAHA. | Ask the user to scan the QR code again. |
| **More than four linked devices** | Under the original assumption, calls ring on the primary phone only. | Explain in the panel. |
| **Primary phone unused for 14 days** | Linked devices disconnect. | Health row and warning. |
| **Caller with hidden number (`@lid`)** | No phone number, do-not-call check, or follow-up message for that caller. | Section 5.3 |

**No runtime WaCalls proof at design time.** The findings above come from source, documentation, and
registry inspection.

<a name="10-pedidos-de-decisão-ao-dono"></a>

## 10. Owner decisions

File decision requests as issues using `GOVERNANCE.md`. Parts 1 through 3 proceed except where
stated. On November 12, 2026, the owner accepted all six recommendations. Each decision records the
response.

<a name="decisão-a-ligação-de-saída-pelo-whatsapp-entra"></a>

### Decision: add outbound WhatsApp calls?

**November 12, 2026 owner response: C, leave outbound out for now.** Original reply: "Pode seguir
sua recomendação nas decisões em aberto".

**Decider.** Project owner. **Waiting on this decision.** Part 4 only.

<a name="opções"></a>

#### Options
- **A.** Add outbound calling off by default, using the existing outbound policy with the connected
  number as the line. Verify the WhatsApp address before calling and maintain another outbound path.
  Calling people who have never contacted the number increases suspension risk on an unofficial
  client (the rationale in decision 0012, decision 3).
- **B.** Outbound for returning WhatsApp calls from the last N days only. This adds a rule that
  requires a panel and tests.
- **C.** Leave outbound out for now. Operators can use the trunk to call back or wait for this
  feature.

<a name="recomendação"></a>

#### Recommendation
Recommend C. The request centers on answering callers, and outbound calling creates the greater
suspension risk for the operator's number.

<a name="se-ninguém-responder-em-14-dias-vale-c"></a>

#### Default to C after 14 days without a response.

<a name="não-medido"></a>

#### Unmeasured
Outbound WaCalls behavior on `develop`. Issue #59 reports outbound calls without return audio on
`main`. Suspension rates remain unknown.

<a name="decisão-o-mesmo-número-pode-estar-no-wacalls-e-no-waha-ao-mesmo-tempo"></a>

### Decision: allow WaCalls and WAHA on the same number?

**November 12, 2026 owner response: A, allow it with the section 7 warning.** Original reply: "Pode
seguir sua recomendação nas decisões em aberto".

**Decider.** Project owner. **Waiting on this decision.** Part 1 panel copy.

<a name="opções-1"></a>

#### Options
- **A.** Allow it with the section 7 warning. Suspension of a shared number stops messaging and
  calling together.
- **B.** Refuse a connection for a number already used by the other service. Operators with one
  number (most small businesses in the design's assumption) must choose between calls and messages.
- **C.** Skip the check. The operator will not see a warning about the combined risk.

<a name="recomendação-1"></a>

#### Recommendation
Recommend A because customers know one number and call that number. This matches ARCANEX CRM.

<a name="se-ninguém-responder-em-14-dias-vale-a"></a>

#### Default to A after 14 days without a response.

<a name="não-medido-1"></a>

#### Unmeasured
Whether two unofficial linked devices on one number increase suspension risk compared with one.

<a name="decisão-o-aviso-de-gravação-vale-também-na-ligação-pelo-whatsapp"></a>

### Decision: play the recording notice on WhatsApp calls?

**November 12, 2026 owner response: A, use the same rule as telephone.** Original reply: "Pode
seguir sua recomendação nas decisões em aberto".

**Decider.** Project owner. **Waiting on this decision.** Nothing. The current code already follows
the default.

<a name="opções-2"></a>

#### Options
- **A.** Use the telephone behavior and play the Settings notice before the greeting. Adds two to
  four seconds to each call opening.
- **B.** Configure notice by channel and allow disabling it on WhatsApp. This adds a setting and can
  retain conversations without a notice.
- **C.** Omit the notice on WhatsApp, with the same effect as B for every installation.

<a name="recomendação-2"></a>

#### Recommendation
Recommend A because the conversation is recorded in the same way, and `call-session.ts` already
plays the notice on all calls (`call-session.ts:280-282, 317`). No additional code is required.

<a name="se-ninguém-responder-em-7-dias-vale-a"></a>

#### Default to A after 7 days without a response.

<a name="não-medido-2"></a>

#### Unmeasured
The design checked this behavior in code.

<a name="decisão-o-agente-atende-na-hora-ou-deixa-tocar-antes-no-celular"></a>

### Decision: answer immediately or let the phone ring first?

**November 12, 2026 owner response: A, answer immediately.** Original reply: "Pode seguir sua
recomendação nas decisões em aberto".

**Decider.** Project owner. **Waiting on this decision.** Nothing in part 2, which defaults to
answering immediately.

<a name="opções-3"></a>

#### Options
- **A.** Answer immediately. Staff holding the phone will not have time to answer first.
- **B.** Wait for a configurable ring interval (for example 10 s) before answering. This adds a
  setting and caller wait time. WaCalls requires an answer within 60 s.
- **C.** Answer outside business hours only. This depends on the unimplemented Queues and business
  hours workstream.

<a name="recomendação-3"></a>

#### Recommendation
Recommend A because the request is for the agent to answer calls. Option B is reversible and can be
added later without changing the rest.

<a name="se-ninguém-responder-em-14-dias-vale-a-1"></a>

#### Default to A after 14 days without a response.

<a name="não-medido-3"></a>

#### Unmeasured
What happens to the primary phone when a linked device answers. `develop` says the other devices
stop ringing (`48d04ac`). This was unverified.

<a name="decisão-de-qual-imagem-do-wacalls-o-deskvoice-depende"></a>

### Decision: which WaCalls image should ARCANEX Voice use?

**November 12, 2026 owner response: A, pin the authors' `develop` image by digest.** Original reply:
"Pode seguir sua recomendação nas decisões em aberto".

**Decider.** Project owner. **Waiting on this decision.** Part 1 only if the July image cannot pair.

<a name="opções-4"></a>

#### Options
- **A.** Use the authors' `develop` image by digest, as ARCANEX CRM does. It depends on a test
  channel last updated July 27. Update the digest when the authors publish a new image.
- **B.** Build and publish a ARCANEX Voice image from a pinned WaCalls commit as MIT permits, updating
  `whatsmeow` when needed. The project would maintain the Go build and respond to WhatsApp changes.
- **C.** Wait for a published release from the authors. The feature remains pending with no
  deadline.

<a name="recomendação-4"></a>

#### Recommendation
Recommend A while pairing and calls work. Consider B if part 1 verifies that the July image can no
longer pair.

<a name="se-ninguém-responder-em-14-dias-vale-a-2"></a>

#### Default to A after 14 days without a response.

<a name="não-medido-4"></a>

#### Unmeasured
Whether the July image can still pair a number at the time of this decision.

<a name="decisão-transferir-a-ligação-do-whatsapp-para-uma-pessoa-pelo-tronco"></a>

### Decision: transfer WhatsApp calls to staff through the trunk?

**November 12, 2026 owner response: A, omit transfers on this channel and offer to take a message.**
Original reply: "Pode seguir sua recomendação nas decisões em aberto".

**Decider.** Project owner. **Waiting on this decision.** Nothing in parts 1 to 4.

<a name="opções-5"></a>

#### Options
- **A.** Offer to take a message (`notify_human`) and say in the WhatsApp settings that transfers
  are unavailable. A caller who asks for a person waits for someone to return the call.
- **B.** Bridge through the trunk. The voice process calls `transfer_to_e164` through Asterisk and
  bridges the audio. Requires a trunk, a paid outbound carrier call, and a new audio mixing
  component.
- **C.** Bridge to a person in the browser panel. This depends on the unimplemented live supervision
  panel.

<a name="recomendação-5"></a>

#### Recommendation
Recommend A now. It accurately reports available behavior and adds no call costs. Consider B
separately after measuring actual WhatsApp call usage.

<a name="se-ninguém-responder-em-14-dias-vale-a-3"></a>

#### Default to A after 14 days without a response.

<a name="não-medido-5"></a>

#### Unmeasured
Whether the leg to a staff member must follow outbound policy. Today's trunk transfers use the
Asterisk dialplan (`deskvoice-transfer`, see `apps/voice/src/asterisk-transport.ts`) and bypass
`checkOutboundAllowed`.

<a name="11-fatias-de-entrega"></a>

## 11. Implementation parts

Use an independently verified PR for each part, with review by a session other than the author.

<a name="fatia-1-o-serviço-sobe-e-pareia"></a>

### Part 1. Start the service and pair a number

Add the `whatsapp-calls` Compose profile, installer credentials, third installer agent field,
migration, voice process HTTP and SSE client, internal routes, Settings block, health row,
`CREDITS.md`, `SECURITY.md`, guide `docs/guides/ligacao-pelo-whatsapp.md`, and fragment in
`.changes`. At this point calls are not answered. The panel says answering comes in the next
release.

**Verification.** Run `pnpm verify` and `pnpm test:db`. Test the client with a WaCalls mock
implementing section 2.1 formats, including QR arriving before the ID, and the kit's third response
field. On a VPS, install from the panel, scan the QR code with a real phone, find it under Linked
devices, disconnect from the phone and watch Health, and remove the service and measure freed memory
and disk. Record idle and paired memory and disk use in the decision record and panel.

<a name="fatia-2-a-ligação-recebida-chega-ao-agente-com-áudio"></a>

### Part 2. Receive inbound calls with audio

Add a WebRTC peer in the voice process, `whatsapp-transport.ts`, shared `pacer.ts` from the browser
transport, inbound agent and limit checks and answering, and a no-transfer capability.

Implementation changes (November 12, 2026, branch `feat/ligacao-whatsapp-fatia-2`)

- Pin `werift` 0.27.0 (MIT, checked on npm November 12, 2026) without `^`. Its dependencies include
  `mediabunny` (MPL-2.0), `multicast-dns`, and `buffer` (MIT). Configure the peer without a STUN
  server (the library default would use Google), IPv6, or TCP. Generate the offer after candidate
  gathering as in the WaCalls client (`client/src/lib/webrtc.ts:24-41`) and make `pcm` ordered as in
  `client/src/lib/call/audio-channel.ts:20`. No `node-datachannel` dependency is needed.
- **Continuous silence padding.** Review requested silence to avoid a call drop at 5 s with no
  media. The code review of the timeouts above ruled out that rationale. WaCalls requires full
  960-sample frames to encode (`audio.go:117-121`), so without more samples the end of one utterance
  would wait in its buffer until the next. Pad the final frame with silence and continue sending
  silence every 20 ms.
- **Wait for `connected` before sending audio.** Before the WhatsApp leg connects, WaCalls does not
  drain its buffer and retains only the last 240 ms (`audio.go:71-81, 112-115`). Hold the greeting
  in the local queue until `call-status` is `connected`.
- `clear` drains only the local queue. The channel treats all inbound data as PCM and has no control
  messages (`bridge.go:39-45`). Up to 60 ms already buffered in WaCalls remains audible with paced
  frame delivery.
- **Resolve the organization by session name.** The name is `deskvoice_<organization-id>`, created
  exclusively by the token-authenticated voice process. Read the connected number from the session's
  JID. Add no new `withSystem` file. `packages/core` only adds `whatsappCallsWanted` to decide
  whether to start the SSE listener.
- **Agent.** Add `whatsapp_call_sessions.agent_id` (migration `20261112T193412`) and select it in
  Settings under WhatsApp calling. This was absent in part 1. With no agent, return the
  `whatsapp_calls_no_agent` health warning.
- Move the concurrency check from `inbound.ts` to `inboundLimitReached`, reused in both inbound
  paths with the same transaction and lock.
- Compose sets the WaCalls limit `-max-calls-per-session=50`. Above it, WaCalls declines calls in
  WhatsApp (`internal/voip/call/client.go:100-102`), including unanswered ringing calls in the
  count. The default 8 would decline call nine even with a higher ARCANEX Voice cap.
- **Answer failure.** If WaCalls refuses SDP or answer, nothing was answered. Close the record as
  `failed`/`whatsapp_answer_failed`, notify the panel, and let the phone keep ringing. A mid-call
  WebRTC disconnection ends the conversation and hangs up in WaCalls, which would otherwise wait 30
  s for a new offer (`session.go:55-57, 296-305`).
- **Engine failure when transfer is unavailable.** The panel says the channel does not support
  transfer instead of suggesting a missing transfer number.
- **Part 3 work.** Reconcile via `call-list`, handle `reconnecting` (speech continues to be sent and
  WaCalls retains the last 240 ms), handle `@lid` and ninth-digit equivalents, and show channel in
  Calls.

**Verification.** Act as WaCalls in a WebRTC contract test (`pcm`, 16 kHz) and check resampling, 20
ms pacing with an injected clock, and `clear`. On a VPS with a real engine key, call from another
WhatsApp phone and hear the notice and greeting. Converse for more than 2 minutes (#38) and hang up
from both ends. Test an invalid key (caller hears beep and panel gets notice) and two calls with an
inbound limit of 1 (the second keeps ringing on the phone). A person records what they heard.

<a name="fatia-3-linha-do-tempo-custo-e-o-que-acontece-fora-da-conversa"></a>

### Part 3. Timeline, cost, and off-call behavior

Show WhatsApp channel in the list and timeline. Handle ninth-digit equivalents and `@lid` without a
number. Show the end reason in plain language. Reconcile via `call-list`, handle orphaned calls
after voice process restarts, and handle ringing without an agent answer.

**Verification.** Database tests cover admission (correct organization, limit, disabled agent, and
`@lid`) and reconciliation. Make a WhatsApp call with a low cost ceiling and observe the farewell
and cost. Restart the `voice` container during a call and check that its record ends with a reason.

<a name="fatia-4-a-ligação-de-saída-só-se-o-dono-decidir-que-entra"></a>

### Part 4. Outbound calls, conditional on owner approval

Use the outbound policy with the connected number as the line, and verify the destination before
dialing.

**Verification.** Run `outbound-requires-policy` and database tests for each refusal. On a VPS,
verify an outbound call with bidirectional audio (#59).

<a name="12-fora-desta-capacidade"></a>

## 12. Out of scope

Audio recording, video calls, group calls, keypad menus, multiple numbers per organization, and
features that enable mass dialing.
