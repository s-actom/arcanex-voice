<a name="0006-organização-desde-o-primeiro-dia"></a>

# 0006: Organizations from day one

- **Status:** Accepted
- **Date:** November 10, 2026
- **Decision maker:** Foundation author, based on a failure observed in DeskcommCRM

<a name="contexto"></a>

## Context

The foundation panel supported one organization per installation. DeskcommCRM had a data
isolation failure when code omitted a filter and its tests only covered a fixed table list.
Implementers host multiple clients, so the project anticipated demand for multiple organizations.

<a name="decisão"></a>

## Decision

Add `organization_id uuid not null` to every table except `organizations` and `schema_migrations`,
even with a single-organization panel. Use `withOrg` for product data. Generate an isolation test
for every table from the database catalog so that new tables are covered automatically. See the
[data isolation rule](../doctrine/isolamento.md).

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Add organizations only when needed | Migrates every table, query, and test at once while production data exists, increasing exposure during transition |
| Require one installation per business | Still available, but a mandatory separate VPS would rule out a panel for multiple clients |
| Add organization columns and filter in each query | The manual path caused the observed leak in DeskcommCRM |
| Use a schema or database per organization | Adds migration, backup, and connection costs for a small VPS |

<a name="consequências"></a>

## Consequences

A multiple-organization panel can use the database model already in place. Every table is
covered from the start, and call data always belongs to an organization. All queries pay the
cost of the organization column and shared access layer. The few operations that span multiple
organizations, such as sign-in, claiming work, and finding the owner of the called number, have
separate reviewed entry points.

On November 12, 2026, [check 7.8](../fundacao/conformidade-2026-11-12.md) recorded that public
health checks aggregate organizations. Without a session, `install/healthcheck.sh` sees whether an
engine key exists or failed (`engine_key_problem` or `engine_ok`) without provider, model, or
check date. With a session, `withOrg` loads key status and test details for that organization.
The carrier line continued to aggregate and show failed-line counts, the open part of check 7.8.

<a name="nota-sobre-a-outra-organização"></a>

## Original GitHub organization

The original project used a GitHub organization because a personal account's CI limits had
congested DeskcommCRM's queue. See the [foundation design](../specs/2026-11-10-fundacao-design.md)
for the historical choice and [governance](../../GOVERNANCE.md) for current ownership.
