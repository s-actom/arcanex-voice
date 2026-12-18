// dono: Gonçalo Ferro
// motivo: When a panel section moves, the old screen keeps its relocation notice for one
//   release (settings consolidation, part 7, #520). A reviewer requested a check tied to that
//   release so the notice does not remain indefinitely.
// revisar em: 2027-05-23
//
// Find the fragment title in CHANGELOG.md, where the release writes it as `- **<título>** …` under
// `## [X.Y.Z]`. Fail if a newer release exists and the notice key remains in panel code. The next
// `chore(release): …` PR writes the newer section, so remove the notice before that cut. The check
// reads the tree without `git log` or tags and supports shallow CI checkouts. It misses notices
// reintroduced under another key and fragment titles edited directly in CHANGELOG.
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, isTest, listFiles, read, readReleaseHistory } from "./_lib";

/**
 * For each moved-feature notice, track the fragment title that published it and the dictionary keys
 * displaying it.
 */
const MOVED_NOTICES = [
  {
    title: 'A ligação pelo WhatsApp passa para a tela "Linha telefônica", e o aviso de gravação para "Privacidade e dados"',
    keys: ["movedWhatsAppCalls", "movedRecordingNotice"],
  },
] as const;

const VERSION_HEADING = /^## \[(\d+\.\d+\.\d+)\]/;

/** Read releases from CHANGELOG newest first and record the release for each item title. */
function releases(changelog: string): { versions: string[]; titleVersion: Map<string, string> } {
  const versions: string[] = [];
  const titleVersion = new Map<string, string>();
  for (const line of changelog.split("\n")) {
    const heading = VERSION_HEADING.exec(line);
    if (heading?.[1]) {
      versions.push(heading[1]);
      continue;
    }
    const title = /^- \*\*(.+?)\*\*(?:\s|$)/.exec(line)?.[1];
    const current = versions.at(-1);
    if (current && title && !titleVersion.has(title)) titleVersion.set(title, current);
  }
  return { versions, titleVersion };
}

function check(root: string): string[] {
  const { versions, titleVersion } = releases(readReleaseHistory(root));
  const newest = versions[0];
  const sources = listFiles(root, "apps/panel/src", (f) => isSource(f) && !isTest(f));
  const violations: string[] = [];
  for (const moved of MOVED_NOTICES) {
    const shipped = titleVersion.get(moved.title);
    if (!shipped || shipped === newest) continue; // The notice is still pending or belongs to the newest release.
    for (const file of sources) {
      const text = read(root, file);
      for (const key of moved.keys) {
        if (new RegExp(`\\b${key}\\b`).test(text)) {
          violations.push(`${file}: "${key}" is a moved notice from ${shipped}. Remove it for ${newest}.`);
        }
      }
    }
  }
  return violations;
}

describe("moved-notice-leaves-after-one-version", () => {
  it('keeps a moved notice only in its original release', () => {
    expectClean(
      check(REPO_ROOT),
      'Keep the moved notice on the old page for one release. Remove its key, page use, browser test, and MOVED_NOTICES entry before cutting the next release.',
    );
  });

  it("rejects the part 7 notice after a newer release and accepts it before and during its original release", () => {
    const root = fixture("moved-notice-leaves-after-one-version");
    expect(check(root)).toEqual([
      'apps/panel/src/app/settings/calls/page.tsx: "movedRecordingNotice" is a moved notice from 0.45.1. Remove it for 0.45.2.',
      'apps/panel/src/i18n/pt-BR/settings.ts: "movedWhatsAppCalls" is a moved notice from 0.45.1. Remove it for 0.45.2.',
      'apps/panel/src/i18n/pt-BR/settings.ts: "movedRecordingNotice" is a moved notice from 0.45.1. Remove it for 0.45.2.',
    ]);

    const changelog = path.join(root, "CHANGELOG.md");
    const full = fs.readFileSync(changelog, "utf8");
    // 0.45.1 is still the newest release carrying the notice.
    fs.writeFileSync(changelog, full.replace(/## \[0\.45\.2\][\s\S]*?(?=## \[0\.45\.1\])/, ""));
    expect(check(root)).toEqual([]);
    // The fragment has not appeared in a release yet.
    fs.writeFileSync(changelog, full.replace(/- \*\*A ligação pelo WhatsApp passa[^\n]*\n/, ""));
    expect(check(root)).toEqual([]);
  });
});
