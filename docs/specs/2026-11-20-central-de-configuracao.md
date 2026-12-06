<a name="a-central-de-configuração-o-menu-em-grupos-e-configurações-em-cartões"></a>

# Settings hub and grouped sidebar navigation

- **Status:** Design. Parts 1 and 2 can start. Parts 7 and 8 require the owner decisions in section 6.
- **Date:** November 20, 2026
- **Request:** The original owner reported "está bem bagunçada, sem organização e sem hierarquia de informações. Reorganizar os menus laterais, a parte de configurações está muito sobrecarregada de abas e funções". They chose option C of the three proposals: "Pode seguir com c".
- **Baseline:** `origin/main` at `b46e626`. The author checked referenced files, lines, and names at that commit unless marked **new**.
- **Design:** Follow the [panel design](../design/direcao-do-painel.md). Use the existing colors, fonts, and tokens and the `Panel`, `Badge`, `Notice`, and `PageHeader` components in `ui/kit.tsx`.

<a name="1-problema"></a>

## 1. Problem

Settings grew without a clear hierarchy:

- `settings/layout.tsx:28-40` shows 11 tabs with equal weight. **Your account** can be off-screen on mobile.
- Provider credentials appear across settings screens including `settings/page.tsx`, `settings/brains`, `settings/voice/card.tsx`, and `settings/speech-filter`. `whatsapp` and `integrations` also collect tokens.
- The 471-line `settings/page.tsx` mixes first-use voice engine keys with optional, billable outcome classification, analysis, and transcription.
- WhatsApp appears in four places. Recording-related settings appear in three: notice under Calls, audio recording in Privacy, and transcription in AI.
- `privacy-panel.tsx` has 556 lines and eight panels.
- The sidebar at `ui/shell.tsx:33-43` has nine ungrouped items.
- Updates are in two places, selected by `installationExplicit` in `ui/me.tsx:25-28` and `settings/system/page.tsx`.

Operators cannot see where to start or what is already configured.

<a name="2-a-forma"></a>

## 2. Layout

Add group titles to the sidebar and keep current routes:

| Group | Items |
|---|---|
| Calls and requests | Calls, Approvals, Follow-ups |
| Set up | Agents, Phone line, Outbound calls |
| Monitor | Costs |
| Organization | Team, Settings |
| Account block at the bottom | My account, theme, language, and Administer the installation |

Use cards as the entry point at `/settings`. Each card opens an existing settings screen and
shows its status. Use this order:

1. **First steps.** Hide it when setup is complete.
2. **Artificial intelligence:** Voice engines, Brains, Voice, Speech filter.
3. **During and after the call:** Analysts, and Call outcome, analysis, and transcription.
4. **Channels:** WhatsApp, Webhooks.
5. **Call rules.**
6. **Privacy and data.**

Replace tabs within settings pages with **← Settings**. Keep rare and technical controls inside
a native `<details>` disclosure labelled **Advanced**, collapsed by default.

The original design recorded these defaults pending an owner response:

- Operators still see the setup and organization groups. They continue to have no Team item.
- The Voice section remains under **Advanced**, with its existing warning.
- WhatsApp calls stay where they are until part 7.

Use `/settings/ai` as the route, rather than the requested `/settings/ia`. The other ten route
names are English, such as `brains`, `speech-filter`, and `privacy`. The dictionary key is `ai`.

<a name="3-as-partes"></a>

## 3. Implementation parts

Each part can merge as its own reviewable PR. Every existing bookmark under `/settings/*` must
still reach a working page.

<a name="parte-1-títulos-de-grupo-no-menu-lateral-pequena"></a>

### Part 1: Group headings in the sidebar (small)

- **Contract.** Change `NAV` in `ui/shell.tsx` to groups, each with a key and items. Add
  `navGroups.attend`, `build`, `follow`, and `organization` to `i18n/*/common.ts` in all three
  locales. Follow the order in section 2. Keep the existing Team restriction for operators.
  Omit titles when a group has no visible items. On mobile, use a small `text-muted` heading or
  a `border-line` divider. Use existing tokens.
- **Acceptance.** The nine items appear in four groups in the documented order in every locale.
  Operators see Settings under Organization without Team. Existing `href` values and sidebar
  navigation e2e tests still work.
- **Failure conditions.** A group title becomes a link or focus target, or the mobile menu is
  taller than a 640 px screen.
- **Deferred.** Account block, part 4.

<a name="parte-2-o-conteúdo-de-settings-vai-para-settingsai-pequena"></a>

### Part 2: Move the previous `/settings` page to `/settings/ai` (small)

- **Contract.** Move `settings/page.tsx` to the new `settings/ai/page.tsx`, changing only imports.
  Replace `settings/page.tsx` with `redirect("/settings/ai")`. Point the first `SECTIONS` entry
  in `settings/layout.tsx` to `/settings/ai`. Change the links that send operators to key setup:
  - `calls/page.tsx:71`.
  - `calls/talk/page.tsx:127` and `:209`.
  - `agents/[id]/page.tsx:353`.

  Run `git grep '"/settings"'` in `apps/panel/src` before opening the PR. No key-setup link should remain.
- **Acceptance.** `/settings` opens the same AI settings with its tab selected, the four key
  links point to `/settings/ai`, `settings.spec.ts` passes, and `config-de-seguranca.test.ts`
  still finds `/settings`.
- **Failure conditions.** A visible intermediate screen or loss of the incoming query or fragment.
- **Deferred.** Cards, part 3.

<a name="parte-3-a-central-em-settings-média"></a>

### Part 3: Cards at `/settings` (medium)

- **Contract.** Replace the redirect in `settings/page.tsx` with the cards in section 2. Give
  each card a title, one sentence about its purpose, and, where inexpensive to obtain, a state
  `Badge` based on a `GET` request the destination already uses. Valid statuses are ready,
  incomplete, and disabled. A card without an inexpensive status read has no badge. Add no API
  route.

  Move first steps from `calls/page.tsx:68-72` into a shared module, for example the new
  `ui/first-steps.ts`, used by both pages. Hide the card when all three steps are complete.
  Add copy to `i18n/*/settings.ts`. Keep tabs in the subpages for this part. The hub itself
  has no selected tab.
- **Acceptance.** A new organization sees all three pending steps. With an agent, line, and
  key, the card disappears. Each card opens the existing screen. Operators see the hub read-only.
  Add a `settings.spec.ts` e2e test for the disappearing card.
- **Failure conditions.** A badge says ready when a service is unavailable, such as disconnected
  WhatsApp, or the hub makes more than one status request per area. Omit a badge if its state is
  untrustworthy.
- **Deferred.** Removing tabs and separating paid options, parts 4 and 5.

<a name="parte-4--configurações-no-lugar-da-barra-de-11-abas-média"></a>

### Part 4: Replace the 11 tabs with a back link (medium)

- **Contract.** Stop rendering `SECTIONS` in `settings/layout.tsx`. On `/settings/*` pages,
  render **← Settings** above the `PageHeader`. Keep `ReadOnlyNotice` and `LimitsNotice`.
  Move **My account** into the account block in `ui/shell.tsx`. Keep `/settings/account` and
  leave `installation/nav.tsx` intact.
- **Acceptance.** Settings subpages have no tab bar and all have a back link. Other routes
  have no such link. My account appears in the account block in all three languages and on
  mobile. Existing affected e2e tests pass.
- **Failure condition.** A settings screen has no route from the hub. Check the original 11
  `SECTIONS` entries against the part 3 cards.
- **Deferred.** Sharing navigation between settings and installation. The settings tabs are
  removed in this part.

<a name="parte-5-separar-o-primeiro-dia-do-opcional-na-tela-de-ia-média"></a>

### Part 5: Separate first-use AI settings from optional work (medium)

- **Contract.** Keep engine keys (`EngineKey`) at `/settings/ai`. Move outcome, analysis, and
  transcription to the new `/settings/after-call`, linked from **During and after the call**
  beside Analysts. Move components without changing behavior, API routes, or keys.
- **Acceptance.** An operator finds the same stored optional values through the new card.
  `/settings/ai` has no paid optional switches. Existing component tests verify the same behavior.
- **Failure condition.** A previously enabled feature appears disabled because the new screen
  reads a different key.
- **Deferred.** Combining provider keys for brains, voices, and filters. Keep the five key
  screens and change only how operators reach them.

<a name="parte-6-avançado-fechado-por-padrão-pequena"></a>

### Part 6: Collapse Advanced controls by default (small)

- **Contract.** In `i18n/*/settings.ts`, add the Advanced label for a native `<details>` around:
  - Classification endpoint, `ClassifyTarget` at `settings/page.tsx:47` in the baseline.
  - External WhatsApp connector in `whatsapp-panel.tsx`.
  - Trust displayed caller number in `settings/whatsapp/page.tsx:119-123`.
  - Export, forget, and erasure in `privacy-panel.tsx`.

  Open the disclosure when the URL has its `#avancado` anchor. The agent's
  `dropFollowUpNotTrusted` warning and `drop_follow_up_caller_id_not_trusted` error direct the
  operator to the trust setting. Update that link to include the anchor.
- **Acceptance.** Controls are initially collapsed. Following the warning link opens Advanced.
  `forget-caller.spec.ts` and `drop-follow-up-whatsapp.spec.ts` pass after opening the
  disclosure when needed.
- **Failure condition.** An operator following the trust-number warning cannot find the toggle.
- **Deferred.** Changing the behavior of any control.

<a name="parte-7-a-ligação-pelo-whatsapp-e-o-aviso-de-gravação-média-espera-decisão"></a>

### Part 7: Move WhatsApp calling and the recording notice (medium, owner decision)

Move `whatsapp-calls-panel.tsx` from `settings/whatsapp/page.tsx:18` to the Phone line screen
at `/line`. Move the recording notice at `settings/calls/page.tsx:134` alongside audio recording
in `privacy-panel.tsx`. Both changes affect established operator workflows, so wait for the
owner decision in section 6.

**Removal of transition notices.** After #520 merged at `c9398a3`, the November 23 update recorded
that `movedWhatsAppCalls` in `settings/whatsapp/page.tsx` and `movedRecordingNotice` in
`settings/calls/page.tsx` ship only in 0.46.0 (`b41c3eb`, November 23). Remove them before the next
release, whether 0.46.1 or 0.47.0. Identify the version from the changelog fragment titled "A ligação pelo WhatsApp passa para a tela…".
PR #520's body said the next release after 0.42.0, but 0.42.1 through 0.45.0 shipped without the change.

`moved-notice-leaves-after-one-version` fails if the historical `CHANGELOG.md` lists a release
newer than 0.46.0 while the old keys remain. The next release PR will fail unless the removal
lands first. The check cannot catch a manually edited changelog title or a notice reintroduced
under a different key. DESA-394 removed the notices from both screens, the three keys in all
languages (`movedWhatsAppCalls`, `movedRecordingNotice`, and `movedLink`), and the interface tests
before 0.47.0. Keep the `MOVED_NOTICES` entry to prevent those keys returning.

<a name="parte-8-a-atualização-só-na-área-da-instalação-pequena-espera-decisão"></a>

### Part 8: Keep updates in the installation area (small, owner decision)

Make `settings/system/page.tsx` always redirect. Installation administrators go to
`/installation/update`. Everyone else goes to `/settings`. Base `updatePath` in `ui/me.tsx`
only on `installationAdmin`.

`isInstallationAdmin` in `packages/core/src/accounts.ts:253` includes founding organization
owners and administrators before the explicit list exists. They already have update access.
This path requires the decision in section 6 and waits for #496, which changes `ui/types.ts`.

<a name="4-distribuição"></a>

## 4. Work split

| Track | Order | Files |
|---|---|---|
| A (developer) | Part 1, then part 4 | `ui/shell.tsx`, `i18n/*/common.ts`, then `settings/layout.tsx` |
| B (second developer) | Parts 2, 3, 5, then 6 | `settings/page.tsx`, `settings/ai/`, `calls/`, `agents/[id]/page.tsx:353`, `i18n/*/settings.ts` |

Start part 4 after parts 1 and 3 merge. Assign parts 7 and 8 after the decisions.

**Overlap with R8.** #495 and #496 modify `installation/*`, `ui/types.ts`, and lines 18, 115,
and 137 of `agents/[id]/page.tsx`. #487 modifies line 360 of that agent page. Part 2 touches
only line 353 there and has no other overlap. Part 8 is the sole dependency on R8 and waits for #496.

<a name="5-o-que-fica-de-fora"></a>

## 5. Outside scope

- New API routes or changes to settings behavior.
- Combining the five credential screens.
- Installation-area changes beyond part 8.
- New colors, fonts, or tokens.

<a name="6-pedidos-de-decisão-partes-7-e-8"></a>

## 6. Decisions requested for parts 7 and 8

Send the two requests for approval before implementation:

- **Part 7, recommend A.** Move the settings and retain a one-line transition notice in each
  former location for one release. Keep them where they are if no one replies.
- **Part 8, recommend A.** Redirect permanently because eligible operators reach the same
  update screen. Leave the existing behavior if no one replies.

<a name="não-medido"></a>

## Unverified items

- The author did not open the original design artifact on claude.ai. This design comes from
  the task summary checked against the code.
- The cost and availability of status `GET` requests for part 3 were unmeasured. Use no badge
  when the existing status read is expensive or absent.
- The four referenced e2e tests were not opened to see which assertions each part changes.
- The mobile sidebar had not been tested on a physical device.
