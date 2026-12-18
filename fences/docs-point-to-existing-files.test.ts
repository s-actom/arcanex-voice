// dono: Gonçalo Ferro
// motivo: ARCANEX CRM guides and skills referred to files after they were renamed or removed,
//   leaving coding assistants with references they could no longer read.
// revisar em: 2027-05-10
import path from "node:path";
import { describe, it, expect } from "vitest";
import { REPO_ROOT, exists, expectClean, fixture, listFiles, read } from "./_lib";

const LINK = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const isMarkdown = (file: string): boolean => file.endsWith(".md");

function check(root: string): string[] {
  const violations: string[] = [];
  const files = [
    ...listFiles(root, ".", isMarkdown).filter((file) => !file.includes("/")),
    ...listFiles(root, "docs", isMarkdown),
    ...listFiles(root, ".agents", isMarkdown),
  ];
  for (const file of files) {
    // Ignore code blocks and inline code, where documents show examples rather than links.
    const prose = read(root, file).replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    for (const match of prose.matchAll(LINK)) {
      const raw = match[1] ?? "";
      if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("#")) continue;
      const target = decodeURIComponent(raw.replace(/[#?].*$/, ""));
      const resolved = target.startsWith("/") ? target.slice(1) : path.posix.join(path.posix.dirname(file), target);
      if (resolved.startsWith("..") || !exists(root, resolved)) violations.push(`${file}: link to \`${raw}\` cannot be resolved`);
    }
  }
  return violations;
}

describe("docs-point-to-existing-files", () => {
  it("checks that relative documentation links resolve", () => {
    expectClean(
      check(REPO_ROOT),
      "Fix or remove the link. Paths are relative to the file containing the link. Update links in the same change when renaming a file.",
    );
  });

  it("rejects broken links and ignores URLs, anchors, and code examples", () => {
    expect(check(fixture("docs-point-to-existing-files"))).toEqual([
      "docs/guide.md: link to `./missing.md` cannot be resolved",
      "docs/guide.md: link to `../README.md#instalar` cannot be resolved",
    ]);
  });
});
