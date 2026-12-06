<a name="0015-stack-do-painel-e-do-empacotamento"></a>

# 0015: Dashboard stack and deployment packaging

- **Status:** Accepted, recorded retrospectively
- **Date:** November 12, 2026
- **Decision maker:** The foundation author chose these as implementation decisions on
  November 10, 2026, within the discretion given in the [foundation design](../specs/2026-11-10-fundacao-design.md).
  The original owner was not consulted on each of the four choices individually.
- **Origin:** Item 3.1 of the [November 12 compliance review](../fundacao/conformidade-2026-11-12.md).

> Next.js, Caddy, Docker Compose, and the pnpm monorepo were present from the foundation. This
> record reconstructs the rationale and the alternatives from code and existing records. No
> contemporaneous minutes documented the individual alternatives.

<a name="contexto"></a>

## Context

The product is distributed as source code and runs on the operator's VPS. It has three processes
that share types, database access, and tools, a panel and API with the same operator settings
under convention 7 of [`AGENTS.md`](../../AGENTS.md), and one HTTPS entry point for the dashboard
and browser voice when a domain is configured. See [0008](0008-chamada-pelo-navegador.md) and
[0011](0011-sem-dominio-o-painel-nao-vai-para-a-internet.md). Installation is one command, with
later updates through the dashboard under [0010](0010-atualizar-pela-tela.md).

DeskcommCRM uses a similar stack. At `4f93e227b4` on November 12, 2026, its `package.json`
declared `next` 16 and `pnpm@9.15.9`. Its root contained one `Caddyfile` and ten
`docker-compose*.yml` files.

<a name="decisão"></a>

## Decision

<a name="1-painel-e-api-em-nextjs"></a>

### 1. Next.js for the dashboard and API

Use Next.js, React, and Tailwind in [`apps/panel`](../../apps/panel). Pages and
`apps/panel/src/app/api/v1/` run together. `apps/panel/next.config.ts` selects `standalone`, and
the `deskvoice-panel` image runs that server. Live panels use server-sent events (SSE).

| Alternative | Reason for declining |
|---|---|
| Static React/Vite app and a separate API | Adds a second build and release artifact and a separate contract for pages and routes that share `withOrg`, sessions, and types |
| API server with template-rendered pages, without React | Live timelines, browser calls, and approval requests would need custom scripts. DeskcommCRM contributors already work with React |
| Another React server framework | No measured benefit outweighed moving away from a framework DeskcommCRM contributors knew |

**Costs.** The panel image has the heaviest build of the three and the greatest exposure to
major framework changes. Build time and memory for it were unmeasured. Contributors need to
understand Next.js folder, cache, route, and server execution conventions, which can change
between major versions. On November 12, 2026, `next dev` repeatedly reloaded pages, so interface
tests moved to the built panel. See step 6 of the [contribution skill](../../.agents/skills/deskvoice-contribuir/SKILL.md).

<a name="2-caddy-como-entrada-única"></a>

### 2. Caddy as the single entry point

Every installation includes [`deploy/Caddyfile`](../../deploy/Caddyfile). `/voice-ws` routes to
voice, other requests go to the dashboard, and public requests to the update agent route get 404.
With a domain, Caddy publishes ports 80 and 443 with HTTPS. Without one, it binds to `127.0.0.1`
under [0011](0011-sem-dominio-o-painel-nao-vai-para-a-internet.md).

| Alternative | Reason for declining |
|---|---|
| Nginx with separate certificate issuance | Adds another component to configure, renew, and test. Caddy handles both in one file |
| Traefik configured by Compose labels | Spreads routing across services. At the time Caddy routing fit in one versioned 46-line file |
| Publish the panel directly | Public HTTP would expose passwords and browser voice would need a second port. See [0008](0008-chamada-pelo-navegador.md) |

**Costs.** Caddy adds a container even when another proxy already runs on the host. With two
proxies, the visitor address depends on the panel's configured hop count. See
[0008](0008-chamada-pelo-navegador.md). Operators with Nginx or Traefik can put the existing proxy
in front of Caddy, while Caddy remains the product's entry point.

<a name="3-docker-compose-como-empacotamento"></a>

### 3. Docker Compose for packaging

[`deploy/docker-compose.yml`](../../deploy/docker-compose.yml) describes the database, migration
job, panel, voice, routines, Asterisk, Caddy, and optional WhatsApp profile. The installer writes
a `docker-compose.override.yml` for installation-specific values. Prebuilt product images come
from `deploy/images.env`. Third-party images use pinned digests. With consent, `install/install.sh`
installs Docker with its official script.

| Alternative | Reason for declining |
|---|---|
| Distribution packages and systemd services | Ubuntu, Debian, AlmaLinux, and Rocky Linux would each need a path with the right Node, Postgres 17, and Asterisk 20 versions. Updating would change the host's packages |
| Kubernetes or a small Kubernetes distribution | Adds concepts and setup work for one VPS |
| One container for all processes | Updating a component would restart all processes and hide individual health status |

**Costs.** Installing requires Docker and network access to download the prepared images.
[0013](0013-imagens-so-amd64.md) originally limited official images to amd64. Later,
[0017](0017-imagens-para-amd64-e-arm64.md) added arm64. Docker networking adds another path where
UDP or RTP audio can fail. The health check covers port ranges, while only a call exercises the
audio path. Every service change needs updater verification against an installation with data,
under antipattern 8 in [`AGENTS.md`](../../AGENTS.md).

<a name="4-monorepo-pnpm"></a>

### 4. pnpm monorepo

Define `apps/*` and `packages/*` in `pnpm-workspace.yaml` and pin pnpm in the root
`package.json` `packageManager` field. All three applications use `@deskvoice/core` and
`@deskvoice/tools`. The panel and voice applications use `@deskvoice/voice-engine`.

| Alternative | Reason for declining |
|---|---|
| A separately published repository per package | Contract changes would need ordered PRs and releases across several packages. The structural checks would lose a unified view |
| A single undivided package | Each process would load unused code and the boundaries used by [Governance](../../GOVERNANCE.md) would disappear from code |
| npm or Yarn workspaces | No comparison was run. DeskcommCRM already used pnpm |

**Costs.** Contributors need the pinned pnpm version. `npm install` returns an error. A change
to `packages/core` affects all three applications.

<a name="o-que-não-foi-conferido"></a>

## What the foundation did not verify

The project did not build or benchmark the alternatives. Their tradeoffs were reconstructed from
the code and decisions [0008](0008-chamada-pelo-navegador.md), [0010](0010-atualizar-pela-tela.md),
[0011](0011-sem-dominio-o-painel-nao-vai-para-a-internet.md), and [0013](0013-imagens-so-amd64.md).
The review did not check documentation for Nginx, Traefik, Kubernetes, or npm at the time. A
proposal to switch should verify the relevant claims. The original measurements covered the whole
idle system, documented in [`AGENTS.md`](../../AGENTS.md), without timings or memory per image.

<a name="consequências"></a>

## Consequences

Changing any of these architectural elements requires a new decision record that cites this one
and describes the cost for existing installations under [Governance](../../GOVERNANCE.md).
The stack section in [`AGENTS.md`](../../AGENTS.md) remains the short reference.
