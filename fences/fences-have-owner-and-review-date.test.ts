// dono: Gonçalo Ferro
// motivo: ARCANEX CRM checks outlived their purpose and continued blocking valid PRs when nobody
//   knew why a check existed or who could remove it.
// revisar em: 2027-05-10
import { execFileSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, listFiles, read } from "./_lib";

interface Result {
  malformed: string[];
  expired: string[];
}

function check(root: string, today: string): Result {
  const result: Result = { malformed: [], expired: [] };
  for (const file of listFiles(root, "fences", (f) => /^fences\/[^/]+\.test\.ts$/.test(f))) {
    const lines = read(root, file).split("\n");
    const end = lines.findIndex((line) => !line.startsWith("//"));
    const header = lines.slice(0, end === -1 ? lines.length : end).join("\n");
    for (const field of ["dono", "motivo"]) {
      if (!new RegExp(`^// ${field}: \\S`, "m").test(header)) result.malformed.push(`${file}: header is missing \`${field}:\``);
    }
    const review = /^\/\/ revisar em: (\d{4}-\d{2}-\d{2})\s*$/m.exec(header)?.[1];
    if (!review) result.malformed.push(`${file}: header is missing \`revisar em: AAAA-MM-DD\``);
    else if (review < today) result.expired.push(`${file}: review due date passed on ${review}`);
  }
  return result;
}

/** Use `FENCE_TODAY` or the latest commit date. Avoid the host clock. */
function today(): string {
  const fromEnv = process.env.FENCE_TODAY;
  if (fromEnv) return fromEnv;
  return execFileSync("git", ["log", "-1", "--format=%cs"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
}

describe("fences-have-owner-and-review-date", () => {
  it("requires an owner, reason, and review date for every repository check", () => {
    expectClean(
      check(REPO_ROOT, "0000-00-00").malformed,
      "Start every repository check with `// dono: @owner`, `// motivo: the failure that prompted it`, and `// revisar em: YYYY-MM-DD`, with the review date six months ahead.",
    );
  });

  it("checks that no review date has passed", () => {
    const expired = check(REPO_ROOT, today()).expired;
    // Expiration is cumulative, so fail on main only. For a PR or merge queue, warn without failing
    // a PR solely because time passed.
    if (["pull_request", "merge_group"].includes(process.env.GITHUB_EVENT_NAME ?? "")) {
      for (const line of expired) process.stderr.write(`warning (non-blocking in PRs): ${line}\n`);
      return;
    }
    expectClean(
      expired,
      "If the check still prevents the failure, the owner moves `revisar em` six months ahead and explains why in the commit. Otherwise, remove the check and its fixtures.",
    );
  });

  it("rejects missing and expired review metadata", () => {
    expect(check(fixture("fences-have-owner-and-review-date"), "2026-06-01")).toEqual({
      malformed: [
        "fences/no-header.test.ts: header is missing `dono:`",
        "fences/no-header.test.ts: header is missing `motivo:`",
        "fences/no-header.test.ts: header is missing `revisar em: AAAA-MM-DD`",
      ],
      expired: ["fences/expired.test.ts: review due date passed on 2026-01-01"],
    });
  });
});
