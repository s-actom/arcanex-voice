// dono: Gonçalo Ferro
// motivo: ARCANEX CRM numbered migrations sequentially. PRs repeatedly picked the same number,
//   requiring 11 renumberings over two months. Use a valid, unique timestamp.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, listFiles } from "./_lib";

const NAME = /^(\d{4}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3])[0-5]\d[0-5]\d)_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;

function check(root: string): string[] {
  const violations: string[] = [];
  const seen = new Map<string, string>();
  for (const file of listFiles(root, "db/migrations")) {
    const name = file.slice("db/migrations/".length);
    const stamp = NAME.exec(name)?.[1];
    if (!stamp) {
      violations.push(`${file}: filename must match YYYYMMDDTHHMMSS_slug.sql`);
      continue;
    }
    const other = seen.get(stamp);
    if (other) violations.push(`${file}: timestamp ${stamp} also appears in ${other}`);
    else seen.set(stamp, file);
  }
  return violations;
}

describe("migrations-are-timestamped-and-unique", () => {
  it("requires a unique timestamp for every migration", () => {
    expectClean(
      check(REPO_ROOT),
      'Rename to `db/migrations/$(date -u +%Y%m%dT%H%M%S)_describe_the_change.sql` (lowercase slug with underscores). If a timestamp is duplicated, assign a new one to the newer migration.',
    );
  });

  it("rejects sequence numbers, directories, and duplicate timestamps", () => {
    expect(check(fixture("migrations-are-timestamped-and-unique"))).toEqual([
      "db/migrations/0002_sequential.sql: filename must match YYYYMMDDTHHMMSS_slug.sql",
      "db/migrations/20260101T000000_second.sql: timestamp 20260101T000000 also appears in db/migrations/20260101T000000_first.sql",
      "db/migrations/20261340T000000_impossible_date.sql: filename must match YYYYMMDDTHHMMSS_slug.sql",
    ]);
  });
});
