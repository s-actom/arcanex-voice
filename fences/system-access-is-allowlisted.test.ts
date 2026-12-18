// dono: Gonçalo Ferro
// motivo: The raw SQL check blocked `pg` and `.query(`, so a new route using `withSystem`
//   could read and write across organizations and pass all checks (independent review, November
//   11, 2026). Cross-organization access requires a file entry with a reason.
// revisar em: 2027-05-11
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";
import { SYSTEM_ACCESS_ALLOWLIST } from "./system-access-allowlist";

const USES_SYSTEM = /\bwithSystem\b/;
// Exclude test helpers as well as tests because they create whole organizations.
const isTestSupport = (file: string): boolean => isTest(file) || /(^|\/)testing\//.test(file);

function check(root: string, allowlist: Record<string, string>): string[] {
  const violations: string[] = [];
  const files = [...listFiles(root, "packages", isSource), ...listFiles(root, "apps", isSource)].filter(
    (file) => !file.startsWith("packages/core/") && !isTestSupport(file),
  );
  const users = new Set(files.filter((file) => USES_SYSTEM.test(read(root, file))));
  for (const file of users) {
    if (!(file in allowlist)) violations.push(`${file}: uses \`withSystem\` without an allowlist entry`);
  }
  for (const [file, reason] of Object.entries(allowlist)) {
    if (!users.has(file)) violations.push(`${file}: no longer uses \`withSystem\`. Remove its allowlist entry.`);
    if (reason.trim().length < 15) violations.push(`${file}: the allowlist reason is too short to explain the use`);
  }
  return violations.sort();
}

describe("system-access-is-allowlisted", () => {
  it("requires a documented allowlist entry for withSystem outside packages/core", () => {
    expectClean(
      check(REPO_ROOT, SYSTEM_ACCESS_ALLOWLIST),
      "`withSystem` can access multiple organizations. In a route or tool, use `withOrg` with the session or call organization. If the operation spans organizations, prefer a function in packages/core with an isolation test. If the file needs an exception, give the reason in fences/system-access-allowlist.ts and explain it in the PR.",
    );
  });

  it("rejects unlisted files, unused allowlist entries, and missing reasons", () => {
    const root = fixture("system-access-is-allowlisted");
    expect(check(root, { "apps/routines/src/runner.ts": "the queue spans organizations" })).toEqual([
      "apps/panel/src/app/api/v1/reports/route.ts: uses `withSystem` without an allowlist entry",
    ]);
    expect(check(root, { "apps/routines/src/runner.ts": "fila", "apps/voice/src/gone.ts": "file that no longer exists" })).toEqual([
      "apps/panel/src/app/api/v1/reports/route.ts: uses `withSystem` without an allowlist entry",
      "apps/routines/src/runner.ts: the allowlist reason is too short to explain the use",
      "apps/voice/src/gone.ts: no longer uses `withSystem`. Remove its allowlist entry.",
    ]);
  });
});
