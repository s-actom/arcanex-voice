<a name="doutrina-de-isolamento"></a>

# Data isolation rule

Every piece of product data belongs to an organization. All access goes through the same
organization-aware layer, with isolation tests generated for every table.

<a name="o-princípio-raiz"></a>

## Design question

Could a developer forget a filter and expose another organization's data? Isolation belongs on
the common access path so that each query gets it automatically.

<a name="o-erro-que-originou-a-regra"></a>

## Why this rule exists

DeskcommCRM had a cross-organization leak. Some code used a privileged database connection and
had to filter the organization manually. A fixed table list made it possible to overlook a new
table in the isolation tests. Documenting the rule did not prevent either error.

<a name="por-que-isto-vale-mesmo-com-uma-empresa-só-na-tela"></a>

## Why it applies to single-organization installations

The foundation panel supported one organization per installation. The database still records
an organization on its data. Adding isolation later would require changing tables, queries,
and tests together. Calls also contain sensitive data, including transcripts, caller numbers,
and agreements. See [decision 0006](../decisions/0006-organizacao-desde-o-primeiro-dia.md).

<a name="a-lei"></a>

## Rules

1. Every table has `organization_id uuid not null`, except `organizations` and `schema_migrations`.
2. Access product data through `withOrg`. Queries inside that call see the specified organization only.
3. Keep SQL in `packages/core`. Use its functions from processes and other packages.
4. Keep cross-organization operations limited and named. Panel sign-in, claiming a queued task,
   and mapping a called number to its organization have their own entry points in the core.
   Review any new path.
5. Get the organization from a trusted source, such as a signed-in session, the called number,
   or a claimed task. Keep request bodies out of the decision.
6. Every API route requires a session and organization before accessing the database.

<a name="como-aplicar"></a>

## Applying the rule

- Receive an organization-scoped query when reading or writing product data.
- Give new tables `organization_id` so the generated isolation test covers them.
- Pass call context that already contains the organization into tools. The model cannot select
  an organization in its arguments.
- When you need a cross-organization operation, open a decision request. See [Governance](../../GOVERNANCE.md).

<a name="como-a-regra-é-cobrada"></a>

## Automated checks

- The organization check rejects tables without `organization_id`.
- The SQL check rejects raw queries outside `packages/core`.
- For every table with `organization_id`, the generated isolation test confirms that an
  organization A row is invisible and cannot be changed through organization B's `withOrg`.
  The test reads the database catalog and automatically includes new tables. This addresses
  the fixed-list coverage problem in DeskcommCRM.

<a name="o-que-o-ci-não-vê"></a>

## Human review

Check for another organization's data in logs or in error messages returned to callers, predictable
identifiers used as authorization, and in-memory caches shared across organizations. Report leaks
privately as described in the [security policy](../../SECURITY.md).
