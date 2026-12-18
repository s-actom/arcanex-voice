// dono: Gonçalo Ferro
// motivo: Migration `20261123T120059_testes_do_agente_extrato.sql` (#552) reached main after
//   0.47.0 published `20261123T120517_…`. Upgrading from 0.47.0 tried to run a migration whose
//   timestamp preceded the last applied migration. The CI `db` job tests update order, while
//   this check catches the ordering problem in the PR before merge.
// revisar em: 2027-05-26
//
// Every new migration needs a timestamp greater than the latest migration in the baseline.
// The fence and the CI upgrade test validate the same released SQL bytes.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, onTestFinished } from "vitest";
import { latestReleaseTag, migrationBaseline } from "../.github/scripts/migration-baseline";
import { REPO_ROOT, expectClean, listFiles } from "./_lib";

const STAMP = /^db\/migrations\/(\d{8}T\d{6})_[^/]*\.sql$/;
const MANIFEST = ".github/scripts/deskvoice-v0.59.0.sha256";
const INHERITED = fs.readFileSync(path.join(REPO_ROOT, MANIFEST), "utf8").trimEnd().split("\n").map((line) => {
  const name = line.split("  ")[1];
  if (!name || !/^\d{8}T\d{6}_[a-z0-9_]+\.sql$/.test(name)) throw new Error("Invalid migration fixture name.");
  return name;
});

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function stampOf(file: string): string | null {
  return STAMP.exec(file)?.[1] ?? null;
}

function check(root: string) {
  const baseline = migrationBaseline(root);
  const published = new Set(baseline.files);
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
  fs.mkdirSync(path.join(root, ".github/scripts"), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, MANIFEST), path.join(root, MANIFEST));
  fs.mkdirSync(path.join(root, "db/migrations"), { recursive: true });
  const write = (name: string, content = "select 1;\n") => fs.writeFileSync(path.join(root, "db/migrations", name), content);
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
    for (const name of [...(i === 0 ? INHERITED : []), ...step.add]) {
      const content = INHERITED.includes(name) ? fs.readFileSync(path.join(REPO_ROOT, "db/migrations", name), "utf8") : "select 1;\n";
      stream.push(`M 100644 inline db/migrations/${name}`, `data ${Buffer.byteLength(content)}`, content);
      write(name, content);
    }
    if (step.tag) stream.push(`reset refs/tags/${step.tag}`, `from :${i + 1}`, "");
  });
  git(root, ["init", "--quiet", "--initial-branch=main"]);
  execFileSync("git", ["fast-import", "--quiet", "--done"], { cwd: root, input: `${stream.join("\n")}\ndone\n`, stdio: ["pipe", "pipe", "pipe"] });
  for (const name of uncommitted) write(name);
  return root;
}

describe("migrations-come-after-the-last-release", () => {
  it("requires new migrations to follow the latest published migration timestamp", () => {
    const result = check(REPO_ROOT);
    expectClean(
      result.violations,
      `Generate a new timestamp with \`date -u +%Y%m%dT%H%M%S\` and rename the new migration with \`git mv\` before merging. Its timestamp must follow ${result.maxStamp}, the latest migration in ${result.baseline}. Leave published migrations unchanged.`,
    );
  });

  it("rejects new timestamps at or below the maximum in the latest semver tag and accepts newer or published migrations", () => {
    const root = tempRepo(
      [
        { add: ["20270101T000000_primeira.sql"], tag: "v1.9.0" },
        // v1.10.0 sorts after v1.9.0 by semantic version.
        { add: ["20270301T000000_publicada.sql"], tag: "v1.10.0" },
        // A prerelease does not set the timestamp limit.
        { add: ["20270901T000000_da_previa.sql"], tag: "v1.11.0-rc.1" },
      ],
      ["20270201T000000_abaixo.sql", "20270301T000000_igual.sql", "20270401T000000_acima.sql"],
    );
    expect(check(root)).toEqual({
      baseline: "v1.10.0",
      maxStamp: "20270301T000000",
      violations: [
        "db/migrations/20270201T000000_abaixo.sql: timestamp 20270201T000000 must come after 20270301T000000, the latest migration in v1.10.0. An existing installation would apply it out of order.",
        "db/migrations/20270301T000000_igual.sql: timestamp 20270301T000000 must come after 20270301T000000, the latest migration in v1.10.0. An existing installation would apply it out of order.",
      ],
    });
  });

  it("uses the 56 inherited migrations in an independent root with no release tags", () => {
    const root = tempRepo([{ add: ["20270101T000000_later.sql"] }]);
    const previous = path.join(root, "previous");
    expect(git(root, ["rev-list", "--count", "HEAD"]).trim()).toBe("1");
    expect(migrationBaseline(root, previous).label).toBe("ARCANEX Voice v0.59.0");
    expect(fs.readdirSync(previous)).toHaveLength(56);
    for (const file of INHERITED) expect(fs.readFileSync(path.join(previous, file))).toEqual(fs.readFileSync(path.join(root, "db/migrations", file)));
    expect(check(root)).toEqual({ baseline: "ARCANEX Voice v0.59.0", maxStamp: "20261130T012826", violations: [] });
    fs.writeFileSync(path.join(root, "db/migrations/20261130T012826_collision.sql"), "");
    expect(check(root).violations).toHaveLength(1);
  });

  it("rejects missing, changed or symlinked inherited SQL and a rewritten or missing manifest", () => {
    const root = tempRepo([{ add: [] }]);
    const file = path.join(root, "db/migrations", INHERITED[0]!);
    fs.unlinkSync(file);
    expect(() => check(root)).toThrow(/ENOENT/);
    fs.symlinkSync(path.join(REPO_ROOT, "db/migrations", INHERITED[0]!), file);
    expect(() => check(root)).toThrow(/regular file/);
    fs.unlinkSync(file);
    fs.writeFileSync(file, "");
    expect(() => check(root)).toThrow(/Published migration changed/);
    const manifest = path.join(root, MANIFEST);
    const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    fs.writeFileSync(manifest, emptyHash + fs.readFileSync(manifest, "utf8").slice(64));
    expect(() => check(root)).toThrow(/Invalid ARCANEX Voice migration manifest/);
    fs.unlinkSync(manifest);
    expect(() => check(root)).toThrow(/ENOENT/);
  });

  it("copies an annotated independent release and rejects changes to its added SQL", () => {
    const name = "20270101T000000_released.sql";
    const root = tempRepo([{ add: [name] }]);
    git(root, ["-c", "user.name=Fixture", "-c", "user.email=fence@example.invalid", "tag", "-a", "v1.0.0", "-m", "release"]);
    const previous = path.join(root, "previous");
    expect(migrationBaseline(root, previous).label).toBe("v1.0.0");
    expect(fs.readdirSync(previous)).toHaveLength(57);
    expect(fs.readFileSync(path.join(previous, name), "utf8")).toBe("select 1;\n");
    fs.appendFileSync(path.join(root, "db/migrations", name), "-- changed");
    expect(() => check(root)).toThrow(/Published migration changed/);
  });

  it("fails closed on a stable tag outside HEAD history or a shallow checkout", () => {
    const root = tempRepo([{ add: [] }, { add: ["20270101T000000_new.sql"], tag: "v1.0.0" }]);
    git(root, ["update-ref", "HEAD", "HEAD^"]);
    expect(() => check(root)).toThrow(/is-ancestor/);
    fs.writeFileSync(path.join(root, ".git/shallow"), git(root, ["rev-parse", "HEAD"]));
    expect(() => check(root)).toThrow(/full history/);
  });

  it("selects the highest independent stable tag by semantic version", () => {
    expect(latestReleaseTag(["v0.59.0", "v1.0.0-rc.1", "v1.0", "release-2"])).toBeNull();
    expect(latestReleaseTag(["v1.2.3", "v1.10.0", "v1.9.9"])).toBe("v1.10.0");
    expect(latestReleaseTag(["v2.0.0", "v10.0.0"])).toBe("v10.0.0");
  });
});
