<a name="0003-postgres-dentro-da-vps"></a>

# 0003: Postgres on the VPS

- **Status:** Accepted
- **Date:** November 10, 2026
- **Decision maker:** Original project owner

<a name="contexto"></a>

## Context

DeskcommCRM uses hosted Supabase. Its operators most often reported quota and latency problems
with the hosted database. A slow or over-quota database could take down an installation.
For a real-time call, looking up the answering agent and writing events should not depend on
an external network hop.

<a name="decisão"></a>

## Decision

Run Postgres 17 in a container on the same VPS. Use `LISTEN/NOTIFY` to wake queue consumers
when a task is created. Store panel users and sessions in the same instance and keep the
installation independent of external authentication and queue services.

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Hosted Supabase by default | Adds another account, network latency during calls, quotas, and call data storage beyond the owner's server |
| Supabase on the VPS | Removes the hosted quota but adds services that the foundation does not use |
| SQLite | Three processes write concurrently, and the queue needs notifications and concurrent claims. Postgres supports both |
| Redis or another queue service | Adds a service to install and monitor when the database already handles the queue |

<a name="consequências"></a>

## Consequences

The operator only needs a hosting account to install. The database and queue share a service,
local call data stays on the installation, and a third-party database quota cannot block calls.

The operator must keep an off-host backup. The installation kit handles backup and restore, and
restore compares counts before reporting success. Postgres also shares disk and memory with the
other containers, which limits use on a small VPS. The panel exposes the product data operators
need. This design does not include a separate Supabase-style database console.

Supabase remains a possible external database option. The foundation had no documented or
CI-tested path for it, so treat it as unsupported until one exists.
