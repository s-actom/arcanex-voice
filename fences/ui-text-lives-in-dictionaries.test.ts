// dono: Gonçalo Ferro
// motivo: hardcoded component text bypasses the selected dashboard language.
// revisar em: 2027-05-10
import ts from "typescript";
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, listFiles, read } from "./_lib";

const TEXT_ATTRIBUTES = new Set(["placeholder", "title", "alt", "aria-label", "aria-description", "aria-valuetext", "label"]);
const WORD = /\p{L}{2,}/u;
// The product name and protocol abbreviation are the same in every supported locale.
const ALLOWED_TEXT = new Set(["Arcanex Voice", "ARCANEX Voice", "· HTTP"]);

function check(root: string): string[] {
  const violations: string[] = [];
  const files = listFiles(root, "apps/panel/src", (f) => f.endsWith(".tsx") && !f.includes("/i18n/") && !f.endsWith(".test.tsx"));
  for (const file of files) {
    const source = ts.createSourceFile(file, read(root, file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const checkText = (value: string): void => {
      const text = value.trim().replace(/\s+/g, " ");
      if (WORD.test(text) && !ALLOWED_TEXT.has(text)) violations.push(`${file}: visible text outside a dictionary: "${text}"`);
    };
    const checkExpression = (node: ts.Expression | undefined): void => {
      if (!node) return;
      if (ts.isStringLiteralLike(node)) checkText(node.text);
      else if (ts.isTemplateExpression(node)) {
        checkText(node.head.text);
        for (const span of node.templateSpans) checkText(span.literal.text);
      }
      else if (ts.isParenthesizedExpression(node)) checkExpression(node.expression);
      else if (ts.isConditionalExpression(node)) {
        checkExpression(node.whenTrue);
        checkExpression(node.whenFalse);
      }
    };
    const visit = (node: ts.Node): void => {
      if (ts.isJsxText(node)) checkText(node.text);
      if (ts.isJsxExpression(node) && (!ts.isJsxAttribute(node.parent) || TEXT_ATTRIBUTES.has(node.parent.name.getText(source)))) {
        checkExpression(node.expression);
      }
      if (ts.isJsxAttribute(node) && TEXT_ATTRIBUTES.has(node.name.getText(source)) && node.initializer && ts.isStringLiteral(node.initializer)) {
        checkText(node.initializer.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

describe("ui-text-lives-in-dictionaries", () => {
  it("keeps visible JSX text in dictionaries", () => {
    expectClean(
      check(REPO_ROOT),
      "Add the message to apps/panel/src/i18n/en/<feature>.ts and translate it in pt-BR and es. Use the dictionary key in the component.",
    );
  });

  it("flags inline text and literal attributes, allowing dictionary keys and the product name", () => {
    expect(check(fixture("ui-text-lives-in-dictionaries"))).toEqual([
      'apps/panel/src/app/calls/page.tsx: visible text outside a dictionary: "Live calls"',
      'apps/panel/src/app/calls/page.tsx: visible text outside a dictionary: "em andamento"',
      'apps/panel/src/app/calls/page.tsx: visible text outside a dictionary: "Buscar por número"',
      'apps/panel/src/app/calls/page.tsx: visible text outside a dictionary: "Llamada activa"',
      'apps/panel/src/app/calls/page.tsx: visible text outside a dictionary: "Guardar"',
      'apps/panel/src/app/calls/page.tsx: visible text outside a dictionary: "Novas chamadas:"',
    ]);
  });
});
