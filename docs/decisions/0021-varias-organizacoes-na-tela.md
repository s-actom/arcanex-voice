<a name="0021-várias-organizações-na-tela-e-a-administração-da-instalação"></a>

# 0021: Multiple organizations and installation administration

- **Status:** Accepted. At 17:11 UTC on November 17, 2026, the original project owner replied
  "Pode seguir com recomendação", accepting section 7 of the design. Billing stayed out of
  scope (A), agencies could provide an AI key to client organizations (A), and [0007](0007-endereco-de-operadora-compartilhado.md)
  stayed in effect for IP trunks (A). The **[owner]** items below record those choices.
- **Date:** November 17, 2026
- **Decision maker:** The owner requested this in November's R8 roadmap on November 13. The
  architect wrote the implementation choices in the [multi-organization design](../specs/2026-11-17-varias-organizacoes-e-administracao-da-instalacao.md).
  The owner can revisit them.
- **Updates:** [0006](0006-organizacao-desde-o-primeiro-dia.md) and [0009](0009-autenticacao.md).
  Revises a cost assumption in [0007](0007-endereco-de-operadora-compartilhado.md) under decision request 3.

<a name="contexto"></a>

## Context

Decision 0006 included organization IDs from day one and deferred support for multiple companies
in the panel. It also anticipated demand from implementers with many clients. R8 introduced
that request. Decision 0009 made the email address unique in the installation, gave each person
one role, and left selecting an organization during sign-in open.

<a name="decisão"></a>

## Decision

<a name="o-que-muda-na-0006"></a>

### Changes to 0006

- Support multiple organizations in one panel. Keep `organization_id` on product tables,
  product-data access through `withOrg`, and isolation tests generated from the database catalog.
- Add three installation tables without `organization_id`: `accounts`, `installation_settings`,
  and `installation_events`. The `deskvoice_app` role has no access to them. Read them through
  `packages/core` functions under the system role. The organization check records their
  exception with an owner, reason, and review date.
- Put cross-organization operations in `packages/core`: list and create organizations, suspend
  and reactivate them, delete them with a tombstone, and verify who administers the installation.
  The overview still reads one organization at a time through `withOrg`.
- The administration route wrapper at `apps/panel/src/server/installation.ts` is the only panel
  addition to `fences/system-access-allowlist.ts`.

<a name="o-que-muda-na-0009"></a>

### Changes to 0009

| Area | Previous behavior | New behavior |
|---|---|---|
| Password storage | `users.password_hash` | `accounts.password_hash`. One account and password across organizations |
| Email uniqueness | Installation-wide in `users` | Installation-wide in `accounts` and organization-wide in `users` |
| Meaning of `users` | A person | An account's membership in an organization, with its role there |
| Roles | Owner, administrator, operator | Same organization roles, plus an installation administration flag on the account |
| Installation administrators | No separate capability | Persist the administration mode. Before creating a second organization, the founding organization's owners and administrators retain administration. When the second is created, permanently switch to an explicit list seeded with the founding owners and keep at least one account. Later suspending or deleting an organization does not change it |
| Invitation for an existing email address | Reject with `email_taken` | Accept using the existing account password |
| Selecting an organization | Unavailable | Sign in to the last organization used. Switch from the panel without signing out. Show the picker only with multiple memberships |
| Select a company at sign-in **[owner]** | Awaiting a decision | Still outside this scope. Organization switching happens after sign-in |
| Emergency recovery | `install/reset-password.sh` | Keep it and add `install/grant-installation-admin.sh` |
| Support access | Unavailable | Installation administrators can enter a client organization as an administrator for 15, 30, or 60 minutes with a recorded reason. They never gain owner rights. Log it at the installation and organization and show it on the Team screen. Support membership cannot manage invitations, roles, or deactivation, does not appear as a normal assignee or notification recipient, and remains inactive outside the approved period |

Decision 0009 otherwise remains in force: invitation-only sign-up with single-use expiry,
sign-in limits, password reset from the server, and no second factor at this stage.

<a name="os-limites-só-apertam"></a>

### Installation limits only restrict organizations

Administrators can restrict each organization's monthly spending, number of lines, number of
agents, and ability to enable outbound calls. These settings cannot enable outbound calls,
raise per-line limits, relax calling hours, or bypass the do-not-call list. See antipattern 16.

<a name="quem-tem-um-cliente-só-não-percebe"></a>

### Existing single-organization installations

An update needs no operator action. Existing users keep their password, role, organization,
and access to the update button if they are owners or administrators. Main navigation stays the
same. The installation area appears in the account menu.

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Store one password per `users` row per organization | Creates multiple passwords for the same person and requires asking their organization before sign-in, which could reveal memberships |
| Replace `users` with `accounts` and a new membership table | Requires changing every foreign key to `users (organization_id, id)`, including sessions, invites, approvals, and events. Keeping memberships in `users` avoids that migration |
| Add installation administrator as a `users.role` value | Organization roles are scoped to one organization. Duplicating an installation flag on each membership can make them disagree |
| Build the overview with one system-role aggregation | It bypasses the common isolation layer. Individual transactions reuse the existing per-organization queries |
| Enter support under the operator's own session without a membership | Actions during support need an actor in the client organization for auditability |
| Suspend by removing Asterisk lines | The caller hears a carrier error instead of the audible response required by antipattern 15 |

<a name="consequências"></a>

## Consequences

An agency can serve several clients from one installation while automated checks continue to
enforce isolation. Staff use one password for multiple organizations. Clients can see a record
of agency support access.

- **Three tables lack organization IDs.** Protection uses the absence of grants to `deskvoice_app`.
  A real database test reads each table as that role and expects a permissions error.
- **Sign-in and sessions change.** The original owner reviews stages that change those paths.
- **Deletion requires cascading organization foreign keys.** A database catalog test covers new
  `organizations (id)` references. The installation log (`installation_events`) and an account's
  last organization are named exceptions and use `SET NULL`.
- **`organization_limits` is a new table access pattern.** Organizations read their own limits.
  Only the system role can write them. The generated isolation test covers this along with
  append-only tables.
- **[Owner] Overlapping IP trunks across client organizations.** Accepted option A on November 17.
  Keep [0007](0007-endereco-de-operadora-compartilhado.md) with a warning before saving a trunk
  whose `host` or extra IP ranges overlap. The original assumption that creating a second
  organization requires VPS access no longer applies. A client organization owner can create an overlap.
- **[Owner] Client billing.** Accepted option A on November 17. Billing stays out of scope.
  The overview shows each organization's monthly cost, so the agency can bill separately.
- **[Owner] Shared AI credentials.** Accepted option A on November 17. Installation administrators
  can enable an agency key per organization. Usage is charged to the organization on the call,
  and its cap applies. An organization key takes precedence. Stage 8 had to document each
  provider's terms, source, and verification date before enabling its shared key. Providers that
  prohibit sharing remain excluded. Operators still review their own provider agreements.
