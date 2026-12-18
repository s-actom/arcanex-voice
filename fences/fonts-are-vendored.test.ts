// dono: Gonçalo Ferro
// motivo: `next/font/google` downloads fonts during the panel image build. The build failed
//   without access to the font service (November 12 measurement, item 4.5). Fonts live under
//   `apps/panel/src/app/fonts/` and load through `next/font/local`. An external font `@import` or
//   `<link>` would move the dependency to the operator's browser.
// revisar em: 2027-05-12
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, listFiles, read } from "./_lib";

const REMOTE_FONT = /["']next\/font\/google["']|fonts\.googleapis\.com|fonts\.gstatic\.com/;

function check(root: string): string[] {
  return listFiles(root, "apps", (file) => isSource(file) || file.endsWith(".css"))
    .filter((file) => REMOTE_FONT.test(read(root, file)))
    .map((file) => `${file}: loads an external font (next/font/google or a hosted font service)`);
}

describe("fonts-are-vendored", () => {
  it("keeps font downloads out of dashboard builds", () => {
    expectClean(check(REPO_ROOT), "Commit .woff2 files and their licenses in apps/panel/src/app/fonts/ and use next/font/local.");
  });

  it("rejects next/font/google and hosted font URLs", () => {
    expect(check(fixture("fonts-are-vendored"))).toEqual([
      "apps/panel/src/app/globals.css: loads an external font (next/font/google or a hosted font service)",
      "apps/panel/src/app/layout.tsx: loads an external font (next/font/google or a hosted font service)",
    ]);
  });
});
