// dono: Gonçalo Ferro
// motivo: Translated READMEs fell 15 table rows behind the main README. This check compares
//   headings, tables, and table row counts. Reviewers check the accuracy of translations.
// revisar em: 2027-05-21
import path from "node:path";
import { describe, it, expect } from "vitest";
import { REPO_ROOT, exists, expectClean, fixture, read } from "./_lib";

const SOURCE = "README.md";
const TRANSLATIONS = ["README.en.md", "README.es.md", "README.pt-BR.md"];

interface Section {
  /** Heading text without Markdown markers. Section zero contains the preamble. */
  title: string;
  level: number;
  /** Row count for each table in the section, in order. */
  tables: number[];
}

/** Split Markdown at headings outside fenced code blocks. */
function shape(text: string): Section[] {
  const sections: Section[] = [{ title: "(preamble)", level: 0, tables: [] }];
  let inCode = false;
  let inTable = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) {
      inCode = !inCode;
      inTable = false;
      continue;
    }
    if (inCode) continue;
    const heading = /^(#{1,6}) (.*)$/.exec(line);
    const current = sections[sections.length - 1]!;
    if (heading) {
      sections.push({ title: heading[2]!.trim(), level: heading[1]!.length, tables: [] });
      inTable = false;
    } else if (line.startsWith("|")) {
      if (!inTable) current.tables.push(0);
      current.tables[current.tables.length - 1]! += 1;
      inTable = true;
    } else {
      inTable = false;
    }
  }
  return sections;
}

function check(root: string, translations: readonly string[] = TRANSLATIONS): string[] {
  if (!exists(root, SOURCE)) return [`${SOURCE}: file is missing`];
  const source = shape(read(root, SOURCE));
  const violations: string[] = [];
  for (const file of translations) {
    if (!exists(root, file)) {
      violations.push(`${file}: file is missing`);
      continue;
    }
    const translated = shape(read(root, file));
    // Exclude the preamble from the heading count.
    if (translated.length !== source.length) {
      violations.push(`${file}: ${translated.length - 1} headings, expected ${source.length - 1} from ${SOURCE}`);
      continue;
    }
    translated.forEach((section, index) => {
      const original = source[index]!;
      const where = `${file}: section ${index} "${section.title}" ≠ "${original.title}"`;
      if (section.level !== original.level) {
        violations.push(`${where}: heading level ${section.level}, expected ${original.level}`);
      }
      if (section.tables.length !== original.tables.length) {
        violations.push(`${where}: ${section.tables.length} tables, expected ${original.tables.length}`);
        return;
      }
      section.tables.forEach((rows, table) => {
        const expected = original.tables[table]!;
        if (rows !== expected) violations.push(`${where}: table ${table + 1} has ${rows} rows, expected ${expected}`);
      });
    });
  }
  return violations;
}

describe("readmes-have-the-same-shape", () => {
  const fixtureTranslations = ["README.en.md", "README.es.md"];

  it("keeps English, Brazilian Portuguese, and Spanish READMEs structurally in sync", () => {
    expectClean(
      check(REPO_ROOT),
      "Update the language-specific READMEs at the corresponding positions in the same pull request.",
    );
  });

  it("accepts different text and ignores heading and table markers in code blocks", () => {
    expect(check(path.join(fixture("readmes-have-the-same-shape"), "passa"), fixtureTranslations)).toEqual([]);
  });

  it("reports mismatched heading levels, table counts, and row counts", () => {
    expect(check(path.join(fixture("readmes-have-the-same-shape"), "reprova"), fixtureTranslations)).toEqual([
      'README.en.md: section 2 "Install" ≠ "Instalar": heading level 3, expected 2',
      'README.en.md: section 3 "What it does today" ≠ "O que ele faz hoje": table 1 has 3 rows, expected 4',
      'README.es.md: section 3 "Lo que hace hoy" ≠ "O que ele faz hoje": 1 tables, expected 2',
    ]);
  });

  it("reports missing headings and missing required language files", () => {
    expect(check(path.join(fixture("readmes-have-the-same-shape"), "faltam-titulos"))).toEqual([
      "README.en.md: 2 headings, expected 3 from README.md",
      "README.es.md: file is missing",
      "README.pt-BR.md: file is missing",
    ]);
  });
});
