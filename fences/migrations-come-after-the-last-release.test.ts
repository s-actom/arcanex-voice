// dono: @s-actom
// motivo: Migration `20261123T120059_testes_do_agente_extrato.sql` (#552) reached main after
//   0.47.0 published `20261123T120517_…`. Upgrading from 0.47.0 tried to run a migration whose
//   timestamp preceded the last applied migration. The CI `db` job tests update order, while
//   this check catches the ordering problem in the PR before merge.
// revisar em: 2027-05-26
//
// Every new migration needs a timestamp greater than the latest migration in the baseline.
// The check and the CI upgrade test use the highest stable release tag, or the last inherited
// release commit before the first Arcanex Voice release. Published migrations stay immutable.
// If the baseline is unavailable, the check fails in CI and reports a skip outside CI.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, onTestFinished } from "vitest";
import { latestReleaseTag, migrationBaseline } from "../.github/scripts/migration-baseline";
import { REPO_ROOT, expectClean, listFiles } from "./_lib";

const STAMP = /^db\/migrations\/(\d{8}T\d{6})_[^/]*\.sql$/;
type Result = { skipped: string } | { failed: string } | { baseline: string; maxStamp: string | null; violations: string[] };

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function stampOf(file: string): string | null {
  return STAMP.exec(file)?.[1] ?? null;
}

function noBaseline(reason: string, env: NodeJS.ProcessEnv): Result {
  if (env.GITHUB_ACTIONS) {
    return {
      failed: `${reason} The CI migration check requires a baseline. Check out the full history and tags with \`fetch-depth: 0\` in \`ci.yml\`.`,
    };
  }
  return { skipped: reason };
}

function check(root: string, env: NodeJS.ProcessEnv, bootstrapCommit?: string): Result {
  let baseline;
  try {
    baseline = migrationBaseline(root, bootstrapCommit);
  } catch {
    return noBaseline("Git could not read the repository history or tags. Source archives have no `.git` directory.", env);
  }
  if (!baseline) return noBaseline("No stable `vX.Y.Z` tag or bootstrap commit in the full first-parent history.", env);
  const published = new Set(git(root, ["ls-tree", "-r", "--name-only", baseline.ref, "--", "db/migrations/"]).split("\n").filter(Boolean));
  let maxStamp: string | null = null;
  for (const file of published) {
    const stamp = stampOf(file);
    if (stamp && (maxStamp === null || stamp > maxStamp)) maxStamp = stamp;
  }
  const violations: string[] = [];
  if (maxStamp !== null) {
    for (const file of listFiles(root, "db/migrations", (f) => f.endsWith(".sql"))) {
      if (published.has(file)) continue;
      const stamp = stampOf(file);
      if (!stamp) continue; // migrations-are-timestamped-and-unique checks filenames.
      if (!(stamp > maxStamp)) {
        violations.push(`${file}: timestamp ${stamp} must come after ${maxStamp}, the latest migration in ${baseline.label}. An existing installation would apply it out of order.`);
      }
    }
  }
  return { baseline: baseline.label, maxStamp, violations };
}

/**
 * One `git fast-import` builds the fixture history. Separate Git commands for each step
 * exceeded the 5,000 ms test timeout on a slow CI runner (DESA-566, run 46203098197).
 * The check reads current migrations from disk, so the fixture writes them there too.
 */
function tempRepo(steps: { add: string[]; tag?: string }[], uncommitted: string[] = []): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deskvoice-fence-migrations-after-release-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name: string): void => {
    fs.mkdirSync(path.join(root, "db/migrations"), { recursive: true });
    fs.writeFileSync(path.join(root, "db/migrations", name), "select 1;\n");
  };
  const content = "select 1;\n";
  const stream: string[] = [];
  steps.forEach((step, i) => {
    const message = "Fixture step\n";
    stream.push(
      "commit refs/heads/main",
      `mark :${i + 1}`,
      `committer Fence fixture <fence@example.invalid> ${1_700_000_000 + i} +0000`,
      `data ${Buffer.byteLength(message)}`,
      message,
    );
    if (i > 0) stream.push(`from :${i}`);
    for (const name of step.add) stream.push(`M 100644 inline db/migrations/${name}`, `data ${Buffer.byteLength(content)}`, content);
    if (step.tag) stream.push(`reset refs/tags/${step.tag}`, `from :${i + 1}`, "");
    for (const name of step.add) write(name);
  });
  git(root, ["init", "--quiet", "--initial-branch=main"]);
  execFileSync("git", ["fast-import", "--quiet", "--done"], { cwd: root, input: `${stream.join("\n")}\ndone\n`, stdio: ["pipe", "pipe", "pipe"] });
  for (const name of uncommitted) write(name);
  return root;
}

describe("migrations-come-after-the-last-release", () => {
  it("requires new migrations to follow the latest published migration timestamp", (ctx) => {
    const result = check(REPO_ROOT, process.env);
    if ("failed" in result) expect.fail(result.failed);
    if ("skipped" in result) {
      process.stderr.write(`migrations-come-after-the-last-release skipped: ${result.skipped}\n`);
      ctx.skip(result.skipped);
      return;
    }
    expectClean(
      result.violations,
      `Generate a new timestamp with \`date -u +%Y%m%dT%H%M%S\` and rename the new migration with \`git mv\` before merging. Its timestamp must follow ${result.maxStamp}, the latest migration in ${result.baseline}. Leave published migrations unchanged.`,
    );
  });

  it("rejects new timestamps at or below the maximum in the latest semver tag and accepts newer or published migrations", () => {
    const root = tempRepo(
      [
        { add: ["20260101T000000_primeira.sql"], tag: "v0.9.0" },
        // v0.10.0 sorts after v0.9.0 by semantic version.
        { add: ["20260301T000000_publicada.sql"], tag: "v0.10.0" },
        // A prerelease does not set the timestamp limit.
        { add: ["20260901T000000_da_previa.sql"], tag: "v0.11.0-rc.1" },
      ],
      ["20260201T000000_abaixo.sql", "20260301T000000_igual.sql", "20260401T000000_acima.sql"],
    );
    expect(check(root, {})).toEqual({
      baseline: "v0.10.0",
      maxStamp: "20260301T000000",
      violations: [
        "db/migrations/20260201T000000_abaixo.sql: timestamp 20260201T000000 must come after 20260301T000000, the latest migration in v0.10.0. An existing installation would apply it out of order.",
        "db/migrations/20260301T000000_igual.sql: timestamp 20260301T000000 must come after 20260301T000000, the latest migration in v0.10.0. An existing installation would apply it out of order.",
      ],
    });
  });

  it("exempts earlier timestamps already published, including migration 120059", () => {
    const root = tempRepo([
      { add: ["20261123T120517_ainda_esta_ai_chave_por_agente.sql"], tag: "v0.47.0" },
      { add: ["20261123T120059_testes_do_agente_extrato.sql"], tag: "v0.48.0" },
    ]);
    expect(check(root, {})).toEqual({ baseline: "v0.48.0", maxStamp: "20261123T120517", violations: [] });
  });

  it("explains the skip when release tags are unavailable outside CI", () => {
    const root = tempRepo([{ add: ["20260101T000000_primeira.sql"] }], ["20250101T000000_antiga.sql"]);
    expect(check(root, {})).toEqual({ skipped: expect.stringContaining("No stable `vX.Y.Z` tag or bootstrap commit") });

    const notGit = fs.mkdtempSync(path.join(os.tmpdir(), "deskvoice-fence-migrations-after-release-nogit-"));
    onTestFinished(() => fs.rmSync(notGit, { recursive: true, force: true }));
    expect(check(notGit, {})).toEqual({ skipped: expect.stringContaining("Git could not read the repository") });
  });

  it("fails in CI when neither a release tag nor the bootstrap commit is available", () => {
    const ci = { GITHUB_ACTIONS: "true" };
    const root = tempRepo([{ add: ["20260101T000000_primeira.sql"] }]);
    const noTags = check(root, ci);
    expect(noTags).toEqual({ failed: expect.stringContaining("No stable `vX.Y.Z` tag or bootstrap commit") });
    expect(noTags).toEqual({ failed: expect.stringContaining("`fetch-depth: 0`") });

    const notGit = fs.mkdtempSync(path.join(os.tmpdir(), "deskvoice-fence-migrations-after-release-nogit-"));
    onTestFinished(() => fs.rmSync(notGit, { recursive: true, force: true }));
    expect(check(notGit, ci)).toEqual({ failed: expect.stringContaining("`fetch-depth: 0`") });

    const tagged = tempRepo([{ add: ["20260101T000000_primeira.sql"], tag: "v0.1.0" }], ["20260201T000000_nova.sql"]);
    expect(check(tagged, ci)).toEqual({ baseline: "v0.1.0", maxStamp: "20260101T000000", violations: [] });
  });

  it("uses the bootstrap commit in CI until a stable release is tagged", () => {
    const root = tempRepo(
      [
        { add: ["20260101T000000_baseline.sql"] },
        { add: ["20260201T000000_released.sql"], tag: "v0.60.1-rc.1" },
      ],
      ["20260101T000000_collision.sql", "20260115T000000_between.sql"],
    );
    const bootstrapCommit = git(root, ["rev-parse", "HEAD^"]).trim();
    const ci = { GITHUB_ACTIONS: "true" };
    expect(check(root, ci, bootstrapCommit)).toEqual({
      baseline: bootstrapCommit,
      maxStamp: "20260101T000000",
      violations: [expect.stringContaining("20260101T000000_collision.sql")],
    });

    git(root, ["tag", "v0.60.0"]);
    expect(check(root, ci, bootstrapCommit)).toEqual({
      baseline: "v0.60.0",
      maxStamp: "20260201T000000",
      violations: [
        expect.stringContaining("20260101T000000_collision.sql"),
        expect.stringContaining("20260115T000000_between.sql"),
      ],
    });
  });

  it("selects the highest tag by semantic version", () => {
    expect(latestReleaseTag(["v0.9.0", "v0.10.0", "v0.10.1-rc.1", "v1.0", "release-2"])).toBe("v0.10.0");
    expect(latestReleaseTag(["v1.2.3", "v1.10.0", "v1.9.9"])).toBe("v1.10.0");
    expect(latestReleaseTag(["v2.0.0", "v10.0.0"])).toBe("v10.0.0");
    expect(latestReleaseTag([])).toBeNull();
  });
});
