<a name="doutrina-de-um-caminho-de-schema"></a>

# One schema path

Installation applies all migrations in order. An update applies those the database still
needs. Migrations alone define the schema.

<a name="o-princípio-raiz"></a>

## Design question

Will a fresh installation and one that has been updated for six months have the same schema?
Both take the same migration path so they reach the same result.

<a name="o-erro-que-originou-a-regra"></a>

## Why this rule exists

DeskcommCRM maintained migrations for development and a baseline file for installation. Database
changes had to land in both. The two paths drifted, and a migration missing from the baseline
never reached new VPS installs. Each path passed its tests in isolation.

<a name="a-lei"></a>

## Rules

1. Apply every file in `db/migrations` in order to build the schema.
2. Name a migration `<YYYYMMDDTHHMMSS>_<slug>.sql` with the actual UTC timestamp. Sequential
   numbers would collide when two PRs add migrations in parallel.
3. Migrations only move forward. To reverse a change, write a new migration.
4. Leave published migrations untouched. The runner stores the hash of each applied migration
   and rejects a file that later changes. Fix mistakes with a new migration.
5. The runner records what it has already applied and runs only pending migrations. Repeated
   runs make no additional changes.
6. Every table has `organization_id uuid not null`, except `organizations` and
   `schema_migrations`. See the [isolation rule](isolamento.md).

<a name="a-régua-para-o-contribuidor"></a>

## Common changes

| If you need to | Do this |
|---|---|
| Add a table or column | Add a file to `db/migrations` with the timestamp when you write it |
| Fix a migration already on `main` | Add a migration |
| Fix an unpublished migration in your open PR | Edit it in the PR |
| Rename a timestamp because another migration landed first | Let a maintainer adjust the timestamp in the merge queue |
| Drop a column or table | Add a migration and say in the PR what existing installations lose. See the [versioning rule](versionamento.md) |

<a name="como-a-regra-é-cobrada"></a>

## Automated checks

- The timestamp check rejects incorrectly named migrations and duplicate timestamps.
- The organization check rejects new tables without `organization_id`.
- The runner test confirms that repeated applications are idempotent and that a changed
  applied migration is rejected.
- CI applies all migrations on a fresh install and updates a populated database from the most
  recent release to the PR state. Both must reach the same schema.

<a name="o-que-o-ci-não-vê"></a>

## Human review

- **Slow migration on a large database.** The test database is small. Flag a full table rewrite
  in the PR.
- **A change in the meaning of existing data.** A wrong default on old rows can pass tests and
  still break a real installation.

<a name="documentos-relacionados"></a>

## Related documents

- [Decision 0005](../decisions/0005-um-caminho-de-schema.md) records the alternatives.
- [Decision 0003](../decisions/0003-postgres-na-vps.md) explains why Postgres runs on the VPS.
- [One file per component](um-arquivo-por-peca.md) applies the same principle outside the database.
