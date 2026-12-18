// dono: Gonçalo Ferro
// motivo: Deskcomm leaked data between organizations when a table lacked an organization column
//   or a query omitted the filter. Every applicable Arcanex Voice table gets the column in its
//   first migration.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, listFiles, read } from "./_lib";

// Installation-wide tables have no owning organization (R8 section 3.9 in
// `docs/specs/2026-11-17-varias-organizacoes-e-administracao-da-instalacao.md`). Every exception
// needs an owner, reason, and review date (antipattern 11), checked at the end of this file. All
// three tables force RLS without a policy and grant no access to `deskvoice_app`. The generated
// isolation test checks that in `packages/core/test/isolation.db.test.ts`.
const INSTALLATION_TABLES: Record<string, { owner: string; reason: string; review: string }> = {
  accounts: {
    owner: "@DeskLabs-OpenSource/maintainers",
    reason: "one account holds the email and password across all organizations the person can access",
    review: "2027-05-17",
  },
  installation_settings: {
    owner: "@DeskLabs-OpenSource/maintainers",
    reason: "installation administrator state and installation defaults apply across organizations",
    review: "2027-05-17",
  },
  installation_events: {
    owner: "@DeskLabs-OpenSource/maintainers",
    reason: "the installation audit records actions across organizations, including deletion of an organization",
    review: "2027-05-17",
  },
};

const EXEMPT = new Set(["organizations", "schema_migrations", ...Object.keys(INSTALLATION_TABLES)]);

/** Split the column and constraint definitions starting at `start` on top-level commas. */
function definitions(sql: string, start: number): string[] {
  const items: string[] = [];
  let depth = 1;
  let from = start;
  let i = start;
  for (; i < sql.length && depth > 0; i++) {
    if (sql[i] === "(") depth++;
    else if (sql[i] === ")") depth--;
    else if (sql[i] === "," && depth === 1) {
      items.push(sql.slice(from, i));
      from = i + 1;
    }
  }
  items.push(sql.slice(from, i - 1));
  return items.map((item) => item.trim());
}

// Match the column declaration itself. `foreign key (organization_id, ...)` alone does not enforce
// isolation, and a nullable column permits ownerless rows. A primary key already implies not null.
const declaresOrganization = (item: string): boolean =>
  /^"?organization_id"?\s+uuid\b/i.test(item) && /\bnot\s+null\b|\bprimary\s+key\b/i.test(item);

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of listFiles(root, "db/migrations", (f) => f.endsWith(".sql"))) {
    const sql = read(root, file).replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:[\w"]+\.)?"?(\w+)"?\s*\(/gi)) {
      const table = (match[1] ?? "").toLowerCase();
      if (EXEMPT.has(table)) continue;
      if (!definitions(sql, match.index + match[0].length).some(declaresOrganization)) {
        violations.push(`${file}: table \`${table}\` is missing \`organization_id uuid not null\``);
      }
    }
  }
  return violations;
}

describe("every-table-has-organization-id", () => {
  it("requires organization_id in every migration table", () => {
    expectClean(
      check(REPO_ROOT),
      "Add `organization_id uuid not null references organizations(id)` to the table. The exemptions are `organizations`, `schema_migrations`, and the installation tables in `INSTALLATION_TABLES`.",
    );
  });

  it("rejects missing and nullable organization columns, including comment-only and constraint-only references", () => {
    expect(check(fixture("every-table-has-organization-id"))).toEqual([
      "db/migrations/20260101T000000_bad.sql: table `notes` is missing `organization_id uuid not null`",
      "db/migrations/20260101T000000_bad.sql: table `sessions` is missing `organization_id uuid not null`",
      "db/migrations/20260101T000000_bad.sql: table `drafts` is missing `organization_id uuid not null`",
    ]);
  });

  it("requires an owner, reason, and review date for each exempt installation table", () => {
    for (const [table, exemption] of Object.entries(INSTALLATION_TABLES)) {
      expect(exemption.owner, table).toMatch(/^@\S+$/);
      expect(exemption.reason.trim(), table).not.toBe("");
      expect(exemption.review, table).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});
