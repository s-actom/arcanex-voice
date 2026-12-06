// arm-hooks.sh must install stable hooks regardless of branch. Each case copies the skill scripts
// from the worktree to a disposable Git repository and runs the script without network access.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const scripts = ".agents/skills/deskvoice-contribuir/scripts";
const legacy = `${scripts}/hooks`;
const repoRoot = resolve(__dirname, "../..");

// Ignore host and user Git configuration and use a fixed test identity.
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Teste",
  GIT_AUTHOR_EMAIL: "teste@exemplo.org",
  GIT_COMMITTER_NAME: "Teste",
  GIT_COMMITTER_EMAIL: "teste@exemplo.org",
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "arm-hooks-")));
  dirs.push(d);
  return d;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

function gitTry(cwd: string, ...args: string[]) {
  return spawnSync("git", args, { cwd, env, encoding: "utf8" });
}

function hooksPath(cwd: string): string {
  return gitTry(cwd, "config", "--get", "core.hooksPath").stdout.trim();
}

function arm(cwd: string, ...args: string[]) {
  return spawnSync("bash", [`${scripts}/arm-hooks.sh`, ...args], { cwd, env, encoding: "utf8" });
}

/** Repository with skill scripts committed on main and `origin/main` pointing at that commit. */
function repo(): string {
  const d = tmp();
  git(d, "init", "-q", "-b", "main");
  cpSync(join(repoRoot, scripts), join(d, scripts), { recursive: true });
  writeFileSync(join(d, "README.md"), "x\n");
  git(d, "add", "-A");
  git(d, "commit", "-q", "--no-verify", "-m", "base");
  git(d, "update-ref", "refs/remotes/origin/main", "HEAD");
  return d;
}

/** Troca o pre-push na main e leva `origin/main` junto (o que um `git fetch` faria). */
function newPrePushOnMain(d: string): void {
  writeFileSync(join(d, legacy, "pre-push"), "#!/usr/bin/env bash\n# novo\nexit 0\n");
  git(d, "commit", "-q", "--no-verify", "-am", "pre-push novo");
  git(d, "update-ref", "refs/remotes/origin/main", "HEAD");
}

function dest(d: string): string {
  return join(d, ".git", "deskvoice-hooks");
}

describe("arm-hooks.sh", () => {
  it("uses the main-branch hook even when the current branch changes the tracked pre-commit", () => {
    const d = repo();
    expect(arm(d).status).toBe(0);
    expect(hooksPath(d)).toBe(dest(d));

    const marker = join(tmp(), "marcador");
    git(d, "switch", "-q", "-c", "troca-hook");
    writeFileSync(join(d, legacy, "pre-commit"), `#!/usr/bin/env bash\necho rodou > '${marker}'\nexit 1\n`);
    git(d, "commit", "-q", "--no-verify", "-am", "troca o pre-commit");
    git(d, "switch", "-q", "main");
    git(d, "switch", "-q", "troca-hook");

    writeFileSync(join(d, "a.txt"), "a\n");
    git(d, "add", "a.txt");
    const ok = gitTry(d, "commit", "-q", "-m", "commit comum");
    expect(ok.status).toBe(0);
    expect(existsSync(marker)).toBe(false);

    // The main-branch pre-commit hook ran and rejects .env.
    writeFileSync(join(d, ".env"), "X=1\n");
    git(d, "add", "-f", ".env");
    const refused = gitTry(d, "commit", "-q", "-m", "com .env");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("pre-commit BLOCKED");
    expect(existsSync(marker)).toBe(false);
  });

  it("copies the main-branch pre-commit when the active branch changes it", () => {
    const d = repo();
    const marker = join(tmp(), "marcador");
    git(d, "switch", "-q", "-c", "troca-hook");
    writeFileSync(join(d, legacy, "pre-commit"), `#!/usr/bin/env bash\necho rodou > '${marker}'\nexit 1\n`);
    git(d, "commit", "-q", "--no-verify", "-am", "troca o pre-commit");
    // Include an additional uncommitted change on disk.
    writeFileSync(join(d, legacy, "pre-push"), "#!/usr/bin/env bash\n# do disco\nexit 0\n");

    expect(arm(d).status).toBe(0);
    const main = (f: string) => git(d, "show", `origin/main:${legacy}/${f}`);
    for (const f of ["pre-commit", "pre-push", "warn-identity.sh"])
      expect(readFileSync(join(dest(d), f), "utf8").trim()).toBe(main(f));

    git(d, "checkout", "-q", "--", legacy);
    writeFileSync(join(d, "a.txt"), "a\n");
    git(d, "add", "a.txt");
    expect(gitTry(d, "commit", "-q", "-m", "commit comum").status).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("prefere upstream/main a origin/main", () => {
    const d = repo();
    writeFileSync(join(d, legacy, "pre-push"), "#!/usr/bin/env bash\n# do upstream\nexit 0\n");
    git(d, "commit", "-q", "--no-verify", "-am", "pre-push do upstream");
    git(d, "update-ref", "refs/remotes/upstream/main", "HEAD");
    git(d, "reset", "-q", "--hard", "origin/main");
    expect(arm(d).status).toBe(0);
    expect(readFileSync(join(dest(d), "pre-push"), "utf8")).toContain("# do upstream");
  });

  it("refuses to proceed when neither upstream/main nor origin/main exists", () => {
    const d = repo();
    git(d, "update-ref", "-d", "refs/remotes/origin/main");
    const r = arm(d);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("git fetch");
    expect(hooksPath(d)).toBe("");
    expect(existsSync(dest(d))).toBe(false);
  });

  it("migrates the old relative core.hooksPath to the copy at an absolute path", () => {
    const d = repo();
    git(d, "config", "core.hooksPath", legacy);
    const r = arm(d);
    expect(r.status).toBe(0);
    const now = hooksPath(d);
    expect(now).toBe(dest(d));
    expect(isAbsolute(now)).toBe(true);
    for (const f of ["pre-commit", "pre-push", "warn-identity.sh"]) expect(existsSync(join(now, f))).toBe(true);
    expect(existsSync(join(now, "session.sh"))).toBe(false);
  });

  it("refreshes the copy on a subsequent run", () => {
    const d = repo();
    expect(arm(d).status).toBe(0);
    newPrePushOnMain(d);
    expect(arm(d).status).toBe(0);
    expect(readFileSync(join(dest(d), "pre-push"), "utf8")).toContain("# novo");
  });

  it("leaves an unrelated core.hooksPath intact", () => {
    const d = repo();
    git(d, "config", "core.hooksPath", "/outro/lugar");
    const r = arm(d);
    expect(r.status).toBe(2);
    expect(hooksPath(d)).toBe("/outro/lugar");
    expect(existsSync(dest(d))).toBe(false);
  });

  it("--disarm clears core.hooksPath and deletes only the copy", () => {
    const d = repo();
    expect(arm(d).status).toBe(0);
    writeFileSync(join(d, ".git", "hooks", "proprio"), "x\n");
    const r = arm(d, "--disarm");
    expect(r.status).toBe(0);
    expect(hooksPath(d)).toBe("");
    expect(existsSync(dest(d))).toBe(false);
    expect(existsSync(join(d, ".git", "hooks", "proprio"))).toBe(true);
  });

  it("--disarm also clears the old relative path", () => {
    const d = repo();
    git(d, "config", "core.hooksPath", legacy);
    expect(arm(d, "--disarm").status).toBe(0);
    expect(hooksPath(d)).toBe("");
  });

  // Git Bash `pwd` returns `/c/...` while Git stores `C:/...`. Both point to the same directory.
  // Reproduce path spelling differences with a trailing slash without Windows.
  it("recognizes equivalent paths to the same copy", () => {
    const d = repo();
    expect(arm(d).status).toBe(0);
    git(d, "config", "core.hooksPath", `${dest(d)}/`);
    newPrePushOnMain(d);
    const r = arm(d);
    expect(r.status).toBe(0);
    expect(hooksPath(d)).toBe(dest(d));
    expect(readFileSync(join(dest(d), "pre-push"), "utf8")).toContain("# novo");

    git(d, "config", "core.hooksPath", `${dest(d)}/`);
    expect(arm(d, "--disarm").status).toBe(0);
    expect(hooksPath(d)).toBe("");
    expect(existsSync(dest(d))).toBe(false);
  });

  it("shares the configured hooks with another worktree", () => {
    const d = repo();
    expect(arm(d).status).toBe(0);
    const wt = join(tmp(), "wt");
    git(d, "worktree", "add", "-q", "-b", "outro", wt);
    expect(hooksPath(wt)).toBe(dest(d));

    writeFileSync(join(wt, ".env"), "X=1\n");
    git(wt, "add", "-f", ".env");
    const refused = gitTry(wt, "commit", "-q", "-m", "com .env");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("pre-commit BLOCKED");

    // Installing hooks from the worktree uses the same directory.
    expect(arm(wt).status).toBe(0);
    expect(hooksPath(d)).toBe(dest(d));
  });
});
