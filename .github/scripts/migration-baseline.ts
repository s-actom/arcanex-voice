import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// DeskVoice v0.59.0 is the last inherited release. The independent repository starts without its tags.
const BOOTSTRAP_COMMIT = "70f42276f4836307f91e0795d8bbb8e71cec0a62";
const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

export function latestReleaseTag(tags: string[]): string | null {
  let best: { tag: string; parts: number[] } | null = null;
  for (const raw of tags) {
    const tag = raw.trim();
    const match = tag.match(RELEASE_TAG);
    if (!match) continue;
    const parts = match.slice(1).map(Number);
    if (!best || compareParts(parts, best.parts) > 0) best = { tag, parts };
  }
  return best?.tag ?? null;
}

function compareParts(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function migrationBaseline(root: string, bootstrapCommit = BOOTSTRAP_COMMIT): { ref: string; label: string } | null {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const tag = latestReleaseTag(git("tag", "--list", "v*").split("\n"));
  if (tag) return { ref: `refs/tags/${tag}`, label: tag };

  if (git("rev-parse", "--is-shallow-repository").trim() === "true") return null;
  const history = git("rev-list", "--first-parent", "HEAD").trim().split("\n");
  return history.includes(bootstrapCommit) ? { ref: bootstrapCommit, label: bootstrapCommit } : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const baseline = migrationBaseline(process.cwd());
  if (baseline) {
    process.stdout.write(`${baseline.ref}\n`);
  } else {
    process.stderr.write("No stable release tag or bootstrap commit found. Check out the full history and tags.\n");
    process.exitCode = 1;
  }
}
