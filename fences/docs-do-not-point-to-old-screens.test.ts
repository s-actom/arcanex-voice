// dono: Gonçalo Ferro
// motivo: Settings consolidation (part 8) removed the old "Configurações → Sistema" screen.
//   The notice, guide, READMEs and skill still pointed there before #518. A line-by-line search
//   missed navigation paths broken across lines.
// revisar em: 2027-05-23
import { describe, it, expect } from "vitest";
import { REPO_ROOT, UPSTREAM_CHANGELOG, expectClean, fixture, listFiles, read } from "./_lib";

/** Settings screens removed in each of the three languages, with each title split into words. */
const OLD_SCREENS = [
  ["Sistema"],
  ["System"],
  ["Chaves"],
  ["Keys"],
  ["Claves"],
  ["Versão", "e", "atualização"],
  ["Version", "and", "update"],
  ["Versión", "y", "actualización"],
];
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Entre as palavras, `\s+`: a quebra de linha do Markdown no meio do caminho continua sendo o caminho.
const OLD_PATH = new RegExp(
  `(?:Configurações|Settings|Configuración)\\s*[→›>]\\s*(?:${OLD_SCREENS.map((words) => words.map(escape).join("\\s+")).join("|")})(?![\\p{L}\\p{N}])`,
  "gu",
);

// Foundation records preserve contemporaneous interface text as evidence and are exempt from the
// navigation check. The upstream changelog is an unmodified historical record.
const isGuide = (file: string): boolean => file.endsWith(".md") && !file.startsWith("docs/fundacao/registros/") && file !== UPSTREAM_CHANGELOG;
const GUIDES = (root: string): string[] => [
  ...listFiles(root, ".", (file) => /^README[^/]*\.md$/.test(file)),
  ...listFiles(root, "docs", isGuide),
  ...listFiles(root, ".agents/skills", isGuide),
  ...listFiles(root, ".claude/skills", isGuide),
];

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of GUIDES(root)) {
    const text = read(root, file);
    for (const match of text.matchAll(OLD_PATH)) {
      const line = text.slice(0, match.index).split("\n").length;
      violations.push(`${file}:${line}: \`${match[0].replace(/\s+/g, " ")}\` is no longer a settings page`);
    }
  }
  return violations;
}

describe("docs-do-not-point-to-old-screens", () => {
  it("checks that READMEs, docs, and skills point to current settings pages", () => {
    expectClean(
      check(REPO_ROOT),
      "Use Manage installation → Update for upgrades and Settings → Artificial intelligence for engine keys.",
    );
  });

  it("rejects old settings pages across line breaks in all three languages and accepts records and current pages", () => {
    expect(check(fixture("docs-do-not-point-to-old-screens"))).toEqual([
      "README.en.md:3: `Settings → Version and update` is no longer a settings page",
      "README.md:3: `Configurações → Sistema` is no longer a settings page",
      "README.md:4: `Configurações → Chaves` is no longer a settings page",
      "docs/guia.md:3: `Configurações → Versão e atualização` is no longer a settings page",
      "docs/guia.md:6: `Configuración › Sistema` is no longer a settings page",
      ".agents/skills/exemplo/SKILL.md:4: `Settings → Keys` is no longer a settings page",
    ]);
  });
});
