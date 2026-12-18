<a name="canal-de-reuniões-o-agente-entra-no-google-meet-no-teams-ou-no-zoom-r15"></a>

# Meetings channel for Google Meet, Microsoft Teams, and Zoom (R15)

- **Status.** The owner answered requests 1 and 2 in section 9 on November 24, 2026 at 09:21
  (DESA-62), selecting **1A and 2A**, Meet first with our own component and without a third-party
  service. The owner answered request 3 on November 26, 2026 at 14:30 (DESA-441), selecting **3A**,
  a one-time probe in our own meeting with the owner as host. Implementation parts, the
  one-meeting-per-organization limit, and the mandatory disclosure still require review.
- **Data:** 2026-11-23
- **Request.** On November 16, 2026 (DESA-62), the owner requested agents that can consult, support,
  or sell in a Meet, Teams, or Zoom meeting using the same engine as phone calls. Provide two join
  methods: scheduled through a connected account and manual through a link.
- **Reviewed revision.** Files and names were checked against `origin/main` at `12447e0`, except
  those marked **new**. Platform research dates to November 23, 2026. In section 2, **[L]** marks
  material read on the cited page, **[B]** marks search-result excerpts, and **[I]** marks the
  design team's inference.

<a name="1-problema"></a>

## 1. Problem

The agent supports four channels (`calls.channel`: `phone`, `web`, `whatsapp`, and `simulated`;
migration `20261114T014000_canal_da_chamada.sql`). All are one-to-one conversations started by an
inbound or outbound call.

A meeting differs in three ways.

1. **The agent is a guest in an external room.** The platform (Google, Microsoft, or Zoom) and the
   host control admission.
2. **Several participants may be present, some without choosing to speak with an AI.** The recording
   notice and disclosure must reach everyone, including late arrivals.
3. **A meeting requires selective replies.** In a call, the agent responds to the caller's speech.
   In meetings, people primarily speak to each other.

Reuse these components.

- The `CallTransport` contract (`apps/voice/src/transport.ts`). The session (`call-session.ts`)
  works with any transport that sends and receives PCM16 mono at 8 kHz in 20 ms frames. The browser
  (`web-transport.ts`) and WhatsApp (`whatsapp-transport.ts`) already use transports without
  transfers or DTMF. Meetings can do the same.
- The monthly spend cap (`spendCapReached` in `packages/core/src/limits.ts`), per-call agent cost
  ceiling (`cost_ceiling_cents`), and maximum duration (`max_call_seconds`).
- The disclosure (`DEFAULT_RECORDING_NOTICE`, `call-session.ts:242`), recording setting
  (`CALL_RECORDING_SETTING`), timeline (`recordEvent`), memory, and analysis.
- The pattern for optional components enabled from the panel: the installer agent
  (`install/agent.sh`) starts a Compose profile, as for WaCalls (`profiles: ["whatsapp-calls"]` in
  `deploy/docker-compose.yml`).
- Organization-scoped encryption (`encryptSecret` in `packages/core/src/secrets.ts`).

<a name="2-como-cada-plataforma-deixa-um-participante-automatizado-entrar-lido-em-23112026"></a>

## 2. How platforms admit automated participants (reviewed November 23, 2026)

<a name="21-o-caminho-oficial"></a>

### 2.1 Official integration paths

| | Zoom | Microsoft Teams | Google Meet |
|---|---|---|---|
| Bot that receives and sends audio | **Meeting SDK.** Its Linux and web pages say *"The Meeting SDK is designed for human use cases and does not support bots or AI notetakers"* and direct readers to RTMS [L]. The OBF token page says *"Bots and other non-human users can use the Meeting SDK to join meetings with an OBF token"* [L]. The two sources disagree. | **Application-hosted media bot (Graph Communications).** Requires C#/.NET. The documentation says *"C++ and Node.js APIs don't support access to real-time media"*. Production runs on *"Windows Server... in Azure"* in a VM with a public IP and at least 2 cores [L]. The bot can receive and send audio [L]. The platform is in *developer preview* [L]. | **No official audio-send path was listed.** The documented choices were a REST API to manage meeting spaces and conferences and an add-ons SDK for embedding an app in the interface [L]. |
| Receive-only audio | **RTMS.** It provides *"access to live audio, video, and transcript"* [L]. The page does not specify whether it can send audio [L]. A forum moderator wrote that this *"is not supported at the moment"* [B]. | The same bot can receive and send audio [L]. | **Meet Media API.** The October 28, 2026 release note says *"discontinued and will not proceed to General Availability"* and *"New signups are now closed"*. API endpoints turn off January 15, 2027 [L]. |
| Meetings in another account | Since March 2, 2026, joining another account's meeting requires an OBF, ZAK, or RTMS token, and *"All apps must go through app review"* [L]. The bot joins only after the person who authorized the app is in the meeting. It leaves when that person leaves [L]. | `Calls.JoinGroupCall.All` applies to *"meetings in your organization"* [L]. The page does not describe meetings in another tenant. The team inferred that an administrator in each tenant would need to consent [I]. | — |
| Recording notice | The page does not specify whether the host must enable local recording or raw data access [L]. | Before recording or storing media or derived data, the bot must call `updateRecordingStatus` and receive a successful result [L]. | — |

**Teams has an official alternative: an Azure Communication Services (ACS) participant that joins by
link** [L]
- It joins as an *"anonymous external user"* and is labeled external.
- The tenant must allow anonymous joining (the default) and someone from Teams must already be in
  the meeting. The participant then waits in the lobby for admission.
- It cannot start recording or transcription, and personal Teams meetings are unsupported.
- It costs **USD 0.004 per participant per minute** (about USD 0.24 per hour), including time in the
  lobby, billed to the operator's Azure account.
- The user must receive real-time notice while the meeting is being recorded.
- The page does not say whether the ACS Node SDK exposes raw audio.

<a name="22-o-navegador-automatizado"></a>

### 2.2 Browser automation

The third-party services use this underlying method. Headless Chromium joins as a guest through the
link and uses the page's WebRTC audio. For Meet, Attendee's README says it *"doesn't provide any
support at all, so you need to run a full instance of Google Meet in Chrome"* [L].

| Open project | License | Can it send audio? |
|---|---|---|
| Attendee (`attendee-labs/attendee`) | **Elastic License 2.0**, which is not OSI-approved and prohibits providing the software to third parties as a hosted service [L] | Yes. The roadmap marks WebSocket audio input and output as delivered. Supports Zoom (with OBF/ZAK), Meet, Teams, and Webex [L]. |
| Vexa | Apache-2.0 [L] | Not yet. In open v0.12, `POST /bots/{…}/speak` is documented to *"return 404 today"* [L]. |
| MeetingBot | LGPL-3.0 [L] | The README describes recording only [L]. |
| `Meeting-BaaS/speaking-meeting-bot` | MIT [L] | Yes, through MeetingBaaS's paid hosted API [L]. |

The team read Meet terms on November 24, 2026 (section 2.4). Microsoft and Zoom terms were outside
that review. The only official Zoom rule the team read about bots addressed the Meeting SDK and did
not cover the web client.

<a name="23-serviços-de-terceiros"></a>

### 2.3 Third-party services

| Service | Published price (November 23) | Bot can speak | Runs on the operator's VPS |
|---|---|---|---|
| Recall.ai | USD 0.50 per hour with 5 free hours. Outbound audio often needs a 4-core bot (USD 0.10 more per hour) [L]. | Yes [L] | The page does not say. |
| MeetingBaaS | From USD 0.35 per hour, with plans from USD 0 to USD 299 per month [L]. | Yes [L] | The page does not say. |
| Hosted Attendee | USD 0.50 per hour after 5 free hours, down to USD 0.35 per hour with volume [L]. | Yes [L] | Yes, using the project in section 2.2. Paid support is separate [L]. |
| Skribby | USD 0.35 per hour plus transcription [L]. | The page does not say. | The page does not say. |

<a name="24-os-termos-do-meet-sobre-bots-lidos-em-24112026"></a>

### 2.4 Meet terms affecting bots (reviewed November 24, 2026)

The owner requested this review before the probe (DESA-62, November 24). It took place in DESA-440.

1. **Google Terms of Service**, effective July 30, 2026 (https://policies.google.com/terms). The
   review cites *"using automated means to access content from any of our services in violation of
   the machine-readable instructions on our web pages (for example, robots.txt files that disallow
   crawling, training, or other activities)"* and *"bypassing our systems or protective measures"*
   [L].
2. **Meet `robots.txt`**, read November 24, 2026 (https://meet.google.com/robots.txt). It includes
   `User-agent: *` and `Disallow: /` with exceptions for `/`, `/about`, `/intl/*/about`, `/landing`,
   `/_meet`, `/_meet/`, and `/sitemap.xml`. A meeting path such as `/abc-defg-hij` is disallowed
   [L].
3. **Meet Acceptable Use Policy**, updated September 11, 2025
   (https://support.google.com/meet/answer/9847091). It does not discuss bots or recording. Its
   identity rule says *"Do not impersonate a person or organization or misrepresent yourself"* [L].
   The design addresses that rule with the mandatory disclosure in section 6. The spam policy refers
   to *"unwanted content that is created by an automated program"* [L]. The design team's
   interpretation [I] is that an agent speaking without being addressed could fall under this rule.
   That is the part 3 failure case. The part 1 reread cited this sentence on November 27, 2026, when
   the three texts matched the November 24 copies.
4. **Bots on Demand API** (https://developers.google.com/bots-on-demand). The documentation says
   *"Only allowlisted vendors may access the Bots on Demand API"*. It supports load tests and does
   not provide an integration path for the project [L].
5. **Reported behavior.** One report says Google automatically denies entry to *"automated bots"*
   and unverified users unless the host admits them (uctoday.com and
   docs.recall.ai/docs/google-meet-faq) [B].

**Design team's interpretation [I].** The reviewed text does not expressly prohibit an automated
participant that identifies as AI. Read together, rules 1 and 2 might let Google treat an automated
Chromium session at a meeting address as a terms violation under *"or other activities"*. The
operator's account or IP can be affected, and the paid services in section 2.3 face the same issue.
The probe therefore waited for request 3 in section 9, resolved as A on November 26, 2026. It is a
one-time test in our own meeting with the owner as host. If offered to operators, disclose this
issue in the panel before enabling the component.

<a name="25-o-que-exige-conta-aprovação-ou-pagamento"></a>

### 2.5 Account, approval, and payment requirements

| | Official path | Automated browser on the VPS |
|---|---|---|
| Zoom | Marketplace app, Zoom review for meetings in another account, and the operator present. RTMS uses paid credits. The credit price was outside the review [L]. | The project needs no account. A guest uses the web client if the host allows browser joining. The terms were unreviewed. |
| Teams | Azure account, bot registration, tenant administrator consent, and Windows on Azure. ACS bills by the minute [L]. | No account when the tenant allows anonymous guests (the default). Guests wait in the lobby. |
| Meet | None | A guest without an account asks to join and the host admits them [I, verify in part 1]. A Workspace organization can block external guests. |

<a name="3-o-caminho-escolhido"></a>

## 3. Selected approach

**Self-host the optional `meeting-bot` component** (new). Use headless Chromium and Playwright to
join by link as a guest. Operators enable it from the panel like WaCalls. One container serves all
three platforms, with one implementation file per platform.

Alternatives considered

- **Official paths.** Teams requires .NET and Windows on Azure. Meet offers no path to send audio.
  Zoom gives conflicting guidance on bots and requires app review. None fits a generic Linux VPS
  without operator accounts or approval.
- **Mandatory third-party services.** `GOVERNANCE.md` rules out paid capabilities that require a
  project license, key, or service, and also rules out telemetry. An external service using the
  operator's key is independent of the project, but still requires operators to pay by the hour for
  this channel. It may be offered later as an optional component, with the operator's key and
  disclosed cost (section 9, request 2).
- **Attendee.** It would be faster to adopt, but ELv2 is not an open-source license. License
  decisions belong to the owner (`GOVERNANCE.md`). It remains an option in request 2. No code was
  copied.

Limits of the selected approach

- **Platform pages can change.** Interface changes at Google, Microsoft, or Zoom can break joining
  until the component is updated. Add a probe in Settings that reports whether Meet joining
  currently works.
- **Platform terms can disallow it.** The team reviewed Meet terms (section 2.4) and found the
  meeting address disallowed in `robots.txt`. Teams and Zoom terms were unreviewed. Exclude a
  platform if its terms expressly forbid the approach.
- **The host controls admission.** Guests wait in the lobby. Admission of “Name (AI)” gives the host
  an opportunity to recognize who is joining and decline.
- **Closed organizations can block entry.** A Workspace organization or tenant that blocks external
  guests cannot use this channel. Show the platform's reason when available.

<a name="4-o-caminho-do-áudio"></a>

## 4. Audio path

```
Meeting (WebRTC)  ⇄  meeting-bot (Chromium + Playwright, optional container)
                         │  PCM16 mono 8 kHz, 20 ms frames, WebSocket over the internal network
                         ▼
apps/voice: meeting-transport.ts (new, implements CallTransport)
                         ▼
startCallSession (call-session.ts, same contract) → VoiceEngine, tools, memory, analysis
```

- In the web page, an injected script supplies a WebAudio track from the agent's speech as
  microphone input and mixes incoming participant tracks into one stream.
- In `meeting-bot`, resample from 48 kHz to 8 kHz and back. The voice process keeps its current
  format. If the part 1 measurement shows 8 kHz impairs recognition of multiple speakers, treat a
  higher sample rate as separate work.
- Model `meeting-transport.ts` on `web-transport.ts`. Set `canTransfer: false`, omit `sendDtmf` and
  `onDtmf`, and fire `onHangup` when the meeting ends, the agent is removed, or the agent is left
  alone.
- **Timeline.** Store the meeting in `calls` with `channel = 'meeting'` (a new migration extends the
  `check`), `direction = 'outbound'`, and null `to_e164`. Record
  `{ channel: "meeting", platform, joinedBy: "link" | "schedule", userId }` on `call_started`.
  Encrypt the meeting link because it grants room access.
- **Cost.** Meter the engine as for a phone call. Check `spendCapReached` before joining. Enforce
  the agent's `cost_ceiling_cents` and `max_call_seconds` during the meeting. An hour using a live
  voice engine costs the same as an hour-long call with that engine. Show the agent's ceiling before
  the join button is clicked.
- **Concurrency.** Limit the first release to one meeting per organization. Revisit the installation
  limit after measuring CPU and memory per Chromium instance (part 1).

<a name="41-a-conversa-em-grupo"></a>

### 4.1 Group conversation

The voice engine normally answers each caller turn. In a group, the agent speaks when addressed by
name or asked a direct question and otherwise stays quiet. Part 3 decides how to do that.

- Have the engine follow instructions to stay quiet. This is cheaper but cannot guarantee silence.
- Gate turns before the engine, permitting a turn only when the transcript includes the agent's
  name. This reliably gates those turns but adds latency.

Choose after measuring in a simulated room. Before part 3, part 2 supports only meetings with two
humans (the operator and customer), where call behavior is sufficient.

<a name="5-as-duas-formas-de-entrar"></a>

## 5. Joining meetings

1. **Join by link (part 2).** In Meetings, paste a link, select an agent, and select Join. Infer the
   platform from `meet.google.com`, `teams.microsoft.com`/`teams.live.com`, or `*.zoom.us`. Reject
   links to any other host before Chromium navigates.
2. **Schedule without a connected account first (part 6).** The operator provides the link and time.
   A routine in `apps/routines` starts the join at the scheduled time. No platform account is
   required.
3. **Schedule with a connected account (part 7).** Connect the calendar through Google Calendar,
   Microsoft Graph, or Zoom, and select each meeting individually.
   - Each installation registers its own OAuth app (rule 5). The panel guides registration and
     stores credentials with `encryptSecret`, scoped by organization. The project supplies no
     application or key.
   - The design assumes Google caps an unverified app at 100 test users and shows an unverified-app
     screen. This was unverified at design time (section 10).
   - An agent joins only meetings the operator expressly selects. Connecting a calendar does not
     enable automatic entry.

Rule 3 (mass dialing). Do not support link list import. Require one operator action per meeting,
either a join click or a selection. The agent joins only when invited and admitted.

<a name="6-o-aviso-a-quem-está-na-reunião"></a>

## 6. Participant disclosure

The owner identified one failure to prevent: the agent joins without identifying itself. The code
enforces the disclosure and does not offer a setting to disable it.

1. **Display-name suffix.** Always use "(IA)" in the original pt-BR example ("Lia (IA)"). The
   operator chooses the name, and the system adds the required AI marker.
2. **Spoken disclosure.** On entry, the agent says the notice before any other speech, even if
   nobody speaks to it. At the time, the notice applied only to inbound voice calls
   (`call-session.ts:1561`). The meetings channel always plays it.
3. **Chat disclosure.** On entry, post the same notice in meeting chat where supported. Late
   arrivals can read the message and see the name. Part 3 decides whether to repeat the notice when
   someone new arrives.
4. **Recording and transcription.** Follow the organization setting `CALL_RECORDING_SETTING`, off by
   default. When recording is enabled, state explicitly that the AI assistant is recording and
   transcribing the meeting. The operator writes the notice, but it must include this disclosure
   when recording.
5. **Any participant can request that the AI leave.** Always offer the new `leave_meeting` tool in
   this channel, and leave when asked. If the platform removes the agent, end its meeting with
   `removed_by_host`.

<a name="7-as-fatias"></a>

## 7. Implementation parts

Keep each part within one review. Order parts from the cheapest to verify to the most expensive.

| # | Scope | What the operator can verify | Conditions that fail acceptance |
|---|---|---|---|
| 1 | **Probe** in the new `scripts/sonda-reuniao/`, following `scripts/sonda-sip/`, with no product or panel changes. Playwright joins a Meet link as a guest, plays 10 s of recorded speech, records 30 s of incoming audio, and leaves. Measure admission, CPU, memory, and audio quality. Under decision 3A (November 26, 2026) run it once in our own meeting with the owner as host. The roadmap coordinator agrees on the date and time with the owner. Start part 2a after the owner has seen the result. | A maintainer can run the probe against a test meeting and verify the guest joins, transmits audio, and receives audio. | Passing the probe without a person listening to both directions. |
| 2a | Voice implementation: `channel = 'meeting'` migration, `meeting-transport.ts`, internal join-by-link API, mandatory notice (section 6), `leave_meeting`, and one meeting per organization. Add `meeting-bot` under the `meetings` profile, initially for Meet only. | Release with 2b (rule 4). | A meeting joins without checking `spendCapReached` first, or allows disabling the disclosure. |
| 2b | Panel: enable the component via the installer agent in Settings as with WaCalls. Add a Meetings page for pasting a link and joining, live state for waiting in the lobby, joined, and left with a reason, and the meeting timeline. | The operator pastes a Meet link. The agent requests admission, enters, identifies as AI, and converses with a person. | The agent keeps speaking alone in an empty room. End the meeting when the agent is alone. |
| 3 | Measure group conversation (4.1) in a simulated room and disclose to late arrivals. | In a meeting with three people, the agent speaks only when addressed. | The agent interrupts the conversation between participants. |
| 4 | Teams in the browser, with anonymous guest and lobby. | Repeat 2b with a Teams link. | — |
| 5 | Zoom web client, only if the reviewed terms allow it. | Repeat 2b with a Zoom link. | Joining despite an express platform prohibition. |
| 6 | Schedule without an account by saving a link and time. A routine triggers the join. | The operator schedules 15:00, and the agent joins at 15:00. | Late entry without notifying the operator. |
| 7 | Connected calendars, one provider per PR and Google first. Register an OAuth app for the installation and encrypt its secret. | The operator connects a calendar and selects the meetings the agent joins. | The agent joins a meeting the operator did not select. |

Decision 1 can change the order of platform parts 4 and 5. A third-party component under option B
for request 2 would be a separate part after part 3.

<a name="8-fora-deste-item"></a>

## 8. Out of scope

- Agent video (avatar or camera). The agent joins without a camera.
- Full-meeting transcription as a note-taking product. Transcripts support the conversation, as in
  phone calls.
- The official Teams bot (.NET/Azure), Zoom RTMS, and any Zoom Marketplace app published by the
  project.
- Webex and other platforms.
- Screen sharing.

<a name="9-pedidos-de-decisão-vão-à-pasta-do-proprietario"></a>

## 9. Decision requests for the project owner

<a name="pedido-1-decisão-qual-plataforma-entra-primeiro"></a>

### Request 1. Which platform comes first?

**Decider.** Project owner. **Waiting on this decision.** Parts 1 (the probe) and 2.

- **A. Google Meet.** A guest requests entry and waits for the host, making it the simplest join
  flow. The team inferred that it was most common among small Brazilian companies [I]. The trade-off
  is reliance on the web page because Meet has no official path for this.
- **B. Microsoft Teams.** Anonymous guest entry and the lobby are documented. Personal Teams is
  excluded, and the likely users are in more restricted organizations.
- **C. Zoom.** Some Zoom SDK documentation says bots are unsupported. The review did not cover the
  web client terms. The design considered it the most likely to be prohibited.

**Recommendation.** A. Small businesses are the likely operators, and it is the quickest path to
test without an account.

**Decision.** The project owner chose A on November 24, 2026 at 09:21 (DESA-62).

**Unmeasured at decision time.** Platform share among ARCANEX Voice operators, terms of service for all
three platforms, and whether a guest can join a meeting from a personal Meet account without a
Google account.

<a name="pedido-2-decisão-o-canal-usa-um-serviço-de-terceiros-ou-a-peça-própria"></a>

### Request 2. Use a third-party service or a self-hosted component?

**Decider.** Project owner, because the choice affects license and operator spending. **Waiting on
this decision.** Part 2a.

- **A. Self-host `meeting-bot` on the VPS without a third-party service.** Build and maintain the
  join flow for each platform. A platform page change may break it until repaired. The operator pays
  only for the voice engine and VPS CPU.
- **B. Use our component and later add an optional third-party adapter for Recall.ai or MeetingBaaS
  with the operator's own key.** Show the hourly price (USD 0.35 to 0.50 plus voice engine) before
  enabling. The project maintains another adapter, and the operator pays the provider and sends it
  meeting audio.
- **C. Use the Attendee (ELv2) container.** The license is not open source and prohibits offering it
  as a hosted service. Operating it on behalf of clients could be outside the license. The owner
  decides any license change.
- **D. Leave out the channel.** The November 16 request remains unfulfilled.

**Recommendation.** A now. Consider B if part 1 shows that our join path is impractical. A is the
only method that runs on the operator's VPS without a platform account, a meeting-service fee, or
sending meeting audio to a third-party integration service.

**Decision.** The project owner chose A on November 24, 2026 at 09:21 (DESA-62).

**Unmeasured.** How long each join path survives platform page changes, actual outbound audio
charges from third-party services (Recall's page describes a larger bot, but no invoice was read),
and whether the open Attendee version can send speech (only the roadmap was read).

<a name="pedido-3-decisão-a-sonda-do-meet-roda-mesmo-com-o-robotstxt-bloqueando-a-reunião"></a>

### Request 3. Run the Meet probe despite the meeting rule in `robots.txt`?

Opened November 24, 2026 in Paperclip (DESA-441). The coordinator sent it to the owner on November
26 under the original title "2026-11-26 — a sonda do Meet com o robots.txt bloqueando".
- **A (recommended).** Run the probe once in our own meeting with the owner as host. Proceed with 2a
  only after the owner sees the result. Disclose the issue in the component's settings.
- **B.** Pause R15 for legal review.
- **C.** Replace Meet with Microsoft Teams using paid ACS.
- **Decision.** The project owner chose A on November 26, 2026 at 14:30 in the roadmap coordinator chat ("pode
  seguir com sua recomendação nos docs que me esperam"). The decision covers one probe run. Send any
  operator-facing release back to the owner with the result.

<a name="10-não-medido"></a>

## 10. Unmeasured at design time

- **Terms for Teams and Zoom web automation.** The design review did not cover them. Read Teams
  terms before the part 4 PR and Zoom terms before starting part 5. The Meet terms review in section
  2.4 did not include legal review.
- **Implementation in section 4.** Part 1 has yet to verify guest entry, lobby behavior, microphone
  input, and track mixing.
- **Chromium CPU and memory per meeting.** The limit of one per organization is a design limit
  pending measurements.
- Whether 8 kHz is sufficient for recognition in a room with multiple speakers.
- Whether Meet admits guests without a Google account, and whether Workspace blocks them by default.
- The Google unverified-app screen and 100-test-user limit (part 7).
- The Meet Media API overview and Zoom OBF FAQ returned 404. The Zoom forum was visible only in
  search-result excerpts.
- **LGPD consent for recording someone who is not a customer of the operator.** The design requires
  spoken and written notice. Its legal sufficiency remains unverified, and the author did not reread
  `docs/guides/conformidade-brasil.md` for this design.
- The reviewed price page did not give a per-credit cost for Zoom RTMS.
