/**
 * Synchronize Claude Code skill copies from the source in `.agents/skills/`.
 * Copies support Windows checkouts and ZIP downloads. Pass --check to list differences.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SOURCE = ".agents/skills";
const MIRROR = ".claude/skills";

function directories(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

export function listSkills(root: string): string[] {
  return directories(path.join(root, SOURCE));
}

/** Return the differences between the source and mirror. */
export function mirrorDifferences(root: string): string[] {
  const differences: string[] = [];
  const skills = listSkills(root);
  for (const skill of skills) {
    const source = path.join(root, SOURCE, skill);
    const mirror = path.join(root, MIRROR, skill);
    const sourceFiles = filesUnder(source);
    for (const file of sourceFiles) {
      if (!fs.existsSync(path.join(mirror, file))) differences.push(`${MIRROR}/${skill}/${file}: missing from the mirror`);
      else if (!fs.readFileSync(path.join(source, file)).equals(fs.readFileSync(path.join(mirror, file)))) differences.push(`${MIRROR}/${skill}/${file}: differs from the source`);
    }
    for (const file of filesUnder(mirror).filter((name) => !sourceFiles.includes(name))) {
      differences.push(`${MIRROR}/${skill}/${file}: mirror contains a file absent from the source`);
    }
  }
  // Only check project-owned names because users may install their own skills in the mirror.
  for (const skill of directories(path.join(root, MIRROR)).filter((name) => name.startsWith("deskvoice-") && !skills.includes(name))) {
    differences.push(`${MIRROR}/${skill}: mirror contains a skill with no source in ${SOURCE}`);
  }
  return differences;
}

export function syncSkills(root: string): void {
  const skills = listSkills(root);
  for (const skill of skills) {
    const mirror = path.join(root, MIRROR, skill);
    fs.rmSync(mirror, { recursive: true, force: true });
    fs.cpSync(path.join(root, SOURCE, skill), mirror, { recursive: true });
  }
  for (const skill of directories(path.join(root, MIRROR)).filter((name) => name.startsWith("deskvoice-") && !skills.includes(name))) {
    fs.rmSync(path.join(root, MIRROR, skill), { recursive: true, force: true });
  }
}

function main(): number {
  const root = path.resolve(import.meta.dirname, "..");
  if (listSkills(root).length === 0) {
    process.stderr.write(`No skills found in ${SOURCE}.\n`);
    return 2;
  }
  const before = mirrorDifferences(root);
  if (process.argv.includes("--check")) {
    process.stdout.write(before.length === 0 ? "Skill mirrors match their sources.\n" : `${before.join("\n")}\nRun pnpm skills:sync.\n`);
    return before.length === 0 ? 0 : 1;
  }
  syncSkills(root);
  process.stdout.write(`Synchronized ${listSkills(root).length} skills in ${MIRROR} (${before.length} differences resolved).\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
