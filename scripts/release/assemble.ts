/** Assemble changelog sections from fragments and an explicit release date. */
import type { Fragment, Section } from "./fragment";

export const ATTENTION_TITLE = "### Action required";

const SECTION_TITLES: Record<Section, string> = {
  added: "### Added",
  changed: "### Changed",
  fixed: "### Fixed",
};

const VERSION_HEADING = /^## \[(\d+\.\d+\.\d+)\]/;
const EMPTY_CHANGELOG = "# Changelog\n\nArcanex Voice release notes for installation operators.\nGenerated from `.changes/`. Edit the fragments to update future release notes.\n";

/** Indent continuation lines so they stay inside the Markdown list item. */
function item(title: string, text: string): string {
  const [first = "", ...others] = text.split("\n");
  return [`- **${title}** ${first}`.trimEnd(), ...others.map((line) => (line.trim() ? `  ${line}` : ""))].join("\n");
}

export function assembleSection(fragments: readonly Fragment[], version: string, date: string): string {
  if (fragments.length === 0) throw new Error("no fragments to assemble into a release section");
  const ordered = [...fragments].sort((a, b) => a.file.localeCompare(b.file));
  const parts = [`## [${version}] - ${date}`];

  // Group required actions at the top so operators see them before updating.
  const withAttention = ordered.filter((fragment) => fragment.attention);
  if (withAttention.length > 0) {
    parts.push(ATTENTION_TITLE, withAttention.map((fragment) => item(fragment.title, fragment.attention ?? "")).join("\n"));
  }
  for (const section of Object.keys(SECTION_TITLES) as Section[]) {
    const inSection = ordered.filter((fragment) => fragment.section === section);
    if (inSection.length > 0) parts.push(SECTION_TITLES[section], inSection.map((fragment) => item(fragment.title, fragment.body)).join("\n"));
  }
  return parts.join("\n\n");
}

/** Latest changelog version, or null when no version exists. */
export function latestVersion(changelog: string): string | null {
  for (const line of changelog.split("\n")) {
    const version = VERSION_HEADING.exec(line)?.[1];
    if (version) return version;
  }
  return null;
}

/** Insert the new section above the previous release or after the initial header. */
export function applyToChangelog(changelog: string, section: string): string {
  const lines = (changelog.trim() ? changelog : EMPTY_CHANGELOG).trimEnd().split("\n");
  const at = lines.findIndex((line) => VERSION_HEADING.test(line));
  const head = (at === -1 ? lines : lines.slice(0, at)).join("\n").trimEnd();
  const tail = at === -1 ? "" : `\n\n${lines.slice(at).join("\n")}`;
  return `${head}\n\n${section}${tail}\n`;
}

/** Return the body of the selected changelog section for the GitHub release. */
export function extractSection(changelog: string, version: string): string | null {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => VERSION_HEADING.exec(line)?.[1] === version);
  if (start === -1) return null;
  const length = lines.slice(start + 1).findIndex((line) => VERSION_HEADING.test(line));
  return lines.slice(start + 1, length === -1 ? undefined : start + 1 + length).join("\n").trim();
}
