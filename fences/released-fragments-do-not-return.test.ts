// dono: Gonçalo Ferro
// motivo: A PR opened before a release can restore a fragment that the release already
//   consumed and removed. This almost happened in #511 and #538 and would have repeated the
//   entry in the next release notes.
// revisar em: 2027-05-21
//
// Match fragments by title. A release writes each item as `- **<título>** …` under `## [X.Y.Z]` in
// CHANGELOG.md and deletes the file in the same commit. A matching title under `.changes/`
// identifies a published fragment that returned. Read the tree without `git log`, including with
// `fetch-depth` 1 or without `.git`. Finding the deleted file in `chore(release): …` would require
// full history. A changed title evades detection. Both observed cases (#511 and #538) kept their
// titles because the PR changed only the body.
import { describe, it, expect } from "vitest";
import { parseFragment } from "../scripts/release/fragment";
import { REPO_ROOT, expectClean, fixture, listFiles, read, readReleaseHistory } from "./_lib";

const VERSION_HEADING = /^## \[(\d+\.\d+\.\d+)\]/;

/** Map each CHANGELOG item title to the newest version that contains it. */
function publishedTitles(changelog: string): Map<string, string> {
  const titles = new Map<string, string>();
  let version: string | null = null;
  for (const line of changelog.split("\n")) {
    const heading = VERSION_HEADING.exec(line);
    if (heading) {
      version = heading[1] ?? null;
      continue;
    }
    const title = /^- \*\*(.+?)\*\*(?:\s|$)/.exec(line)?.[1];
    // CHANGELOG is newest first so the first match is the newest release.
    if (version && title && !titles.has(title)) titles.set(title, version);
  }
  return titles;
}

function check(root: string): string[] {
  const published = publishedTitles(readReleaseHistory(root));
  const violations: string[] = [];
  for (const file of listFiles(root, ".changes", (f) => f.endsWith(".md") && f !== ".changes/README.md")) {
    let title: string;
    try {
      title = parseFragment(file, read(root, file)).title;
    } catch {
      continue; // release-fragments-are-valid handles malformed fragments.
    }
    const version = published.get(title);
    if (version) {
      violations.push(`${file}: version ${version} already published "${title}". Remove the duplicate fragment.`);
    }
  }
  return violations;
}

describe("released-fragments-do-not-return", () => {
  it("rejects previously released fragments under .changes/", () => {
    expectClean(
      check(REPO_ROOT),
      "Remove fragments already published in the current or upstream release history. Give new changes distinct titles.",
    );
  });

  it("rejects the latency fragment after 0.45.0 and the webhook timeout fragment after 0.44.0 and accepts a new fragment", () => {
    expect(check(fixture("released-fragments-do-not-return"))).toEqual([
      '.changes/latencia-por-turno.md: version 0.45.0 already published "A tela da ligação mostra quanto o agente demorou para responder". Remove the duplicate fragment.',
      '.changes/webhook-prazo.md: version 0.44.0 already published "Cada webhook permitido ganha o seu prazo de resposta, de 1 a 30 segundos". Remove the duplicate fragment.',
    ]);
  });
});
