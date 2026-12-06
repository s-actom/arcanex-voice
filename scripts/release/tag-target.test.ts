import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { decideTag, gitHistory } from "./tag-target";

// Use real temporary Git repositories to verify the history each merge strategy leaves on main. Fix
// dates and avoid host Git configuration.
const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "teste",
  GIT_AUTHOR_EMAIL: "teste@example.invalid",
  GIT_COMMITTER_NAME: "teste",
  GIT_COMMITTER_EMAIL: "teste@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

const changelog = (...versions: string[]): string => `# Changelog\n\n${versions.map((v) => `## [${v}] - 2026-01-01\n\n- item\n`).join("\n")}`;

/** Git commands for a test repository. The caller chooses and creates the directory. */
function open(root: string) {
  const git = (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: ENV }).trim();
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const commit = (message: string): string => {
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  /** Simulate the `release` workflow writing the version and removing fragments on its branch. */
  const cut = (...versions: string[]): void => {
    write("CHANGELOG.md", changelog(...versions));
    for (const file of fs.readdirSync(path.join(root, ".changes"))) if (file !== "README.md") fs.rmSync(path.join(root, ".changes", file));
  };
  return { root, git, write, commit, cut };
}

/** Copy a prepared repository for each case instead of building it from scratch. */
function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deskvoice-tag-target-"));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  // Copy the repository prepared at `base`. `git init` and two initial commits would launch 8
  // subprocesses per case. Process creation, not file I/O, dominates this suite as noted in
  // `describe`. Copying starts no processes.
  for (const entry of fs.readdirSync(base)) fs.cpSync(path.join(base, entry), path.join(root, entry), { recursive: true });
  return open(root);
}

/** Starting repository with 0.1.0 tagged and two new fragments on main. */
function buildBase(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "deskvoice-tag-target-"));
  const { git, write, commit } = open(root);
  git("init", "--quiet", "-b", "main");
  write(".changes/README.md", "formato\n");
  write("CHANGELOG.md", changelog("0.1.0"));
  commit("chore(release): 0.1.0");
  git("tag", "v0.1.0");
  write(".changes/a.md", "fragmento\n");
  write(".changes/b.md", "fragmento\n");
  commit("feat: a e b");
  return root;
}

/** Ramos de PR por commit, como a API do GitHub os devolveria. */
const decide = (root: string, head: string, prs: Record<string, string[]> = {}) => decideTag(gitHistory(root, (commit) => prs[commit] ?? []), head);

/** Prepare the shared starting repository once in `beforeAll`. */
let base: string;

// Every case needs real Git, so process startup dominates I/O. On this 4-core host with /tmp on
// tmpfs, Git startup measured 2.6 ms idle and 121 ms at load 83. Equivalent I/O took 0.55 ms idle
// and 19 ms loaded. At load 83, a good run took 10.7 s against a 5 s cap (#101). The 20 s cap
// exceeds three times the worst run measured after the fix (6.2 s at load 44), accommodating
// scheduler variation while still catching a hang.
describe("decideTag", { timeout: 20_000 }, () => {
  beforeAll(() => {
    base = buildBase();
  });
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  it("tags the merge commit even when main advances afterward", () => {
    const { root, git, write, commit, cut } = repo();
    git("switch", "--quiet", "-c", "release/0.2.0");
    cut("0.2.0", "0.1.0");
    commit("chore(release): 0.2.0");
    git("switch", "--quiet", "main");
    write("outro.txt", "mudança que entrou enquanto o PR de versão esperava\n");
    commit("fix: outro");
    git("merge", "--quiet", "--no-ff", "-m", "Merge pull request #15 from release/0.2.0", "release/0.2.0");
    const merge = git("rev-parse", "HEAD");
    write("depois.txt", "push seguinte\n");
    const next = commit("docs: push seguinte");

    expect(decide(root, merge, { [merge]: ["release/0.2.0"] })).toEqual({ action: "tag", version: "0.2.0", commit: merge });
    expect(decide(root, next, { [merge]: ["release/0.2.0"] })).toEqual({ action: "tag", version: "0.2.0", commit: merge });
  });

  it("tags the squashed release commit even when another push followed it", () => {
    const { root, write, commit, cut } = repo();
    cut("0.2.0", "0.1.0");
    const release = commit("chore(release): 0.2.0 (#15)");
    write("depois.txt", "push seguinte\n");
    const next = commit("docs: push seguinte");

    expect(decide(root, release, { [release]: ["release/0.2.0"] })).toEqual({ action: "tag", version: "0.2.0", commit: release });
    expect(decide(root, next, { [release]: ["release/0.2.0"] })).toEqual({ action: "tag", version: "0.2.0", commit: release });
  });

  it("tags the release commit in a two-commit rebase even when the final commit only edits the text", () => {
    const { root, write, commit, cut } = repo();
    cut("0.2.0", "0.1.0");
    const release = commit("chore(release): 0.2.0");
    write("CHANGELOG.md", changelog("0.2.0", "0.1.0").replace("- item", "- item corrigido"));
    const fix = commit("docs: acerta o texto da nota");

    expect(decide(root, fix, { [release]: ["release/0.2.0"], [fix]: ["release/0.2.0"] })).toEqual({ action: "tag", version: "0.2.0", commit: release });
  });

  it("skips an existing release tag on reruns and later pushes", () => {
    const { root, git, cut, commit } = repo();
    cut("0.2.0", "0.1.0");
    const release = commit("chore(release): 0.2.0 (#15)");
    git("tag", "v0.2.0", release);

    expect(decide(root, release, { [release]: ["release/0.2.0"] })).toEqual({ action: "skip", reason: "Tag v0.2.0 already exists." });
  });

  it("rejects a commit that adds a version and deletes fragments outside a release PR", () => {
    const { root, cut, commit } = repo();
    cut("0.2.0", "0.1.0");
    const release = commit("feat: corte feito à mão");

    expect(decide(root, release, { [release]: ["feature/qualquer"] })).toMatchObject({ action: "refuse" });
    expect(decide(root, release, { [release]: ["release/0.3.0"] })).toMatchObject({ action: "refuse" });
    expect(decide(root, release)).toMatchObject({ action: "refuse" });
    expect(decide(root, release, { [release]: ["feature/qualquer"] })).toMatchObject({ reason: expect.stringContaining(`revert commit ${release}`) as string });
  });

  it("skips tagging after reverting a manually cut release", () => {
    const { root, cut, commit, git } = repo();
    cut("0.2.0", "0.1.0");
    const rogue = commit("feat: corte feito à mão");
    git("revert", "--no-edit", rogue);
    const reverted = git("rev-parse", "HEAD");

    expect(decide(root, reverted, { [rogue]: ["feature/qualquer"] })).toMatchObject({ action: "skip" });
  });

  it("skips a changelog version that consumes no fragments", () => {
    const { root, write, commit } = repo();
    write("CHANGELOG.md", changelog("0.2.0", "0.1.0"));
    const edit = commit("docs: CHANGELOG editado à mão");

    expect(decide(root, edit, { [edit]: ["release/0.2.0"] })).toMatchObject({ action: "skip", notice: true });
  });

  it("skips tagging when the changelog has no version", () => {
    const { root, git, write, commit } = repo();
    write("CHANGELOG.md", "# Changelog\n");
    commit("docs: zera");
    expect(decide(root, git("rev-parse", "HEAD"))).toMatchObject({ action: "skip" });
  });
});
