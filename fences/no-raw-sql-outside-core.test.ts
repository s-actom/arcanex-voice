// dono: Gonçalo Ferro
// motivo: ARCANEX CRM queries applied organization filters by hand and exposed data when a
//   query omitted the filter. Here, use `withOrg` in `packages/core` to access the database.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, listFiles, read } from "./_lib";

const IMPORTS_PG = /(?:from\s+|require\(\s*|import\(\s*)["']pg(?:-pool)?["']/;
const CALLS_QUERY = /\.query\s*\(/;

function check(root: string): string[] {
  const violations: string[] = [];
  const files = [...listFiles(root, "packages", isSource), ...listFiles(root, "apps", isSource)];
  for (const file of files.filter((f) => !f.startsWith("packages/core/"))) {
    const source = read(root, file);
    if (IMPORTS_PG.test(source)) violations.push(`${file}: importa \`pg\``);
    if (CALLS_QUERY.test(source)) violations.push(`${file}: chama \`.query(\``);
  }
  return violations;
}

describe("no-raw-sql-outside-core", () => {
  it("keeps direct Postgres access inside packages/core", () => {
    expectClean(
      check(REPO_ROOT),
      "Use `withOrg(db, organizationId, (q) => q.many(...))` from @deskvoice/core. For operations across organizations, such as sign-in, queuing, or routing, add the function and an isolation test in packages/core.",
    );
  });

  it("rejects pg imports and pool.query outside core and accepts both inside core", () => {
    expect(check(fixture("no-raw-sql-outside-core"))).toEqual([
      "apps/voice/src/leak.ts: importa `pg`",
      "apps/voice/src/leak.ts: chama `.query(`",
    ]);
  });
});
