/**
 * Release CLI for validating fragments, assembling notes, and selecting a tag target.
 * Run release:check to validate the current fragments, or cut --date YYYY-MM-DD to
 * assemble the changelog and consume fragments. The release workflow creates the tag
 * after the release PR merges.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { applyToChangelog, assembleSection, extractSection, latestVersion } from "./release/assemble";
import { type Fragment, parseFragment } from "./release/fragment";
import { decideTag, gitHistory } from "./release/tag-target";
import { computeBump, nextVersion, requiresOperatorAction } from "./release/version";

const ROOT = path.resolve(import.meta.dirname, "..");
const FRAGMENTS_DIR = path.join(ROOT, ".changes");
const CHANGELOG = path.join(ROOT, "CHANGELOG.md");
/** Start independent releases above the inherited 0.59.0 compatibility floor. */
const INITIAL_VERSION = "0.59.0";

const print = (line: string): void => void process.stdout.write(`${line}\n`);

function readFragments(): Fragment[] {
  const files = fs.existsSync(FRAGMENTS_DIR) ? fs.readdirSync(FRAGMENTS_DIR).filter((name) => name.endsWith(".md") && name !== "README.md").sort() : [];
  const problems: string[] = [];
  const fragments: Fragment[] = [];
  for (const file of files) {
    try {
      fragments.push(parseFragment(file, fs.readFileSync(path.join(FRAGMENTS_DIR, file), "utf8")));
    } catch (error) {
      problems.push(`  .changes/${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (problems.length > 0) throw new Error(`Invalid release fragment(s):\n${problems.join("\n")}\nSee .changes/README.md for the format.`);
  return fragments;
}

const readChangelog = (): string => (fs.existsSync(CHANGELOG) ? fs.readFileSync(CHANGELOG, "utf8") : "");

/** Use the local date of the release runner before an explicit override. */
function localDate(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function plan(fragments: Fragment[], major: boolean): string {
  const previousRelease = latestVersion(readChangelog());
  const base = previousRelease ?? INITIAL_VERSION;
  const bump = computeBump(fragments.map((fragment) => fragment.impact), major || previousRelease === null);
  const version = nextVersion(base, bump);
  print(`${base} + ${bump} = ${version} (${fragments.length} fragment(s))`);
  for (const fragment of fragments) print(`  ${fragment.impact.padEnd(16)} ${fragment.section.padEnd(8)} ${fragment.title}`);
  print(`operator action required: ${requiresOperatorAction(fragments) ? "yes" : "no"}`);
  return version;
}

/** Same-repository PR head branches associated with the commit, read through GitHub in CI. */
function pullRequestBranches(commit: string): string[] {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error("GITHUB_REPOSITORY is unset. Run the commit-origin check in CI.");
  const jq = "[.[] | select(.head.repo.full_name == env.GITHUB_REPOSITORY) | .head.ref] | .[]";
  return execFileSync("gh", ["api", `repos/${repository}/commits/${commit}/pulls`, "--jq", jq], { encoding: "utf8" }).split("\n").filter(Boolean);
}

function main(argv: string[]): number {
  const [command, ...args] = argv;
  const major = args.includes("--major");
  const dateAt = args.indexOf("--date");
  const date = dateAt === -1 ? localDate() : (args[dateAt + 1] ?? "");

  switch (command) {
    case "check": {
      const fragments = readFragments();
      if (fragments.length === 0) print("No fragments in .changes/ to validate or release.");
      else plan(fragments, major);
      return 0;
    }
    case "cut": {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("`--date` expects YYYY-MM-DD");
      const fragments = readFragments();
      const version = plan(fragments, major);
      fs.writeFileSync(CHANGELOG, applyToChangelog(readChangelog(), assembleSection(fragments, version, date)));
      for (const fragment of fragments) fs.rmSync(path.join(FRAGMENTS_DIR, fragment.file));
      print(`Updated CHANGELOG.md and consumed ${fragments.length} fragment(s). Tag v${version} is created when the release PR merges.`);
      return 0;
    }
    case "current": {
      const version = latestVersion(readChangelog());
      if (!version) throw new Error("CHANGELOG.md has no releases yet");
      print(version);
      return 0;
    }
    case "notes": {
      const notes = extractSection(readChangelog(), args[0] ?? "");
      if (notes === null) throw new Error(`CHANGELOG.md does not contain version \`${args[0] ?? ""}\``);
      print(notes);
      return 0;
    }
    case "tag-target": {
      // Write version= and commit= to GITHUB_OUTPUT only when a tag is needed.
      const decision = decideTag(gitHistory(ROOT, pullRequestBranches), args[0] ?? "HEAD");
      // The runner reads ::error:: and ::notice:: annotations from stdout.
      if (decision.action === "refuse") {
        print(`::error::${decision.reason}`);
        return 1;
      }
      if (decision.action === "skip") print(decision.notice ? `::notice::${decision.reason}` : decision.reason);
      else print(`version=${decision.version}\ncommit=${decision.commit}`);
      return 0;
    }
    default:
      process.stderr.write("Usage: tsx scripts/release.ts check | cut [--major] [--date YYYY-MM-DD] | current | notes <X.Y.Z> | tag-target <sha>\n");
      return 2;
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
