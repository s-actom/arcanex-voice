// dono: Gonçalo Ferro
// motivo: ARCANEX CRM published an installer with a merge conflict marker. Markdown, shell,
//   YAML and SQL can contain markers that a compiler never sees.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, listFiles, read } from "./_lib";

const BINARY = /\.(png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|otf|gz|zip|wav|mp3|ogg|ulaw|sln)$/i;
// Ignore `=======` on its own because it can underline a Markdown heading.
const MARKER = /^(?:<{7}|>{7}|\|{7}) /;

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of listFiles(root, ".", (f) => !BINARY.test(f))) {
    read(root, file)
      .split("\n")
      .forEach((line, index) => {
        if (MARKER.test(line)) violations.push(`${file}:${index + 1}: merge conflict marker`);
      });
  }
  return violations;
}

describe("no-conflict-markers", () => {
  it("finds no conflict markers in tracked files", () => {
    expectClean(check(REPO_ROOT), "Review both sides of the conflict, resolve it, and remove the `<<<<<<<`, `=======`, and `>>>>>>>` lines.");
  });

  it("rejects opening and closing conflict markers", () => {
    expect(check(fixture("no-conflict-markers"))).toEqual([
      "docs/merged.md:3: merge conflict marker",
      "docs/merged.md:7: merge conflict marker",
    ]);
  });
});
