// dono: Gonçalo Ferro
// motivo: Rule 6 in AGENTS.md requires consumers to wake via `listenTasks` and claim work
//   with `claimTask`. A consumer that only claims work polls continuously and makes new tasks
//   wait for the next cycle.
//   Limit: the check looks for the `listenTasks` import in a claiming file. Reviewers still
//   check for polling loops such as calls to `claimTask` inside `setInterval`.
// revisar em: 2027-05-12
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";

const CLAIMS = /\bclaimTask\b/;
const LISTENS = /\blistenTasks\b/;

/**
 * Ignore comments because mentioning the rule does not satisfy it. The `[^:"']` guard preserves
 * `https://`.
 */
const code = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

function check(root: string): string[] {
  const violations: string[] = [];
  const files = [...listFiles(root, "apps", isSource), ...listFiles(root, "packages", isSource)].filter((file) => !isTest(file));
  for (const file of files) {
    // `packages/core` defines both functions. The rule applies to their consumers.
    if (file.startsWith("packages/core/")) continue;
    const source = code(read(root, file));
    if (CLAIMS.test(source) && !LISTENS.test(source)) {
      violations.push(`${file}: claims tasks without \`listenTasks\``);
    }
  }
  return violations;
}

describe("queue-consumers-listen", () => {
  it("requires all task consumers to wake through listenTasks", () => {
    expectClean(
      check(REPO_ROOT),
      "Queue consumers import `listenTasks` from @deskvoice/core and call `claimTask` when notified. See `apps/routines/src/runner.ts`.",
    );
  });

  it("rejects consumers that only claim tasks and accepts those that listen", () => {
    expect(check(fixture("queue-consumers-listen"))).toEqual([
      "apps/routines/src/consumidor.ts: claims tasks without `listenTasks`",
    ]);
  });
});
