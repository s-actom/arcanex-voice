<a name="a-tela-do-agente-em-abas-com-os-cartões-ouvido-cérebro-e-voz-e-um-painel-lateral-por-peça"></a>

# Agent settings tabs with Listening, Brain, and Voice cards and side panels

- **Status.** The design is approved and implementation is underway. The reviewer approved #593,
  merged to `main` at 684743d. On November 26, 2026 at 14:30, the owner chose option A on all four
  decisions (section 8). Start each part from `main` after the previous part merges (section 6).
  Part 1 adds tabs.
- **Data:** 2026-11-26
- **Request.** On November 26, during the roadmap session, the owner asked to organize the single
  agent settings page by function and to give transcription, reasoning, and voice separate cards.
  Each card opens its own settings panel.
- **Reviewed revision.** The files, lines, and names cited were checked against `origin/main` at
  `8b56c79` (#578, the pipeline changes through 5c), except those marked **new**.
- **Reference.** Screenshots of another product's assistant builder stayed on the test machine.
  Section 2 describes its layout in words. Borrow only that organization. Use our [panel design
  direction](../design/direcao-do-painel.md) for visual design, names, icons, and text.

<a name="0-duas-partes-dois-caminhos"></a>

## 0. Review scope and owner decisions

On November 26, the roadmap coordinator agreed to separate the existing settings work from product
choices for review.

- **Existing behavior and implementation details.** Review the inventory (section 1), tab behavior
  (4.2 to 4.4), the `AGENTS.md` rule for measured figures (5.2), the side panel and its
  accessibility (5.3), the read-only status of the R5 section 9.1 confirmation (5.3), implementation
  parts (6), and tests (6.2) with the reviewer.
- **Owner decisions.** Section 8 documents four choices in `GOVERNANCE.md` format with a
  recommendation and default for each. The roadmap coordinator sends them to the owner.
  - **D1.** Tab names and the placement of each field (section 4.1).
  - **D2.** Card content for direct engines and the pipeline (5.1 and 5.2).
  - **D3.** What leaves the current page: the Pipeline panel, Agent brains, the separate Tests page
    and link, and the `#pipeline` anchor.
  - **D4.** Whether the side panel saves independently (5.3).

Sections 4 and 5 mark the recommendations with their decision IDs. The project owner chose **A for all four**
on November 26, 2026 at 14:30 (section 8). Start implementation from `main` after this design merges
(section 6).

<a name="1-problema"></a>

## 1. Problem

The 629-line agent page (`apps/panel/src/app/(app)/agents/[id]/page.tsx`) stacks twelve panels in
one form with Save at the bottom. Changing the voice means passing identity, conversation, and
vocabulary. Changing what happens when calls drop means scrolling the whole page. Listening,
reasoning, and voice settings are spread across Voice (engine, voice, language, and listening
environment), Vocabulary, Pipeline, and Agent brains. Tests have a separate page linked at the top.

<a name="11-o-que-existe-na-tela-hoje-na-ordem-em-que-aparece"></a>

### 1.1 Existing page sections in order

| # | Section (dictionary label) | Fields and notices | Source |
|---|---|---|---|
| 0 | Header | Back link, agent name, read-only notice, and Agent tests link (saved agents only) | `page.tsx:260-271` |
| 1 | Identity (`t.identity`) | Name (required), role, and enabled switch | `page.tsx:274-287` |
| 2 | Conversation (`t.conversation`) | greeting and instructions | `page.tsx:289-298` |
| 3 | Names and terms (`t.vocabulary`) | One term per line, count, inline error, and focus on the error when saved | `page.tsx:300-313` |
| 4 | Voice (`t.voice`) | Engine (`EngineField`, direct engines and disabled Pipeline with a reason), voice (`VoiceField`, grouped by provider and engine, Listen, and the ElevenLabs line with the `#pipeline` anchor), language (required), listening environment on proven engines (warning and Reset to Normal), missing engine key warning, and simulated engine note | `page.tsx:315-376` |
| 5 | Pipeline (`t.pipeline`) | View and listen only, outside Save. Shows measured p50 latency with and without tools and a warning above target, unavailable transcription, section 9.1 notice, brain with `chat` and an accepted key, priced model, and ElevenLabs voices with Listen and a section 9.1 notice per voice | `pipeline-block.tsx` |
| 6 | This agent's brains (`t.brains`) | Which engine handles conversation (read-only), which organization default, engine, or brain and model analyzes the call (with search and notices), and the live analyst row | `brains.tsx` |
| 7 | Analyst (`t.analyst`) | Analyst selection, warning if the engine has no `guide`, and link | `page.tsx:395-417` |
| 8 | Tools (`t.tools`) | One checkbox per tool from `/tools` | `page.tsx:419-440` |
| 9 | Transfer (`t.transfer`) | number and return-to-agent option | `page.tsx:443-451` |
| 10 | Limits per call (`t.limits`) | Minutes (required), cost ceiling (required), and the caller inactivity prompt | `page.tsx:452-465` |
| 11 | Can hand the call off to (`t.handoff`) | Other agents and three rule lines | `page.tsx:468-494` |
| 12 | Follow-ups (`t.followUps`) | Follow-up task owner, dropped-call mode (including unavailable reasons and links), and WhatsApp message | `page.tsx:496-594` |
| — | Footer | Persistent Save and Delete with confirmation that names those losing the destination | `page.tsx:597-626` |

Agent tests live at `/agents/[id]/tests` (`tests/page.tsx`, 260 lines, part 7c).

<a name="12-o-que-a-pilha-do-pipeline-pôs-e-o-que-ela-não-pôs"></a>

### 1.2 What the pipeline work added

- It added a disabled Pipeline engine option with reason `no_live_transcriber`, a view-and-listen
  Pipeline panel, and p50 latency for whole turns by agent
  (`GET /api/v1/agents/[id]/pipeline-latency`, pipeline turns only).
- **Per-component cost** exists per call in call detail (`calls/[id]/piece-costs.tsx`,
  `costByPiece`) and in aggregated Costs. It is unavailable by agent. `pipeline_turn_latency`
  measures a complete turn, so per-component latency is unavailable.
- Saving pipeline settings stays outside the form until part 6. The engine is disabled until then.

<a name="13-o-que-a-tela-não-tem-e-que-as-abas-sugeridas-citam"></a>

### 1.3 Settings mentioned by the proposed tabs but unavailable on the page

- **Calls by agent.** `GET /api/v1/calls` only filters by status (`calls/route.ts:6`).
- **Fallback voice and transcription.** Neither exists.
- **Privacy, recording notice, and webhooks** are organization settings (`settings/privacy`,
  `settings/recording-notice-panel.tsx`, `settings/integrations`, and `webhooks.allowed`).
- **MCP.** Server settings (#563) and per-tool approval (#565) are in draft. It was unverified
  whether MCP tools appear in `/tools`.
- **Tabs and side panels in the kit.** `kit.tsx` includes neither. No panel screen uses
  `role="tablist"` or `role="dialog"`.

<a name="2-a-referência-descrita-em-palavras"></a>

## 2. Reference layout

- The main screen shows total cost per minute and latency in a summary strip, plus a color-coded bar
  per component. Three cards below show transcription, model, and voice. Each shows provider,
  latency, cost, a component-specific rating (error rate, intelligence, or naturalness), and a
  pencil icon. The system prompt follows.
- Clicking a card opens a panel against the right edge, with the original content visible to the
  left and the selected card marked. The voice panel has model, labeled voice, speed, background
  audio, pronunciation dictionary, and a collapsed advanced section.
- The reference also has tabs for filtered assistant calls, traffic splitting between versions,
  tools with structured extraction and conversation scores, simulations, and advanced settings for
  fallbacks, privacy, and webhooks.

Reuse a tab per function, three equal-weight component cards, and side-panel editing that keeps
users on the same page.

Omit the unmeasured reference metrics. They appear in that product before any call. ARCANEX Voice has no
corresponding data (section 5.2), and `AGENTS.md` requires measurements for reported figures.

<a name="3-as-regras-de-produto-conferidas-em-governancemd-de-originmain"></a>

## 3. Product rules (checked in `GOVERNANCE.md` on `origin/main`)

| Rule | Effect of this change |
|---|---|
| Core or optional | Core agent screen. Adds no provider or business-specific code. |
| Mass dialing | The Calls tab lists calls with no batch actions or dialing. |
| SSH requirement | Configure from the panel without SSH. |
| Paid feature or telemetry | None. |
| Effects on existing installations | Data, settings, and old page URLs remain usable (section 4.4). Fields move. Include an old-to-new mapping in the release fragment. D1 and D3 in section 8 specify where fields go and which panels are removed. |

<a name="4-as-abas"></a>

## 4. Tabs

<a name="41-a-proposta-escolha-d1"></a>

### 4.1 Proposed arrangement (D1)

This table records the D1 recommendation. Sections 4.2 to 4.4 apply regardless of the exact tab
list.

Use six tabs, each with a distinct purpose. The initial request suggested five. Separate After the
call from Tools, matching the existing After the call area (`settings/after-call`) and keeping Tools
focused on activity during the call.

| Tab | Function | Fields and actions (existing unless marked) |
|---|---|---|
| **Agent** | Identity and conversation | Identity (name, role, enabled state, **language**), engine row, **Listening, Brain, and Voice** cards in part 2, and Conversation (greeting and instructions) |
| **Calls** | Call history | Calls for this agent with the status filter from the general list and a link to each call. **New:** `agentId` filter on `GET /calls` (part 5). |
| **Tools** | Actions during the call | Tools, transfer (number and return behavior), handoff to another agent, and live analyst |
| **After the call** | Post-call actions | Call analysis selection (from Agent brains), follow-up task owner, dropped-call follow-up, and WhatsApp message |
| **Tests** | Verify before going live | Existing agent test screen (`tests/page.tsx`) as it is |
| **Advanced** | Limits and organization settings | Limits (minutes, cost ceiling, and the caller inactivity prompt). Add links to existing organization settings for privacy, recording notice, and webhooks. The links already appear in the menu. Add no fields. |

Put language in Identity because it affects listening, replies, and voice samples. A single
component panel would hide it from the other two.

A new agent at `/agents/new` shows Agent, Tools, After the call, and Advanced. Calls and Tests
require an ID and appear after saving, as the existing test link does.

**Agent tab in part 1, before the cards.** Use the existing panels in this order: Identity with
language moved from Voice, Conversation, Vocabulary, Voice (engine, voice and Listen, listening
environment, missing-key notice, and simulated engine note), Pipeline, and Agent brains. Language is
the only field to move between existing panels in this part.

Elements present outside the tab panels

- The header with Back, agent name, and `ReadOnlyNotice` sits above the tabs. If D3 replaces the
  separate test page, part 1 removes the Agent tests link from this header and puts tests in their
  own tab.
- The footer with persistent Save and Delete stays below the four form tabs. Keep the existing
  confirmation naming anyone who will lose a destination. Hide the whole footer in Calls and Tests
  (section 4.2). Keep the existing footer for a new agent.

<a name="42-a-mecânica-abas-dentro-da-página-sem-rota-nova"></a>

### 4.2 Tab behavior on the current page

- Agent, Tools, After the call, and Advanced share one `<form>` and Save action. Inactive tab panels
  stay mounted with `hidden`. Switching tabs preserves `Draft` and does not save. The `PATCH` body
  stays the same.
- Store the tab as `?aba=<id>` (`agente`, `ligacoes`, `ferramentas`, `depois`, `testes`, or
  `avancado`) using `router.replace`. People can copy the link, and Back still leaves the agent
  screen. Missing or unknown `aba` opens Agent, as existing `page.goto("/agents/<id>")` tests
  expect.
- Mount Calls and Tests on their first visit because no other tab needs their data.
- Show the footer Save on the four form tabs and use the test screen's own controls on Tests. Hide
  the footer in Calls and Tests. If the draft contains unsaved changes, show an unsaved-changes
  message and a button back to the tab with the change.
- **Required fields on inactive tabs.** The browser blocks submission and normally focuses an
  invalid field. A field in a `hidden` tab cannot receive focus, so nothing visible happens. Use
  `onInvalidCapture` on the `<form>` to find the field's `tabpanel`, activate it, focus the field,
  and call `reportValidity()`. This covers name and language (Agent), minutes and cost ceiling
  (Advanced), and the required analysis model (After the call). The existing vocabulary error focus
  in `page.tsx:212` first activates its tab. In part 2, it opens Listening first.

<a name="43-acessibilidade-das-abas"></a>

### 4.3 Tab accessibility

Follow the ARIA Authoring Practices pattern “Tabs with automatic activation.”

- Give `role="tablist"` an `aria-label` with the agent name. Use a `<button role="tab">` with
  `aria-selected` and `aria-controls` per tab, and `role="tabpanel"` with `aria-labelledby` and
  `tabIndex={0}` per panel.
- Only the active tab is in the Tab order (`tabIndex` 0, others -1). Left and Right Arrow switch
  tabs. Home and End go to the first and last tabs.
- Mark the active tab with an underline in the text color (`border-ink`), as for active call
  filters. Reserve copper for live status and primary actions. Keep the usual focus outline.
- On narrow screens, keep a single row that scrolls horizontally. Scroll the active tab into view.
- Tab changes are immediate and add no motion.

<a name="44-endereços-antigos"></a>

### 4.4 Existing URLs

- `/agents/[id]` opens the Agent tab.
- Redirect `/agents/[id]/tests` to `/agents/[id]?aba=testes` on the client with `router.replace` to
  preserve bookmarks.
- Keep the `#pipeline` anchor (the ElevenLabs row in `voice-field.tsx:572`) through part 1. In part
  3, replace that link with a button opening the Voice panel.

<a name="5-os-cartões-ouvido-cérebro-e-voz-aba-agente"></a>

## 5. Listening, Brain, and Voice cards (Agent tab)

<a name="51-a-forma-escolha-d2"></a>

### 5.1 Layout (D2)

Below Identity, keep the existing `EngineField`. Below it, show three equal-width cards in a row on
wide screens and a stack on mobile.

- **Listening.** Transcribes the caller's speech.
- **Brain.** Chooses the reply.
- **Voice.** Speaks the reply.

Use a full-card `<button type="button">` with `aria-haspopup="dialog"`. Use the title for the
accessible name and the summary for `aria-describedby`. Follow the kit's `Panel` style: `line`
border, `md` radius, no shadow, and `muted` border on hover, as with the current test link. Use
Phosphor `duotone` icons for ear, brain, and speaker where available. End the card with Configure.
Use a neutral unsaved indicator when the component has draft changes.

Keep the Conversation section (greeting and instructions) below the cards.

Keep the missing engine key notice and the simulated engine note on the engine row above the cards.
They apply to the whole engine. Keep the existing link for setting the key.

<a name="52-os-números-só-os-medidos"></a>

### 5.2 Display measured values only

The summary and cards show values recorded in the database. When data is missing, display “not
measured.” Avoid placeholder dashes, invented zeroes, or estimates calculated in the panel from
listed prices.

| Measure | Source | Display | Without data |
|---|---|---|---|
| Median response latency without tools | `GET /agents/[id]/pipeline-latency` (existing, 5c), whole-turn latency | Summary strip with turn and call counts as in the current panel. Warn above the target. | No measurement yet (copy from 5c). |
| Median response latency with tools | Same route | Secondary line in the summary | Hide as today. |
| Cost for this agent by component | **New** `GET /agents/[id]/costs?days=30`, using the same ledger data as call detail and Costs (`costByPiece`, `Amount` with `unmeasuredCount` and `estimatedCount`), filtered by agent | Component card with the last 30 days' total and call count | Show Not measured if no row exists for the component. Show Estimated when `Amount` already marks it. |
| Total cost for this agent | Same new route | Summary strip | Not measured |
| Latency per component | Unavailable. `pipeline_turn_latency` measures the whole turn. | Leave it off the card. | — |
| Component-specific ratings (transcription error, intelligence, naturalness) | Unavailable | Omit. | — |
| Cost per minute | Unavailable by agent. Computing it from durations requires a separate design. | Omit. See Out of scope. | — |

Direct engines (D2), including Gemini Live, OpenAI Realtime, and simulated, use one session for all
three roles. Keep all three cards because each has useful settings. Put vocabulary and environment
under Listening, voice and samples under Voice, and instructions under Brain.

- On Listening and Brain, explain that the named engine performs that role (for example, through
  Gemini Live). On Voice, show the selected voice name.
- **Cost stays with the direct engine.** The ledger has no component breakdown. Label each card
  Included in engine cost. Show the total for this agent in the summary, using the new route to sum
  the agent's engine rows.
- Show latency as Not measured in the summary because direct engines do not record
  `pipeline_turn_latency`.

**Pipeline** remains disabled until part 6. The cards show the selected components, but like the
current panel these selections are for viewing only until part 6. Use the new route for component
cost and show Not measured until a pipeline call is recorded.

<a name="53-o-painel-lateral"></a>

### 5.3 Side panel

Add **`SidePanel`** to `kit.tsx` (**new**), using a native `<dialog>` opened with `showModal()`.

- Anchor it to the right, with a maximum width of 28rem on wide screens and full width on mobile.
- Use a shadow and a backdrop with the **new** `--dv-scrim` token. Wire it in `globals.css` and
  check contrast in both themes.
- Slide in over 200 ms. With `prefers-reduced-motion`, open it immediately without motion.
- `showModal` makes the page behind the dialog inert. Tab focus stays inside the panel and screen
  readers skip the background.

**Acessibilidade:**

- Set `aria-labelledby` to the `h2` and `aria-describedby` to the component description.
- On open, focus the first field or the title with `tabIndex={-1}` if there is no field.
- Esc (the `cancel` event on `<dialog>`) and the Close button both close the panel. Focus returns to
  the card that opened it. The native `<dialog>` provides this behavior, which the test verifies.
- While its panel is open, the card has `aria-expanded="true"`.
- Render `<dialog>` inside `<fieldset disabled={!canConfigure}>` and the `<form>`. Its fields remain
  in the shared draft and form. Viewers see disabled fields, as today.

**Edit and save (D4).** Edit the same draft. Close keeps edits in that draft and marks the card as
unsaved. The existing footer Save persists all draft changes. Use `type="button"` for panel buttons
to avoid submitting the form.

Existing settings shown by each side panel

| Panel | Direct engine | Pipeline (view and listen only until part 6) |
|---|---|---|
| **Listening** | Listening environment with existing rules (proven engines only, warning, Back to Normal, and unsaved indication), and vocabulary with count, inline error, and correct error focus | Missing transcription on this server (`no_live_transcriber`) and the section 9.1 notice. Show Not confirmed until R12 adds transcription confirmation. Vocabulary and listening environment also appear here. |
| **Brain** | The existing explanation in `brains.tsx` that identifies the engine handling conversation, with a link to change it in the engine row | The existing `BrainPart` with a brain supporting `chat`, an accepted key, and a priced model. If none are available, link to Settings → Brains. |
| **Voice** | Engine voice and **Listen** with a sample in the agent's language. Reuse `VoiceField` and `Listen`, including `preload="none"` and errors announced with `role="alert"`. | ElevenLabs voices with the provider label and **Listen** from `previewUrl` through the existing `VoiceRows`. When no key is configured, link to Settings → Voice. Show the section 9.1 notice for voices processed off-server, with who confirmed and when. |

**Section 9.1 confirmation.** For a component with `processingLocation` different from
`this-server`, show who confirmed and when, or Not confirmed. Keep the existing confirmation path at
key save in Settings → Voice and link to it. When part 6 adds pipeline saving, a server 422 refusal
(`pipeline_piece_unconfirmed`, with the component in `detail`) also appears on the relevant panel,
in addition to the footer status. The panel only displays confirmation.

**Panels removed (D3).** Move the Pipeline block contents to the three panels and the latency strip
to the summary. Split Agent brains by moving conversation selection to Brain, call analysis to
After the call, and the live analyst row next to the analyst field in Tools.

<a name="6-as-fatias"></a>

## 6. Implementation parts

Keep each part to about 400 lines before tests and dictionaries. Per the November 26 roadmap rule,
branch from `main` only after the previous part merges. The line counts are design estimates.

| Order | Part | Scope | Lines (estimate) | Decision needed |
|---|---|---|---|---|
| 1 | **Tabs with existing content redistributed** | Add `Tabs` to the kit. In `page.tsx`, put the current panels in Agent, Tools, After the call, Tests, and Advanced per section 4.1 (before the cards and Calls). Move language to Identity. Implement `?aba=` and `onInvalidCapture`. Extract `tests/page.tsx` as a tab component and redirect the old route. Add three organization links in Advanced and an old-to-new field table in the fragment. Leave Vocabulary, Voice except language, Pipeline, and Agent brains intact under Agent. Keep the header and footer outside the panels (section 4.1). | ~350 | D1 and D3 (Tests as a tab) |
| 2 | **Cards and side panels for direct engines** | Add `SidePanel`, the `--dv-scrim` token, and the three cards. Move vocabulary and environment into Listening, and `VoiceField` into Voice. Show the engine information in Brain. Keep the missing-key warning and simulated engine note on the engine row (section 5.1). Split Agent brains, moving analysis to After the call and analyst to Tools. Cards have no cost numbers yet. The summary shows only existing latency. | ~400 | D2, D3, D4 |
| 3 | **Pipeline components on cards** | Move the Pipeline block to the three panels: transcription and the section 9.1 notice in Listening, brain and model in Brain, and ElevenLabs voices with Listen and the section 9.1 notice in Voice. Remove the Pipeline block and the `#pipeline` anchor. Replace the ElevenLabs line in Voice with a button opening its panel. Keep view and listen only. | ~250 | D3 |
| 4 | **Measured costs on cards and summary** | Add **`GET /agents/[id]/costs?days=30`** with total and component cost from the same ledger source as Costs, isolated by organization. Display the measured, unmeasured, and estimated results from section 5.2. | ~250 | D2 |
| 5 | **Calls tab** | Add organization-scoped `agentId` to `GET /calls` and validate it as a UUID. Reuse the Calls list as a component and include its status filter in the tab. | ~300 | D1 |

The project owner chose A on all four decisions in the right column on November 26, 2026 at 14:30 (section 8).
Once this design merges, start each part from `main` in table order, about 400 lines each, with no
stacked parts.

Part 1 stands on its own and the cards follow directly. Calls is last because it changes a route
used by another screen.

<a name="61-o-aceite-de-cada-fatia"></a>

### 6.1 Acceptance by part

- **1.** Open an agent and find each field in the tab listed in 4.1. Edit fields on three tabs, then
  save once and inspect the combined `PATCH`. Reload with `?aba=depois` and see After the call.
  Saving with an empty ceiling opens Advanced, focuses the field, and shows the browser's message.
  `/agents/<id>/tests` opens Tests. Use the keyboard to move across tabs. Missing fields, lost
  edits, and silent save failures fail acceptance.
- **2.** Click the Voice card or use Enter or Space. Focus moves to the voice field. Listen plays a
  sample. Escape closes the panel and returns focus to the card, which shows edits as unsaved.
  Footer Save stores the voice. Read-only viewers can open the panel but see disabled controls.
  Acceptance fails for unmeasured numbers, lost focus, or a Save button in the side panel.
- **3.** The Voice panel shows ElevenLabs voices, Listen, and section 9.1 confirmation with who and
  when. Saving still omits `pipeline` from the `PATCH`. Acceptance fails if the panel saves pipeline
  choices before part 6 or confirms section 9.1 outside Settings → Voice.
- **4.** For an agent with calls, each component cost equals the sum of those call details. An agent
  without calls shows Not measured. Zero for unmeasured cost or cost from another organization fails
  acceptance.
- **5.** Calls lists only this agent's calls and supports the status filter. An `agentId` from
  another organization yields an empty list. Acceptance fails if the general list changes behavior
  or includes another agent's calls.

<a name="62-os-testes-de-tela-e2e-appspanelteste2e-que-cada-fatia-atualiza"></a>

### 6.2 Browser tests affected by each part (`apps/panel/test/e2e`)

Eleven specs currently open `/agents/<id>` and expect all fields on one page.

| Spec | Field covered | Part that updates it |
|---|---|---|
| `forget-caller.spec.ts`, `caller-notes.spec.ts` | `remember_caller_note` tool checkbox | **1** (open Tools first) |
| `handoff-targets.spec.ts` | Handoff list | **1** (Tools) |
| `follow-up.spec.ts` | Follow-up task owner | **1** (After the call) |
| `drop-follow-up-whatsapp.spec.ts`, `drop-follow-up-call-back.spec.ts` | Dropped-call follow-up | **1** (After the call) |
| `vocabulary.spec.ts`, `listening-environment.spec.ts` | Vocabulary and listening environment | **2** (open the Listening panel). `listening-environment` also checks the Gemini voice in **2** (Voice panel). |
| `voice-sample.spec.ts` | Voice field and Listen | **2** (Voice panel) |
| `settings.spec.ts:505-517` | Missing engine key warning and link | No change. The notice stays on the Agent tab's engine row. |
| `pipeline-block.spec.ts` | `#pipeline`, ElevenLabs Listen, model, and save without `pipeline` | **3** (Voice and Brain panels) |
| **New** `agent-tabs.spec.ts` | Keyboard navigation for tabs, `?aba=`, invalid required fields in inactive tabs, and the redirect from `/tests` | **1** |
| **New** `agent-side-panel.spec.ts` | Open from keyboard, close with Esc, restore focus, show unsaved state, and save from the footer | **2** |
| **New** `agent-calls.spec.ts` | Simulate a call for this agent and verify it appears in the tab. | **5** |

The CI first-use checks (`simulated-call.spec.ts`, first useful action in Calls, and the simulated
pipeline in `apps/voice/src/simulated-call.db.test.ts:422`) never open the agent page. Keep them
unchanged. Part 5 changes the shared Calls list and requires these checks to keep passing as
written.

**Unit tests.** In part 1, cover arrow keys, Home and End, unknown `aba`, and the invalid field tab
selection. In part 2, cover opening, closing, and focus restoration. jsdom lacks `showModal`, so use
a small substitute and verify the actual dialog in browser tests. In part 4, test the pure rule that
absence of a ledger row means unmeasured and test the route with two organizations. In part 5, use a
database test for isolation of the agent filter.

<a name="7-o-que-fica-de-fora"></a>

## 7. Out of scope

Any of the following reference features requires a separate design.

- Agent versions and traffic splitting between versions.
- An assistant that creates an agent through conversation.
- Conversation scorecards and structured extraction in Tools.
- Model presets such as balanced or faster.
- Component ratings for transcription error, intelligence, or naturalness.
- Per-component latency, which requires measurements beyond the existing turn totals.
- Cost per minute.
- Fallback voice and transcription.
- Per-agent privacy and webhook settings. These apply to the organization, and Advanced links to the
  existing settings.
- Voice speed, background audio, and pronunciation dictionaries in the Voice panel. ARCANEX Voice does
  not currently have these capabilities.
- US healthcare compliance.
- An instructions editor with variables and formatting.
- Saving pipeline configuration from the panel, which belongs to R5 part 6 with its own measurement.

<a name="8-pedidos-de-decisão"></a>

## 8. Decision requests

Four reversible choices about the screen. They leave stored data, routes that people have
bookmarked, and existing settings in place. The former single request about field placement is now
D1.

The project owner chose A on all four on November 26, 2026 at 14:30 in the roadmap coordinator chat ("pode
seguir com sua recomendação nos docs que me esperam"). D3 = A goes together with D2 = A and D4 = A,
avoiding the incompatible combinations below.

**Incompatible combinations.** D3 = A removes Pipeline and Agent brains and moves their contents to
cards and side panels. It requires a D2 option with cards (not D) and a D4 option with panels (not
C). D3 = C with D2 = A would leave the three cards with nothing to open, because the fields stay in
their current sections. Resolve any incompatible choice before starting implementation.

---

Request owner: Architect.

<a name="decisão-d1-quais-abas-a-tela-do-agente-tem-e-em-qual-aba-fica-cada-campo"></a>

## Decision D1. Which tabs are available and where does each field go?

**Decider.** Project owner. **Waiting on this decision.** Parts 1 (tabs) and 5 (Calls).

<a name="opções"></a>

### Options
- **A.** Six tabs from 4.1: Agent, Calls, Tools, After the call, Tests, and Advanced. Separate After
  the call from Tools, move language to Identity, and move limits to Advanced. Existing users learn
  the new field locations once with an old-to-new map in the release fragment. Calls needs a new
  filter on the calls route.
- **B.** Five tabs, as originally suggested, with post-call settings inside Tools. This mixes
  in-call and post-call behavior and uses a different label from the organization settings area.
- **C.** Keep the single page. The November 26 request remains open, and the page continues to grow
  with each feature.

<a name="recomendação"></a>

### Recommendation
Recommend A. Operators find post-call settings under the label already used in Settings. Tools
remains focused on activities during a call.

<a name="decidido-pelo-proprietario-em-26112026-14h30-no-chat-do-maestro-pode-seguir-com-sua-recomendação-nos-docs-que-me-esperam"></a>

### Decision: The project owner chose A on November 26, 2026 at 14:30 in the coordinator chat ('pode seguir com sua recomendação nos docs que me esperam').

<a name="não-medido"></a>

### Unmeasured
Panel operators had not seen the tabs. Their usual number and order of field changes were unknown
and could affect what belongs on Agent.

---

Request owner: Architect.

<a name="decisão-d2-o-que-os-cartões-ouvido-cérebro-e-voz-mostram"></a>

## Decision D2. What should the Listening, Brain, and Voice cards show?

**Decider.** Project owner. **Waiting on this decision.** Parts 2 (direct-engine cards) and 4 (card
costs).

<a name="opções-1"></a>

### Options
- **A.** Three cards for every engine. Each shows the selection and this agent's measured cost for
  that component over the last 30 days, or Not measured. For direct engines, the three cards say
  costs are included in the engine total. Show total cost in the summary with the already available
  p50 latency (pipeline only). Every number needs a measurement. This requires a new per-agent cost
  route (part 4). Direct-engine cards share one session.
- **B.** Three cards only for Pipeline, and one Engine card for direct engines with voice, listening
  environment, and vocabulary. The layout changes with the engine, which makes comparison harder.
- **C.** Cards show only component selections. Keep costs in call detail and Costs. This removes
  part 4 and makes the cards less useful for comparing component cost.
- **D.** Keep fields directly on the Agent tab. The three-component layout that the November 26
  request called "perfeita" would be absent.

<a name="recomendação-1"></a>

### Recommendation
Recommend A. Show the same three roles for each engine and display figures drawn from real call
records.

<a name="decidido-pelo-proprietario-em-26112026-14h30-no-chat-do-maestro-pode-seguir-com-sua-recomendação-nos-docs-que-me-esperam-1"></a>

### Decision: The project owner chose A on November 26, 2026 at 14:30 in the coordinator chat ('pode seguir com sua recomendação nos docs que me esperam').

<a name="não-medido-1"></a>

### Unmeasured
The new cost query and its latency with many calls were unmeasured. It was unknown whether operators
would mistake Included in engine cost for free usage.

---

Request owner: Architect.

<a name="decisão-d3-o-que-sai-da-tela-do-agente-de-hoje"></a>

## Decision D3. What leaves the existing agent page?

**Decider.** Project owner. **Waiting on this decision.** Parts 1 (moving Tests to a tab), 2, and 3.

<a name="opções-2"></a>

### Options
- **A.** Move Pipeline into the three side panels. Split Agent brains into Brain for
  conversation, After the call for analysis, and Tools for the live analyst. Replace the separate
  test page with Tests and redirect the old route. Remove the Agent tests header link. Replace the
  `#pipeline` anchor with a button opening Voice. Existing fields remain available at new locations,
  though users will no longer find some panels by their old labels.
- **B.** Keep Pipeline and Agent brains below the cards in the Agent tab. Choices then appear in
  both places, and the page stays long.
- **C.** Only group existing panels into tabs and keep the separate test page. This leaves cards
  without content to open and does not deliver the requested side-panel behavior.

<a name="recomendação-2"></a>

### Recommendation
Recommend A. Each field has one location and existing page URLs still open.

<a name="decidido-pelo-proprietario-em-26112026-14h30-no-chat-do-maestro-pode-seguir-com-sua-recomendação-nos-docs-que-me-esperam-2"></a>

### Decision: The project owner chose A on November 26, 2026 at 14:30 in the coordinator chat ('pode seguir com sua recomendação nos docs que me esperam').

<a name="não-medido-2"></a>

### Unmeasured
Usage of the header test link and `#pipeline` anchor.

---

Request owner: Architect.

<a name="decisão-d4-o-painel-lateral-de-cada-peça-tem-um-botão-salvar-próprio"></a>

## Decision D4. Does each side panel have its own Save?

**Decider.** Project owner. **Waiting on this decision.** Part 2.

<a name="opções-3"></a>

### Options
- **A.** Edit the shared draft. Close preserves the draft and marks the card unsaved. The footer
  saves all edits. Leaving the page without saving still discards draft edits.
- **B.** Give the panel a Save that persists only its component. This creates a second way to save
  the agent, and footer Save might persist another tab's changes sooner than intended.
- **C.** Open fields inline below each card. This would leave the November 26 side-panel request
  unmet.

<a name="recomendação-3"></a>

### Recommendation
Recommend A. The agent still has one Save action, and the unsaved indicator tells the operator what
needs saving.

<a name="decidido-pelo-proprietario-em-26112026-14h30-no-chat-do-maestro-pode-seguir-com-sua-recomendação-nos-docs-que-me-esperam-3"></a>

### Decision: The project owner chose A on November 26, 2026 at 14:30 in the coordinator chat ('pode seguir com sua recomendação nos docs que me esperam').

<a name="não-medido-3"></a>

### Unmeasured
Whether operators notice the card's unsaved state and remember to save.

<a name="9-não-medido"></a>

## 9. Unmeasured at design time

- Line counts come from reading code without constructing a prototype.
- Whether MCP tools appear in `/tools` and how #563 and #565 affect Tools after merge.
- Performance of the per-agent cost route. Part 4 owns its query and index.
- Real screen reader behavior (NVDA and VoiceOver) with `<dialog>` and `showModal` inside a
  `<form>`. Section 5.3 follows the HTML specification and ARIA pattern. Part 2 verifies the browser
  flow in Chromium.
- The contrast of the proposed `--dv-scrim` token.
- `onInvalidCapture` outside Chromium, in Firefox and Safari.
- The reference was reviewed through screenshots without using the product.
