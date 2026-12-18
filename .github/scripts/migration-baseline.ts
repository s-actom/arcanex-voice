import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// SHA-256 of the sorted migration checksums from ARCANEX Voice v0.59.0 (70f42276f4836307f91e0795d8bbb8e71cec0a62).
const MANIFEST = ".github/scripts/deskvoice-v0.59.0.sha256";
const MANIFEST_SHA256 = "c40dd267fdf9222a2ecbba7703de1c75bd82784ca9325cd44deb5294faf70a7f";
// Arcanex Voice releases start at v1.0.0. Ignore inherited v0 tags and prereleases.
const RELEASE_TAG = /^v([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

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

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function migrationBaseline(root: string, destination?: string): { label: string; files: string[] } {
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  if (git("rev-parse", "--is-shallow-repository").toString().trim() !== "false") {
    throw new Error("Migration checks require full history and tags (fetch-depth: 0).");
  }
  for (const dir of [".github", ".github/scripts", "db", "db/migrations"]) {
    if (!lstatSync(path.join(root, dir)).isDirectory()) throw new Error(`Expected a directory: ${dir}`);
  }
  const read = (file: string) => {
    const full = path.join(root, file);
    if (!lstatSync(full).isFile()) throw new Error(`Expected a regular file: ${file}`);
    return readFileSync(full);
  };
  const manifest = read(MANIFEST);
  if (sha256(manifest) !== MANIFEST_SHA256) throw new Error(`Invalid ARCANEX Voice migration manifest: ${MANIFEST}`);
  const published = new Map<string, Buffer>();
  for (const line of manifest.toString().trimEnd().split("\n")) {
    const [hash, name] = line.split("  ");
    const file = `db/migrations/${name}`;
    const bytes = read(file);
    if (sha256(bytes) !== hash) throw new Error(`Published migration changed: ${file}`);
    published.set(file, bytes);
  }

  const tag = latestReleaseTag(git("tag", "--list", "v*").toString().split("\n"));
  if (tag) {
    const commit = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`).toString().trim();
    git("merge-base", "--is-ancestor", commit, "HEAD");
    const entries = git("ls-tree", "-r", commit, "--", "db/migrations/").toString().trimEnd().split("\n");
    const missing = new Set(published.keys());
    const objects: string[] = [];
    const expected: Buffer[] = [];
    for (const entry of entries) {
      const match = entry.match(/^100644 blob ([0-9a-f]+)\t(db\/migrations\/\d{8}T\d{6}_[a-z0-9_]+\.sql)$/);
      if (!match) throw new Error(`Invalid migration entry in ${tag}`);
      const file = match[2]!;
      const bytes = published.get(file) ?? read(file);
      const oid = match[1]!;
      objects.push(oid);
      expected.push(Buffer.from(`${oid} blob ${bytes.length}\n`), bytes, Buffer.from("\n"));
      missing.delete(file);
      published.set(file, bytes);
    }
    if (missing.size) throw new Error(`${tag} omits inherited migrations.`);
    // Compare Git's length-delimited blobs in one process, including every byte and final newline.
    const snapshot = Buffer.concat(expected);
    const blobs = execFileSync("git", ["--no-replace-objects", "cat-file", "--batch"], {
      cwd: root, input: objects.join("\n") + "\n", maxBuffer: snapshot.length + 1024,
    });
    if (!snapshot.equals(blobs)) throw new Error(`Published migration changed: compare db/migrations with ${tag}.`);
  }

  if (destination !== undefined) {
    mkdirSync(destination);
    for (const [file, bytes] of published) writeFileSync(path.join(destination, path.basename(file)), bytes, { flag: "wx" });
  }
  return { label: tag ?? "ARCANEX Voice v0.59.0", files: [...published.keys()] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const destination = process.argv[2];
  if (!destination) throw new Error("Supply a new directory for the released migrations.");
  process.stdout.write(`${migrationBaseline(process.cwd(), destination).label}\n`);
}
