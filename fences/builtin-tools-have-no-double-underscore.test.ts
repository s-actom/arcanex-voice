// dono: Gonçalo Ferro
// motivo: An MCP server exposes tools to the engine as `<slug>__<nome>`. A built-in tool that
//   uses `__` could collide with a registered server's tool and leave the model unable to choose.
//   Limit: the check requires a literal `name: "…"` so it can inspect every tool name.
// revisar em: 2027-05-23
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";

const TOOLS_DIR = "packages/tools/src/tools";
const LITERAL_NAME = /^\s+name:\s*"([^"]*)"/gm;
// `name: z.string()` is an input schema field. The tool’s name is a separate property.
const COMPUTED_NAME = /^\s+name:\s*(?!"|z\.)\S/m;

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of listFiles(root, TOOLS_DIR, (f) => isSource(f) && !isTest(f) && !f.endsWith(".d.ts"))) {
    const source = read(root, file);
    const names = [...source.matchAll(LITERAL_NAME)].map((match) => match[1] ?? "");
    if (names.length === 0 || COMPUTED_NAME.test(source)) violations.push(`${file}: tool name must be a literal string`);
    for (const name of names.filter((item) => item.includes("__"))) violations.push(`${file}: name contains \`__\` (${name})`);
  }
  return violations;
}

describe("builtin-tools-have-no-double-underscore", () => {
  it("rejects tool names with a double underscore", () => {
    expectClean(
      check(REPO_ROOT),
      "`__` separates an MCP server slug from its tool name (`<slug>__<name>`). Use single underscores and a literal name for built-in tools (`name: \"my_tool\"`).",
    );
  });

  it("rejects double underscores and computed names, and accepts a single underscore", () => {
    expect(check(fixture("builtin-tools-have-no-double-underscore"))).toEqual([
      "packages/tools/src/tools/calculado.ts: tool name must be a literal string",
      "packages/tools/src/tools/erp__consultar.ts: name contains `__` (erp__consultar)",
    ]);
  });
});
