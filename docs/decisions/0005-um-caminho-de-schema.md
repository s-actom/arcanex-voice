<a name="0005-um-caminho-de-schema"></a>

# 0005: One schema path

- **Status:** Accepted
- **Date:** November 10, 2026
- **Decision maker:** Foundation author, based on a failure observed in DeskcommCRM

<a name="contexto"></a>

## Context

DeskcommCRM maintained migrations and a baseline file. VPS installations applied only the
baseline, even though database changes needed both files. Without a test comparing their schemas,
the baseline drifted. Some changes reached development without reaching new VPS installations.
Concurrent PRs also collided when they chose the same sequential migration number.

<a name="decisão"></a>

## Decision

Install by applying all migrations in `db/migrations` in order. Update by applying pending
migrations. Use filenames of the form `<YYYYMMDDTHHMMSS>_<slug>.sql`. Migrations only move forward
and published files stay untouched. The migration runner stores hashes and rejects changes to
applied migrations. See the [schema rule](../doctrine/um-caminho-de-schema.md).

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Baseline and migrations | The two descriptions drifted in DeskcommCRM |
| Generated baseline | Generation avoids manual updates, but installation and update would still use different paths |
| Sequential filenames | Parallel PRs can pick the same number |
| Declarative schema | Adds a separate tool and model for contributors. SQL files use tools they already know |
| Down migrations | They rarely get tested. A failed upgrade rolls back by restoring the backup made before it |

<a name="consequências"></a>

## Consequences

New installations and installations updated over time reach the same schema. CI checks both a
fresh installation and an update from the last published release. Timestamps reduce collisions.

A fresh installation applies the whole history. If execution time becomes a problem, consider
consolidating old migrations as a new decision. Fix published mistakes with a new migration.
The order depends on timestamps, so a maintainer checks and adjusts an old PR's timestamp in the
merge queue if a later migration already shipped.
