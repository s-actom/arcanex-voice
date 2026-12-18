<a name="várias-organizações-e-a-administração-da-instalação"></a>

# Multiple organizations and installation administration

- **Status as of November 17.** Parts 1 (#384), 2 (#387), 3 (#402), and 4a (#408) are on `main`.
  Part 4b is next. The owner answered the section 7 requests. Decision
  [`0021`](../decisions/0021-varias-organizacoes-na-tela.md) takes precedence over this design.
- Dated November 17, 2026. Revised the same day after the #373 review.
- **Request.** On November 13, 2026 (roadmap R8), the owner requested administration for
  installations managing multiple client organizations. Original wording: "um sistema multi-tenant
  com um painel de admin para a pessoa poder coordenar [...] o nosso público-alvo usa muito essa
  questão do multi-tenant para gerenciar vários clientes, fazer as configurações gerais de
  organizações, criar os tenants de organização, entre outras configurações que fazem sentido para o
  ARCANEX Voice."
- The ARCANEX Voice architect in Paperclip wrote this design from `main` at `1b6a6c5`.
- Schedule after R9 in track B. Avoid overlapping parts with other work on the same session, login,
  voice process, and queue files.

<a name="0-em-uma-página"></a>

## 0. Overview

The foundation added `organization_id` to tables and scoped access through `withOrg`
([`0006`](../decisions/0006-organizacao-desde-o-primeiro-dia.md)). Data is already isolated. The
remaining work is to administer the full installation and let a person join multiple organizations.

Design summary

1. **Separate accounts from memberships.** `accounts` holds email, password, and installation role
   without an organization. Existing `users` records become account memberships with their own
   organization role. Existing foreign keys referencing `users` stay in place.
2. **Installation administrators are marked on the account.** Before the second organization, the
   owner and administrators who currently can update also administer the installation. Creating the
   second organization sets a permanent marker that the list is explicit. The panel identifies who
   remains on it.
3. **Only organization listing crosses organizations in one query.** Overview, limits, and support
   access go through `withOrg` for one organization at a time. Put the cross-organization SQL in a
   single tested `packages/core` module.
4. **Suspension keeps the line registered.** Play a recorded unavailable message for inbound callers
   without using the voice engine. Agents stop answering, queues stop running ordinary work, and
   outbound calling is refused.
5. **Support access is temporary organization membership.** Store it with an expiry in the
   organization's own table. The organization sees it through its normal `withOrg` access.
6. Keep the main navigation familiar for single-organization installations. Show the organization
   switcher for accounts in multiple organizations and put installation administration in the
   account menu.

<a name="1-o-que-existe-hoje-lido-em-1b6a6c5"></a>

## 1. Existing behavior (reviewed at `1b6a6c5`)

| Component | Source | Relevant behavior |
|---|---|---|
| `organizations` | `db/migrations/20261110T230000_foundation.sql` | `id`, `name`, and `created_at`, without a state field |
| `users` | Same migration, plus `20261111T150700_team_invites.sql` | `organization_id`, installation-wide unique `email`, `password_hash`, `role` (`owner`, `admin`, or `operator`), and `disabled_at`. `sessions`, `invites`, `organization_events`, approvals, and other tables use `(organization_id, id)`. |
| `sessions` | Same migration | `organization_id`, `user_id`, and `token_hash`. Look up sessions through `withSystem` in `apps/panel/src/server/context.ts`. |
| Login | `apps/panel/src/app/api/v1/auth/login/route.ts` | Look up the user by email using `withSystem`. |
| Invitation | `packages/core/src/invites.ts` | Accepting an invite with an existing email returns `email_taken`. |
| Role | `requireRole` in `context.ts` | One place defines role permissions. |
| Organization audit | `organization_events` (`20261112T161000`) | Append-only with `actor_user_id`. Event vocabulary is `ORG_EVENT_KINDS`. |
| Call routing | `resolveInboundRoute` in `packages/core/src/routing.ts` | The trunk determines the organization. Look up the destination number within it. |
| Inbound refusal | `apps/voice/src/inbound.ts` | `no_agent`, `agent_disabled`, and `inbound_limit_reached`. Outside voicemail, refusal hangs up without speaking. |
| Recorded speech without a voice engine | `apps/voice/src/voicemail.ts`, `scripts/aviso-da-caixa-postal/gerar.sh` | A localized WAV notice played by the transport. Use this pattern for the unavailable notice. |
| Queue | `claimTask` in `packages/core/src/queue.ts` | Claim by `withSystem` without checking the organization. |
| Cost | `usage_ledger` | Cost per call and organization. The agent has a per-call `cost_ceiling_cents`. No monthly cap by organization at this point. |
| Outbound calling | Per-organization `outbound_policy`, disabled by default | All origination paths run `checkOutboundAllowed`. |
| Updates | `system/update`, `apps/panel/src/server/update.ts` | An organization owner or administrator requests an update that applies to the whole installation. |
| IP-authenticated trunks | decision [`0007`](../decisions/0007-endereco-de-operadora-compartilhado.md), `apps/voice/src/trunks.ts` | A shared IP across organizations disables the conflicting trunks in both organizations. |
| `withSystem` entry points | `fences/system-access-allowlist.ts` | Eleven files, each with a reason. |
| Organization table check | `fences/every-table-has-organization-id.test.ts` | Exempts `organizations` and `schema_migrations` only. |

Two installation-wide settings currently live under the requesting organization.

- An update applies to all organizations but records the requester in
  `update_requests.organization_id`.
- The server has one public IP, but `trunks.ts` reads `network.public_ip` per organization.

Section 3.11 addresses updates. Public IP behavior is outside this change.

<a name="2-o-que-aprendemos-do-deskcommcrm"></a>

## 2. Lessons from ARCANEX CRM

Reviewed `app/api/v1/admin/` on `origin/main` at `f22d2022f` (November 16, 2026). Reuse product
rules. ARCANEX CRM enforces them through `security definer` functions and service privileges, while
ARCANEX Voice uses `withOrg`.

| ARCANEX CRM behavior | Rules we reuse | Out of scope |
|---|---|---|
| `tenants/[id]/delete` deletes an already suspended organization after confirmation by name and a reason. A tombstone lets interrupted cleanup resume. | Require all three conditions and a tombstone (part 9). | ARCANEX Voice has no second factor ([`0009`](../decisions/0009-autenticacao.md)). |
| `tenants/[id]/suspend` changes the state, fails waiting tasks, and records the event in one transaction. | Use one transaction, cancel tasks with a reason (part 4). | Billing-based suspension is outside scope (request 1). |
| `tenants/[id]/impersonate` provides time-limited access in `full` or `support_readonly` and records opening and closing. | Expiry, reason, and audit entries on both sides (part 5). | A read-only mode can follow on request. It would add another role surface to verify. |
| `platform-admins`, `audit`, `usage`, `dashboard/kpis`, `tenants/[id]/health` | Administrator list, installation audit, and cost and health overview | `incidents`, `lgpd/requests`, and `inbox`. ARCANEX Voice already implements per-organization data subject rights ([`0014`](../decisions/0014-direitos-de-quem-ligou-pela-tela.md)). |
| `cobranca/*` (plans, billing rules, and checkout) | None | Outside this roadmap (request 1). |

Credit the reused rule in `CREDITS.md` in the same part.

<a name="3-o-contrato"></a>

## 3. Contract

<a name="31-conta-vínculo-e-papel-da-instalação"></a>

### 3.1 Account, membership, and installation role

```sql
create table accounts (
  id uuid primary key default gen_random_uuid(),
  email citext not null unique,
  password_hash text not null,
  -- Null means no explicit installation admin role. See section 3.2.
  installation_admin_at timestamptz,
  -- Last selected organization, the initial destination on sign-in.
  last_organization_id uuid references organizations (id) on delete set null,
  created_at timestamptz not null default now()
);
alter table users add column account_id uuid references accounts (id);   -- Make not null after backfilling.
alter table users add column kind text not null default 'member' check (kind in ('member', 'support'));
create unique index users_one_membership_idx on users (organization_id, account_id);
```

- The migration creates one account per user. Existing emails are unique installation-wide, so each
  user maps to one distinct account.
- Remove `password_hash` from `users` in the same migration. The panel, voice process, and routines
  upgrade together, leaving no window for old code to read the column. This was unverified, and part
  1 tests upgrade against a populated database.
- Change `users.email` from installation-wide to per-organization uniqueness. Keep it as a copy for
  the Team screen. One function in `packages/core` writes it with `accounts.email`.
- `accounts` has no `organization_id`. Give `deskvoice_app` no access. Only the system role reads
  the table through `packages/core/src/accounts.ts` functions. Organization routes never receive the
  credential store.
- `users.kind = 'support'` represents support access (3.6). Omit this membership from Team, owner
  counts, login, assignments, and notifications. Set `disabled_at` whenever it has no active access
  (3.6).

Add `account_id` to the session. `organization_id` and `user_id` identify its currently selected
organization and membership. Use `switchOrganization` in `packages/core` to verify an active
`member` at the destination and update both fields on the same `sessions` row. Keep the cookie.

<a name="32-quem-administra-a-instalação"></a>

### 3.2 Installation administrators

`isInstallationAdmin(db, accountId)` is the single authority. It uses persisted state because an
organization count can rise or fall after deletion, suspension, or a tombstone. A lower count never
restores implicit administration.

Store the state in `installation_settings` (3.5), added in part 1.

| Key | Value | Writer |
|---|---|---|
| `installation.founding_organization_id` | Organization used to install the system | The part 1 migration chooses the lowest `created_at` and never changes it later. |
| `installation.admins_explicit_at` | When the list became explicit | The transaction creating the second organization (rule 3), or the migration below. Never clear this marker. |

Authorization rules

1. An account with `installation_admin_at` administers the installation.
2. Until `installation.admins_explicit_at` exists, an account with an active `member` membership as
   `owner` or `admin` in `installation.founding_organization_id` also administers it. These are the
   current update roles (`CONFIG_ROLES`), so owners and administrators with one organization retain
   the Update button.
3. In the transaction creating the second organization, mark any active founding organization owners
   who do not already have the flag and set `installation.admins_explicit_at`. Afterward only rule 1
   applies. Before confirmation, name the owners who gain the mark and the founding organization's
   administrators who lose installation authority. The requester can add those administrators
   explicitly on the same screen.

An organization inserted outside `packages/core` (through SQL on the VPS) does not change
installation state. Rule 2 still points at the founding organization, and the new owner does not
gain installation rights.

**Part 1 migration.** Set `founding_organization_id`. If an installation already has multiple
organizations (previously possible only by VPS access), set `admins_explicit_at`, mark active
founding organization owners, and mention it in the release fragment. On a single organization, rule
2 applies without any new marks.

Test that when one of two organizations is founding and later suspended or deleted, the remaining
owner still lacks installation authority. The one organization's administrator can update, and
direct insertion of a new organization grants nobody rights.

After the list becomes explicit, keep at least one installation administrator. An administrator can
add or remove other accounts, but cannot remove the last administrator. There is no higher role.

**Recovery.** Run `bash install/grant-installation-admin.sh <e-mail>` from the VPS to mark an
account. Like `install/reset-password.sh`, this relies on the server operator's existing authority
over the installation.

<a name="33-organização"></a>

### 3.3 Organization lifecycle

```sql
alter table organizations add column suspended_at timestamptz;
alter table organizations add column suspended_reason text;
alter table organizations add column deleting_at timestamptz;   -- Deletion tombstone (part 9)
```

| Action | Authorized role | Rule |
|---|---|---|
| Create | Installation administrators | Require a name. Start with outbound calling disabled and copy installation defaults (3.5). Offer to invite the first owner at creation. |
| Rename | Installation administrators and that organization's owner | Same behavior as the existing owner screen. |
| Suspend | Installation administrators | Require a reason between 10 and 500 characters. Do not suspend the current organization or leave the installation with no active organization. |
| Reactivate | Installation administrators | Reactivating does not restore work cancelled on suspension. |
| Delete | Installation administrators | Delete only a suspended organization, never the last one. Require a typed name and reason under [`destrutivo-pede-confirmacao.md`](../doctrine/destrutivo-pede-confirmacao.md). |

Apply suspension in one transaction under `withOrg` for the suspended organization.

- Marca `suspended_at` e o motivo.
- Cancel every `queued` task for the organization with `organization_suspended`, except the four
  below. This includes `follow_up`, `deliver_notification`, `deliver_webhook`, `transcribe_call`,
  `summarize_call`, `review_call`, and `classify_call_outcome`. New task `kind` values are
  cancellable by default. This prevents a stale scheduled reminder from sending after reactivation.
- Keep retention, erasure, and expiry work running: `purge_transcripts`, `purge_caller_notes`,
  `erase_recordings`, and `expire_approval`. They do not spend money or contact outside parties.
  Suspension does not cancel retention deadlines or callers' erasure requests. The retention
  routines reschedule themselves. Cancelling one would break its schedule until someone saved
  retention settings or added a note (November 17 revision at the start of part 4b).
- Record `organization_suspended` in both `organization_events` and `installation_events`.

While suspended, apply these rules.

| Entry point | Behavior | Enforcement |
|---|---|---|
| Inbound carrier call | Answer, play a recorded unavailable message in the destination agent's language or the default, then hang up. Record a `refused` call with `end_reason = organization_suspended`, `call_refused`, and localized timeline copy. | `apps/voice/src/inbound.ts`, before looking up the agent |
| WhatsApp call | Play the same message through that transport. | `apps/voice/src/whatsapp-calls.ts` |
| Browser or simulated call | Refuse with the suspended-organization message. | `calls/web` and `calls/simulate` routes |
| Outbound call | `checkOutboundAllowed` refuses with `organization_suspended`. | The shared outbound entry point |
| Queue | `claimTask` skips suspended organizations except for retention, erasure, and approval expiry. Tasks queued after suspension stay queued and are cancelled with the same reason on reactivation. Use the same filter to compute when the runner wakes next, avoiding a loop on an unclaimable task. | `packages/core/src/queue.ts`, `apps/routines/src/runner.ts` |
| Trunks | Keep trunks registered so callers hear the unavailable message instead of a carrier error. | `trunks.ts` stays as it is. |
| WhatsApp message | Do not respond and record an event. | Keep automatic messaging off to avoid mass sending. |
| Panel | A person with only that membership sees the suspended organization notice and its reason. People with other memberships can switch. | `requireSession` |

Use the voicemail notice pattern for the recorded message: one WAV per language from a versioned
script. The message says that the number is temporarily unavailable and asks the caller to try
later. Keep the suspension reason between the agency and its client.

<a name="34-limites-por-organização"></a>

### 3.4 Per-organization limits

```sql
create table organization_limits (
  organization_id uuid primary key references organizations (id),
  monthly_spend_cap_cents integer check (monthly_spend_cap_cents >= 0),
  max_trunks integer check (max_trunks >= 0),
  max_agents integer check (max_agents >= 0),
  outbound_allowed boolean not null default true,
  updated_at timestamptz not null default now()
);
-- RLS as on other organization tables. Organizations can read only their own rows.
grant select on organization_limits to deskvoice_app;
grant select, insert, update, delete on organization_limits to deskvoice_system;
```

- Add a generated-test category for organization reads and system-only writes.
  `packages/core/test/isolation.db.test.ts` (the "grants change and delete on every table..." check)
  currently requires `select` and `insert` for `deskvoice_app` on all tables with `organization_id`,
  and the fixture inserts using `withOrg`. In part 7 add `SYSTEM_WRITTEN_TABLES` alongside
  `APPEND_ONLY_TABLES`, with a reason per table. For these tables, test `deskvoice_app` with
  read-only `select` access and full rights for
  `deskvoice_system`. Insert test fixtures through the system role and expect an organization write
  to fail with a permission error. Keep existing checks for the other categories.

- Null columns mean unlimited. An organization without a row has no installation limits, as on
  existing installations.
- **Limits can only tighten policy.** Installation limits cannot relax organization or product
  rules. `outbound_allowed = true` lets the organization decide whether to enable outbound. `false`
  disables outbound and locks that setting. Do not add a per-line daily cap, calling window, or
  do-not-call override here (antipattern 16).
- **Staff transfers remain available.** Transferring to the agent's configured `transfer_to_e164` or
  the IVR's person option continues an existing call. It calls a configured staff destination while
  the caller waits, without a list or unrelated recipients. As before, this does not go through
  `checkOutboundAllowed`. The part 7b limit does not disable it. An operator can remove the
  destination from the agent or disable that IVR option.
- **Monthly spend cap.** At the start of inbound, outbound, browser, and WhatsApp calls, sum
  `usage_ledger.cost_microcents` for the current month in the organization's time zone. At the cap,
  refuse with the same unavailable message and `end_reason = spend_cap_reached`. Notify the panel
  once per window, as for the concurrency limit. The agent's per-call ceiling still applies during
  the call. Share the same `packages/core` `cost_microcents` calculation as Costs (`system/costs`)
  and overview (3.7). Summing `cost_cents` produces a different total because it is rounded per row.
  Convert the stored ceiling in cents to microcents for comparison.
- **Trunk and agent counts.** The create route refuses at the limit and includes the count. Setting
  a limit below the current count prevents new entries without deleting existing ones.
- Show the organization's limits read-only in Settings and identify them as set by the installation
  administrators.

**Approximate measurement.** The total includes estimated usage and excludes usage that could not be
measured (R4). Say the cap is approximate next to the field.

<a name="35-configurações-gerais"></a>

### 3.5 Installation defaults

```sql
create table installation_settings (
  key text primary key,
  value jsonb not null,
  secret boolean not null default false,
  updated_at timestamptz not null default now()
);
-- No organization_id. Only the system role can read and write.
```

Keep global defaults limited and document when organizations can override them.

| Key | Meaning | Organization override? | Application |
|---|---|---|---|
| `installation.founding_organization_id` and `installation.admins_explicit_at` | Administrator state (3.2) | No | Written in part 1 and on creating the second organization |
| `defaults.language` | Default language for the agent and panel in a new organization | Always | Copied on creation. Later default changes leave existing organizations as they are. |
| `defaults.timezone` | Time zone for a new organization (outbound policy and reports) | Always | Copied on creation |
| `defaults.limits` | Defaults for a new organization's limits, including `outbound_allowed` (default `false`) | Installation administrators set limits. | Copied on creation |
| `engine.<id>.api_key` | Installation AI provider key, encrypted with `encryptSecret` | Prefer a key configured by the organization. | Read the current value only for organizations where administrators enable Use installation key. Request 2 was resolved as A on November 17. Offer this only when the part 8 PR reviews the provider's terms with a source and date. Exclude providers that forbid sharing. |

Settings that remain organization-scoped

- Recording notice, voicemail, retention, and memory are choices between the client organization and
  its callers.
- Public IP already works per organization.

Installation key behavior (request 2A), for providers with reviewed terms

- In the voice process, look for the organization's key first. If absent and
  `organization_limits.uses_installation_engine_key = true` (a column added with this feature), use
  `installationEngineKey` in `packages/core`.
- Charge the call's organization in `usage_ledger` and apply its ceiling.
- Keep the shared key and its test result out of organization routes and screens. Show Using the
  installation key on the engine screen.
- Keep the public health aggregation as in 0006. Count organizations using the installation key as
  having a key.

<a name="36-entrar-como"></a>

### 3.6 Temporary support access

```sql
create table support_accesses (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations (id),
  -- The support membership (users.kind = 'support') created for this access.
  user_id uuid not null,
  reason text not null check (char_length(reason) between 10 and 500),
  started_at timestamptz not null,
  expires_at timestamptz not null,
  ended_at timestamptz,
  unique (organization_id, id),
  foreign key (organization_id, user_id) references users (organization_id, id)
);
-- Standard RLS. Each organization can read support access granted to it.
```

- Only installation administrators can enter support mode. Require a reason and a fixed duration of
  15, 30, or 60 minutes. Do not renew access. Request new access with a new reason after expiry.
- Create or reactivate the account's `support` membership in the organization with `admin`. Never
  grant `owner`. Support cannot modify owners, delete anything the organization's rules reserve to
  owners, or edit the support list.
- Switch using `switchOrganization` with `support_access_id`. In `findSession`, reject support
  access after `expires_at` or `ended_at`. Restore the account's normal login destination:
  `last_organization_id` if it has an active `member` there; otherwise the oldest active `member`.
  With none, delete the session.
- End access when the account loses installation administrator status or its last active team
  membership.
- Show a persistent banner that names the organization, support expiry time, and reason.
  Include an End support button.
- Record actions under the support member's `user_id`. Display the account name with the
  Installation support suffix.
- Record `support_access_started` and `support_access_ended` in both the organization's
  `organization_events` and `installation_events`.
- In Team, show Support access to all roles allowed to see Team. Include who, when, expiry, and
  reason. Read `support_accesses` through `withOrg`.
- **Keep support permissions temporary.** Return `support_session_forbidden` for team mutations
  during support: create, renew, or cancel invitations, change roles, and disable or remove members
  (currently `team/invites`, `team/invites/[id]`, and `team/users/[id]`). Enforce the refusal in
  `requireRole` with `support: false` on Team routes. Apply the same restriction to new Team routes.
  Part 5 reviews all other `admin` routes for credential creation and access that could outlive
  support. On reads, expose channel status without pairing material or secrets. Return `null` for QR
  codes from `whatsapp` and `whatsapp-calls`. Attribute confirmations made during support, such as a
  live analyst provider receipt, to the support membership.
- **Exclude support users from staff selection and delivery.** Give the support membership no phone
  or WhatsApp information, set `disabled_at` on expiry or manual end, and require `kind = 'member'`
  in every staff selection. This includes WhatsApp summaries
  (`apps/routines/src/routines/summarize_call.ts`), notifications (`packages/tools/src/notify.ts`
  and `packages/tools/src/tools/send_whatsapp.ts`), follow-up owner selection (`follow-ups/owners`,
  `apps/panel/src/server/shapes.ts`, and `packages/core/src/follow-ups.ts`), and owner counts
  (`apps/panel/src/server/team.ts`). A database-backed check finds `users` reads outside
  `packages/core/src/accounts.ts` and requires a `kind` filter or a short allowlist entry with a
  reason.

<a name="37-visão-geral"></a>

### 3.7 Installation overview

Show one row per organization in an installation-admin-only screen.

| Field | Source |
|---|---|
| Name and state (active or suspended) | `organizations` |
| Calls in the last 30 days | `calls` through `withOrg` |
| Monthly cost with R4 estimated and unmeasured indicators | Same calculation as Costs (`system/costs`), through `withOrg` |
| Trunks connected and down | Same computation as Health, through `withOrg` |
| Engine key status: organization key, installation key, missing key, or failed key | `settings` through `withOrg` |
| Queue: overdue tasks and failures in the last 24 hours | `tasks` through `withOrg` |
| Monthly cap and spend to date | `organization_limits` and cost shown above |

`listOrganizations` in `packages/core` returns `id`, `name`, and state. It is the only
multi-organization product-data read in this overview. Calculate each count under `withOrg(id)` with
the same functions used inside that organization. The design anticipates dozens of short
transactions on a VPS. Timing for one hundred organizations was unmeasured.

CSV export is out of scope.

Use the shared `cost_microcents` total from section 3.4 for monthly spend and cap.

<a name="38-auditoria-da-instalação"></a>

### 3.8 Installation audit

```sql
create table installation_events (
  id bigint generated always as identity primary key,
  at timestamptz not null,
  kind text not null,                -- Fixed event vocabulary: INSTALLATION_EVENT_KINDS
  actor_account_id uuid references accounts (id) on delete set null,
  organization_id uuid references organizations (id) on delete set null,
  payload jsonb not null default '{}'
);
-- Append-only, like organization_events. System role only.
```

Event kinds: `installation_admin_granted`, `installation_admin_revoked`, `organization_created`,
`organization_renamed`, `organization_suspended`, `organization_reactivated`,
`organization_deleted`, `organization_limits_changed`, `installation_setting_changed`,
`support_access_started`, `support_access_ended`, and `update_requested`.

Installation admin actions that affect an organization also go to its `organization_events` so
clients can see them. Installation-wide changes such as adding administrators or updating defaults
go only to this audit. On deletion, record the name, reason, and number of deleted rows per table,
since the organization will no longer exist.

<a name="39-onde-mora-o-código-que-atravessa-organizações"></a>

### 3.9 Location of cross-organization code

| File | Responsibility | Reason for system scope |
|---|---|---|
| `packages/core/src/accounts.ts` | Sign in, change password, accept invitations for an existing account, `switchOrganization`, and `isInstallationAdmin` | Accounts have no organization scope. |
| `packages/core/src/installation.ts` | `listOrganizations`, creation, suspension, reactivation, deletion tombstone, `installation_events`, `installation_settings`, and `latestUpdateRequest` (3.11) | These operate across the installation. |
| `packages/core/src/queue.ts` | `claimTask` skips suspended organizations. | Existing system-scoped operation. |
| `packages/core/src/routing.ts` | `resolveInboundRoute` also returns suspension state. | Existing system-scoped operation. |

Add one panel file to `fences/system-access-allowlist.ts`: `apps/panel/src/server/installation.ts`
with `handleInstallation`. Its reason is that it validates the installation role before any query.
Administration routes call those helpers or use `withOrg` for a selected organization. They do not
call `withSystem` directly. Login and `context.ts` retain their existing allowlist entries and
reasons.

Exempt `accounts`, `installation_settings`, and `installation_events` in
`every-table-has-organization-id.test.ts`, with an owner, reason, and review date for each
(antipattern 11). All three enable RLS without a policy or permission for `deskvoice_app`. If a
later mistaken `grant` occurs, the role still sees no rows.

<a name="310-telefonia-por-organização"></a>

### 3.10 Telephony per organization

| Component | Existing isolation | Change |
|---|---|---|
| Registration trunk (username and password) | By account, within the trunk's organization. | None |
| IP-authenticated trunk | Under decision 0007, overlapping ranges from different organizations disable both trunks. | Request 3 |
| Inbound phone number | `phone_numbers` is scoped to the organization selected by the trunk. | None |
| WhatsApp (WAHA session) | One session per organization in `whatsapp_sessions` | Delete disconnects the session (part 9). |
| WhatsApp calling | `whatsapp_call_sessions` per organization | Covered by suspension (3.3). |
| Outbound policy | Per-organization `outbound_policy` | Apply `outbound_allowed` (3.4) and block calls while suspended. |

Decision 0007 assumed only the server operator could create a second organization and cause a
cross-organization trunk conflict. With organization owners configuring client trunks, overlapping
addresses or ranges can disable another organization's IP trunk. In `trunks.ts`, `readInbound` and
`overlap` compare ranges from `host` and `match_extra` for IP trunks, with blocks up to /16.
Registration-trunk extras are excluded because they only authorize inbound calls. Decision request 3
covers this.

**R14 dependency.** SIP filtering design #320 and part 2 PR #343 generate each trunk's inbound
filter from `computeAllowed`. A conflicting trunk omitted from configuration also has no filter.
Part 10 requires #343 because it defines a trunk's address set.

<a name="311-o-pedido-de-atualização"></a>

### 3.11 Update requests

`update_requests` stays scoped by `organization_id` to the requesting organization. `requested_by`
points to the requester's membership, and the isolation test still covers the table.

- Only installation administrators may request and view updates (3.2). When the administrator list
  becomes explicit, move the screen from organization Settings to installation administration.
  Before that, keep its current location.
- Update state applies to the installation. Move the latest-request lookup, currently scoped by
  `withOrg` to the active organization, to `latestUpdateRequest` in
  `packages/core/src/installation.ts`. After a switch, the requester can still see update progress.
- Record `update_requested` in `installation_events` with the requesting organization and account.
- Part 9 refuses to delete an organization with an update request in `requested` or `running`.
  Completed requests are deleted with the organization, while their history remains in
  `installation_events`.

<a name="4-critério-de-aceite-o-r8-inteiro"></a>

## 4. R8 acceptance criteria

User-observable checks

1. An installation administrator creates two organizations and invites the same person to both. The
   person accepts the second invite with their existing password, switches without signing out, and
   sees only each active organization's data. Verify in the browser.
2. Suspended organizations stop answering through their agents. Inbound callers hear the unavailable
   message, and the timeline shows the refusal with its explanation. Verify with a real database and
   a simulated transport.
3. Support access appears in the installation audit and the organization's Team screen with reason
   and expiry. It ends on time. Test all support routes for isolation from the original and any
   third organization.
4. Existing installations upgrade without manual steps. CI migrates a populated database from the
   previous release, then signs in with existing owner and administrator accounts and verifies the
   same organization, role, and Update button.
5. Pass `pnpm verify`, `pnpm test:db`, and browser tests. The generated isolation test covers every
   new table with `organization_id`.

Conditions that fail acceptance

- A cross-organization read outside the functions in section 3.9.
- Support access missing an audit entry on either side or continuing after expiry.
- Single-organization users get an agency interface in their main navigation, an organization
  switcher, or an extra sign-in step.
- `deskvoice_app` can access any account password hash.
- An installation limit relaxes outbound policy, line limits, or do-not-call.
- A suspended organization leaves its caller in silence or takes down another organization's trunk.

<a name="5-fatias"></a>

## 5. Implementation parts

Keep each part within one review and leave `main` usable after each. Parts 1 and 2 alter login and
sessions and precede the rest.

<a name="fatia-1-contas-e-o-papel-da-instalação-sem-nada-visível"></a>

### Part 1. Accounts and installation role (no new panel)

- Migration: `accounts`, backfilled `users.account_id` then `not null`, `users.kind`,
  `sessions.account_id`, removal of `password_hash` from `users`, `installation_events`,
  `installation_settings` with section 3.2 state, and `organizations.suspended_at` and reason
  columns initially unused.
- Add account handling in `packages/core/src/accounts.ts` for sign-in, password change, and
  `isInstallationAdmin`. Use the account in sign-in, password change, `create-owner`, and
  `reset-password`.
- Require `isInstallationAdmin` for `system/update`. Under section 3.2 rule 2, the same owner and
  administrators keep that ability in current single-organization installations. Read update
  requests via `latestUpdateRequest` (3.11).
- Add `install/grant-installation-admin.sh` and the CLI file in `apps/routines/src/cli/`, listed in
  `system-access-allowlist.ts`.
- Add fence exceptions for `accounts`, `installation_settings`, and `installation_events` with an
  owner, reason, and date.
- **Acceptance.** Upgrade a populated database. The same account signs in to the same organization
  with its existing role, and both owner and administrator retain update access. Verify that reading
  `accounts` as `deskvoice_app` returns a permission error. Run the persisted-state tests from 3.2.
- Authentication change. Requires owner review.

<a name="fatia-2-a-área-da-instalação-e-a-lista-de-organizações"></a>

### Part 2. Installation administration and organization list

- Add Manage installation to the account menu for installation administrators. Include
  Organizations, Administration, and Audit.
- Create and rename organizations. Offer to invite the first owner using the existing invitation
  path under `withOrg` for the newly created organization.
- Allow adding and removing installation administrators. On creation of the second organization,
  apply section 3.2 rule 3: mark founding owners and set `installation.admins_explicit_at` in the
  same transaction. Before saving, name who gains and who loses installation access.
- Audit lists `installation_events`.
- **Acceptance.** A browser test compares main navigation before and after with one organization.
  Creating the second records `organization_created`, marks founding owners, and persists the
  explicit state. Later suspension or deletion never restores implicit access.

<a name="fatia-3-pessoas-em-várias-organizações-e-a-troca"></a>

### Part 3. Membership in multiple organizations and switching

- Inviting an existing account accepts its current password without creating a new one. The invite
  page remains the same before submission.
- November 18 decision: do not vary the invitation page by email before password submission.
- Give the same password refusal for every email while an invite is unaccepted.
- Show a top-level switcher only for multiple active memberships and use `switchOrganization`.
- Login opens `last_organization_id` or the oldest active membership.
- Disabling a single membership leaves the others active. Changing the password ends the account's
  sessions in all organizations.
- **Acceptance.** Section 4, item 1.
- Authentication change. Requires owner review.

<a name="fatia-4-suspender-e-reativar"></a>

### Part 4. Suspend and reactivate

- Add actions and reasons in installation administration, using the transaction from section 3.3.
- Generate one unavailable WAV per language from a checked-in script and play it on carrier and
  WhatsApp calls. Add `organization_suspended` to call end reasons and the timeline dictionary.
- `claimTask` skips suspended organizations. `checkOutboundAllowed` and the browser and simulated
  call routes refuse. Show the suspended organization screen.
- **Acceptance.** Section 4, item 2, with carrier and WhatsApp refusal and a scheduled task that
  does not run.
- Telephony and queue change. Requires owner review.
- Split on November 17 to fit review. Add the button only after every path respects suspension.
  - **4a (#408, on `main`).** All paths respect `suspended_at` before exposing UI.
  - **4b.** Add suspend and reactivate actions in installation administration, the transaction from
    section 3.3 (including task cancellations and retention jobs that continue), confirmation naming
    the organization, and the suspended screen.

<a name="fatia-5-entrar-como-e-o-rastro"></a>

### Part 5. Support access and audit

- Add `support_accesses`, the `support` membership, persistent banner, close action and expiry
  enforcement in `findSession`, both audit records, and Support access in Team.
- Apply support restrictions for team and credential operations, leave its phone empty and disable
  the membership outside its term, and require `kind = 'member'` in every staff selection (3.6).
- **Acceptance.** Section 4, item 3. Test every `GET` panel route in a support session with data in
  three organizations, and verify responses contain no `id` from another organization. Another test
  checks that Team routes refuse support mutations and that summaries, notices, and task assignment
  cannot reach the support membership after expiry.
- Authentication and isolation change. Requires owner review.

<a name="fatia-6-visão-geral"></a>

### Part 6. Overview

- Build the section 3.7 table with the same cost, health, and queue functions as organization
  screens. If one is still defined in a route, move it to `packages/core` in a separate commit
  first.
- **Acceptance.** Make two organizations and compare each row to that organization's screen totals
  in a test.

<a name="fatia-7-limites-por-organização"></a>

### Part 7. Organization limits

- Add `organization_limits`, settings to edit limits in installation administration and read them in
  organization Settings, the monthly check at call start, counts for trunks and agents, and the
  outbound policy lock.
- Copy `defaults.limits` from `installation_settings` (added in part 1) on creation.
- Add `organization_limits` and its reason to `SYSTEM_WRITTEN_TABLES` in the generated isolation
  test (3.4).
- Compare the cap against the `cost_microcents` sum from Costs.
- **Acceptance.** Test each limit. The generated test proves `deskvoice_app` cannot write
  `organization_limits`. Verify that `outbound_allowed = true` does not enable outbound by itself.

<a name="fatia-8-configurações-gerais"></a>

### Part 8. Installation defaults

- Copy `defaults.language` and `defaults.timezone` on creation.
- **Installation AI key** (request 2A, November 17). Add `uses_installation_engine_key`, the voice
  process lookup, and engine-screen copy. Before implementing the key, the PR must include dated
  sources for provider terms on using one key for third-party clients. Exclude providers that forbid
  sharing. The guide says the operator still needs to check their own agreement.
- **Acceptance.** A new organization receives default language and time zone. Adjusting defaults
  keeps existing settings. If an organization without its own key uses the installation key on a
  call, write cost to its `usage_ledger` and enforce its ceiling. Prefer an organization key. The PR
  contains dated provider term checks, and excluded providers never receive the installation key.
  The guide names the operator's contract responsibility. The engine screen distinguishes key
  sources.

<a name="fatia-9-excluir-organização"></a>

### Part 9. Delete an organization

- Require suspension, typing the organization name, and a reason. Add a `deleting_at` tombstone and
  a routine to resume interrupted cleanup.
- Generate a migration from the database catalog changing every foreign key to `organizations (id)`
  to `on delete cascade`. Add a real database check from the same catalog that catches new
  noncascading keys. Future organization tables then follow deletion. Keep and document the
  `on delete set null` exceptions `installation_events.organization_id`, which retains the deletion
  record, and `accounts.last_organization_id`, which lets login select another membership.
- Refuse deletion while that organization's update request is still open (3.11).
- After database cleanup, remove the organization's recordings, WAHA session, and Asterisk trunk
  file. Remove accounts only if they have no memberships and no installation admin mark.
- Record name, reason, and row counts in `installation_events`.
- **Acceptance.** Generate one row per table from the catalog for a test organization. Delete it and
  verify an unrelated organization's counts stay the same.
- Data deletion. Requires owner review.

<a name="fatia-10-o-aviso-de-faixa-sobreposta-pedido-3-respondido-a"></a>

### Part 10. Overlapping IP range warning (decision 3A)

The owner chose 3A on November 17. Keep decision 0007 and leave address ownership outside
installation administration. Decision 0021 updated who can trigger the trade-off from 0007. Show a
warning and ask for confirmation before saving an IP trunk whose `host` or `match_extra` overlaps
another organization's range. #343 is already on `main`.

- **Acceptance.** In an installation with two organizations, attempt to save an overlapping IP trunk
  and verify a confirmation appears. Say another organization's trunk overlaps and both will stop.
  Omit the other organization's name and address.
- Acceptance fails if the warning discloses another organization's data or appears only after save.

<a name="6-o-que-fica-de-fora"></a>

## 6. Out of scope

- Client billing (plans, Stripe, and Asaas) is request 1. Default to external billing and show cost
  in the installation overview so agencies can use their own tools.
- Domain, logo, and color per organization (white labeling).
- Organization selection on sign-in. Enter the last used organization and switch after sign-in.
- Read-only support mode.
- Two-factor authentication for installation administrators. Decision 0009 still applies.
- Overview CSV export.
- Move public IP configuration to installation level.
- Any change that lets an organization dial beyond existing restrictions.

<a name="7-pedidos-de-decisão"></a>

## 7. Decision requests

**November 17, 2026 response at 17:11Z** (DESA-89): "Pode seguir com recomendação". Accept 0021
(request 0), exclude billing (request 1A), allow an agency key for clients (request 2A), and keep
0007 unchanged (request 3A). The original options follow.

Send the three requests to the lead's batch in `GOVERNANCE.md` format. Parts 1 through 7 and 9 may
proceed while waiting.

<a name="decisão-a-cobrança-dos-clientes-entra-no-deskvoice"></a>

### Decision: include client billing in ARCANEX Voice?

**Decider.** Project owner. **Waiting on this decision.** Nothing. The decision defines what R8
excludes.

<a name="opções"></a>

#### Options
- **A.** Leave billing out. The agency bills externally and reads monthly costs by organization from
  the overview. It copies the total to its billing tool.
- **B.** Add plans and Stripe or Asaas billing, as ARCANEX CRM does. This requires an external
  account, billing credentials, overdue-payment rules, and automatic suspension. The extra product
  scope requires reviewing how the no-paid-feature rule in `GOVERNANCE.md` applies to agencies
  billing their clients.

<a name="recomendação"></a>

#### Recommendation
Recommend A. Deliver cost visibility now without an external billing integration.

<a name="se-ninguém-responder-em-7-dias-vale-a"></a>

#### Default to A after 7 days without a response.

<a name="não-medido"></a>

#### Unmeasured
How many target agencies bill by usage versus a flat monthly fee.

<a name="decisão-a-chave-de-ia-da-agência-pode-servir-a-todos-os-clientes"></a>

### Decision: may an agency's AI provider key serve its clients?

**Decider.** Project owner. **Waiting on this decision.** Part 8's shared key. Language and time
zone can proceed.

<a name="opções-1"></a>

#### Options
- **A.** Allow installation administrators to enable it per organization. Charge the call's
  organization and apply its cap. Prefer the organization's key. A function in `packages/core` reads
  the shared key and the engine screen shows which scope supplies it.
- **B.** Require each organization to set a key. An agency using one key would duplicate it across
  customers, with each encrypted copy needing rotation if exposed.

<a name="recomendação-1"></a>

#### Recommendation
Recommend A because it matches the agency's current workflow and preserves separate cost and caps.
The shared-key part requires dated provider term checks in the part 8 PR. Exclude any provider whose
terms forbid it.

<a name="se-ninguém-responder-em-7-dias-vale-b"></a>

#### Default to B after 7 days without a response.
The terms were unverified, so the no-response default should avoid adding a new dependency on their
interpretation. Organizations can continue configuring their own key.

<a name="não-medido-1"></a>

#### Unmeasured
Whether Google, OpenAI, and other catalog providers permit one key to serve outside customers was
unverified at the time.

<a name="decisão-linhas-por-ip-de-clientes-diferentes-com-faixas-que-se-sobrepõem-na-mesma-instalação"></a>

### Decision: overlapping IP trunk ranges for different organizations in one installation

**Decider.** Project owner. **Waiting on this decision.** Part 10 only.

<a name="opções-2"></a>

#### Options
- **A.** Keep decision 0007. An overlap between IP trunks in different organizations, based on
  `host` and `match_extra` with blocks up to /16, disables both trunks. Warn and require
  confirmation before saving. Update only the decision's description of who can trigger it: now a
  client organization owner can cause a conflict. The agency can resolve it by switching one trunk
  to registration authentication.
- **B.** Assign ranges through installation administration. A new overlapping IP trunk stays pending
  for the administrator while the existing one works. Administrators decide which organization gets
  the range. This adds a screen and state and depends on #343 (R14) to define the address set.
  Meanwhile, early incoming calls from the new customer's carrier could reach and be rejected by the
  existing organization, leaving the caller number in the wrong organization's history.
- **C.** Disallow IP trunks in installations with multiple organizations. Carriers that support only
  IP authentication would then require a separate installation per client.

<a name="recomendação-2"></a>

#### Recommendation
Recommend A. The existing rule has undergone three security reviews and keeps one customer's data
out of another customer's history.

<a name="se-ninguém-responder-em-7-dias-vale-a-1"></a>

#### Default to A after 7 days without a response.

<a name="não-medido-2"></a>

#### Unmeasured
How many target carriers require IP authentication, whether calls arrive before trunk configuration
completes (relevant to option B), and how often installations use broad `match_extra` ranges.

<a name="8-riscos-e-o-que-não-se-sabe"></a>

## 8. Risks and open questions

- **Moving `password_hash` between tables** is the most delicate part of 1. If an upgrade test
  catches a process reading the old column during startup, leave it until an additive follow-up
  migration in a later release.
- The `admin` support role could reach owner actions if a route uses `CONFIG_ROLES` where only
  owners should have access. Team routes reject support (3.6). Part 5 reviews every other route
  reachable as `admin`.
- Public health aggregates the organizations (0006). Suspension could appear as an outage for a
  registered trunk unless health measures registration separately. At the start of 4b, the design
  confirmed that suspension does not change carrier health. The suspended organization's trunk stays
  registered (3.3). The installation's organization state shows whether agents answer.
- `users.email` may diverge from `accounts.email` if code writes outside the `packages/core`
  function. The panel has no email-change action. Any future action should use that function.

<a name="9-não-medido-neste-desenho"></a>

## 9. Unmeasured at design time

- The author ran no tests. Revision 1 was read at `1b6a6c5`, and changes for revision 2 were checked
  in `main` at `f523410` without executing code.
- The author did not verify whether any existing installation has multiple organizations (the
  migration case in 3.2).
- The staff-selection query list (3.6) came from searching `from users`. Part 5 verifies it through
  the code-scanning test.
- The current storage location of organization-wide language and time zone was unverified. The
  author read `agents.language` and `outbound_policy.timezone`. Part 8 checks for other sources.
- The author did not review all routes available to `admin` (section 8 risk).
- Overview latency with many organizations was unmeasured.
- AI provider terms for shared keys were unverified.
- The ARCANEX CRM review covered `impersonate`, `suspend`, `delete`, and the directory listing in
  `app/api/v1/admin/`. It did not cover `app/admin` or its migrations.
