<a name="0009-autenticação-própria-por-convite"></a>

# 0009: Local, invitation-only authentication

- **Status:** Accepted
- **Date:** November 11, 2026
- **Decision maker:** The original owner asked for "um bom sistema de auth, fácil de configurar para quem instala". The foundation author chose the implementation, subject to owner review. Items marked **[owner]** record choices left open and the defaults in effect at the time.

<a name="contexto"></a>

## Context

The installer was designed for people following a video, including people who do not write
code. DeskcommCRM depended on an external authentication service and a mail server. Its reset
flow pointed to `localhost` and returned a generic error when no mail server was configured.
Operators repeatedly reported this problem.

The original foundation created one account in the installer. In use, the owner found no way
to create another account or manage a team.

<a name="decisão"></a>

## Decision

Use local authentication in the installation's Postgres database. The installer handles
first sign-in without requiring configuration of an external service.

| Area | Behavior | Implementation |
|---|---|---|
| Accounts | Stored in the installation's database. Passwords are hashed with `scrypt` | `packages/core/src/password.ts` |
| Sessions | `HttpOnly` cookie, valid for 30 days and checked on every request. The database stores only the token hash | `apps/panel/src/server/context.ts` |
| First account | The installer creates it and supplies the password over standard input | `apps/routines/src/cli/create-owner.ts` |
| Additional accounts | An owner or administrator creates an invitation link. It appears once, expires after 7 days, works once, and requires no email service | Team screen |
| Public sign-up | Disabled. Anyone who could reach an exposed panel could otherwise create an account | None |
| Roles | Owner, administrator, and operator. Routes use the same role check | `requireRole` in `apps/panel/src/server/context.ts` |
| Team management | Owners manage everyone. Administrators manage administrators and operators. Operators cannot open the Team screen | Team screen |
| Last owner | The last active owner cannot be downgraded, deactivated, or removed | Team routes |
| Leaving the team | Deactivation ends sessions immediately and preserves the historical approval records | Team screen |
| Changing your password | Enter your current password in the panel. A successful change ends the other sessions | Settings |
| Forgotten password | Reset it from the server and end the user's active sessions. Server access already conveys control of the installation | `bash install/reset-password.sh` |
| Sign-in attempts | Check three limits before verifying the password: 5 failures per email and source in 15 minutes, 20 per source across email addresses in 15 minutes, and 50 per email across all sources in one hour. A successful sign-in clears the pair and email counts. Lockout responses are uniform. Incorrect-password responses reveal neither account existence nor activation status | `apps/panel/src/app/api/v1/auth/login/route.ts` |
| Operator secrets | Trunk passwords and AI keys are encrypted at rest and omitted from API responses | `packages/core/src/secrets.ts` |

<a name="o-que-não-existe-e-por-quê"></a>

## Capabilities deferred in the foundation

| Capability | Reason | Default in this decision |
|---|---|---|
| Password reset by email | Requires a mail server, an unreliable dependency in DeskcommCRM | Reset from the server. Email recovery could be added as an optional panel setting for installations with mail delivery configured |
| Second factor **[owner]** | No request, and incorrect enrollment can lock out the owner | Outside this release. Consider an optional setting, disabled by default |
| Inbound API token **[owner]** | No public API for third parties at the time | Add it with the first integration that needs it, expected to be the DeskcommCRM connector |
| Sign in with Google or another provider | Requires a third-party account and redirect configuration | Could be added as an option |
| Choose a company at sign-in **[owner]** | The panel handled one organization per installation. See decision `0006` | Decide alongside multi-organization support |
| Persistent sign-in limits | Counts live in the panel process | Restart resets the counts. See [known limitations](../../SECURITY.md#known-foundation-limitations) |

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| External authentication service | Adds an account, key, and off-host startup dependency |
| Public sign-up with owner approval | Still lets anyone create records and adds an approval queue |
| Invite by email | The copyable link avoids mail server setup |
| Owner sets other users' passwords | The owner would know those passwords |
| Email-only limit of 5 failures in 15 minutes, in effect until November 12, 2026 | Allowed repeated owner lockouts from arbitrary sources. This was foundation review item 6.7 |
| Email/source and source limits without an account-wide cap | Distributed attempts could continue indefinitely at 5 failures per source per 15 minutes |
| Slow responses after the account reaches its limit | Waiting requests retain panel connections. Rejecting promptly preserves connections while the rolling window applies |
| Source-wide threshold of 5, equal to the email/source threshold | The source limit would trigger first and could lock everyone behind a shared address or tunnel |

<a name="consequências"></a>

## Consequences

- A team can use a new installation without email configuration. A forgotten password requires help from someone with server access, often the person who installed it.
- An invitation link is a credential. It expires after seven days, works once, and can be revoked.
- A lockout at the email/source limit applies only to that pair. The owner can sign in elsewhere while the account-wide limit is below its threshold.
- The account-wide limit is 50 failures in a rolling hour. It blocks sign-in from all sources
  until the oldest failure ages out. The per-pair limits allow at most 20 failures per source
  per hour and five per 15 minutes. The original review recorded a lower bound of three sources
  over an hour or ten in a single window for account-wide lockout. Continued lockout requires
  continued failures. IPv6 grouping uses `/64`. An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`)
  counts as IPv4. Every 256 reservations the process removes attempt keys whose last entries are
  outside the longest window, keeping rotating identifiers from growing the map indefinitely.
  The chosen 50-per-hour cap allows at most 1,200 failures per day against one account, compared
  with 480 under the old cap, for passwords of at least ten characters. The design balances
  limiting attempts against the risk of account lockout.
- When all clients share one source, the pair acts like an email-wide limit and the source cap
  applies across the installation. With an SSH tunnel, Caddy sees the local address for all
  clients. Five failures for one email block it for 15 minutes and 20 failures across accounts
  block that shared source. The tunnel requires SSH access to the VPS. A proxy that omits the
  client address has the same limitation. See [0011](0011-sem-dominio-o-painel-nao-vai-para-a-internet.md)
  and `TRUSTED_PROXY_HOPS` in `apps/panel/src/server/client-ip.ts`. If there is no trusted
  address, the source cap does not apply and the pair is treated as an email-only limit.
- Resetting the password from the server remains the emergency recovery path. After failed
  attempts stop, the longest lockout expires within an hour.
