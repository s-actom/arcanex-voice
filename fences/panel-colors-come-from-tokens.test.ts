// dono: Gonçalo Ferro
// motivo: Literal screen colors bypass `apps/panel/src/design/tokens.css`, which defines
//   both themes. The WhatsApp QR code acquired a literal `#fff` in #25 (November 12 measurement,
//   items 4.2 and 4.3). Put new colors in tokens and reference the token from the screen.
// revisar em: 2027-05-12
// This check scans only .ts and .tsx. Review CSS outside tokens.css and named colors such as `white` separately.
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, listFiles, read } from "./_lib";

// Match `#` followed by exactly 3, 4, 6, or 8 hex digits as a whole word, or match a color
// function.
const LITERAL_COLOR = /(?<![\w&])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|hwb|oklch|oklab)\(/i;
// A comment may mention a PR number like `#25` without specifying a color.
const COMMENT = /^\s*(?:\/\/|\/\*|\*|\{\/\*)/;

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of listFiles(root, "apps/panel/src", (f) => /\.tsx?$/.test(f))) {
    read(root, file)
      .split("\n")
      .forEach((line, index) => {
        if (!COMMENT.test(line) && LITERAL_COLOR.test(line)) violations.push(`${file}:${index + 1}: cor literal`);
      });
  }
  return violations;
}

describe("panel-colors-come-from-tokens", () => {
  it("requires dashboard color tokens", () => {
    expectClean(
      check(REPO_ROOT),
      "Define `--dv-<name>` in apps/panel/src/design/tokens.css with `light-dark()` (repeat the value for a fixed color). Expose it as `--color-<name>` in globals.css, then use `bg-<name>` or `text-<name>` in the panel. See docs/design/direcao-do-painel.md.",
    );
  });

  it("rejects hex, rgb, hsl, and oklch colors and ignores anchors, entities, and comments", () => {
    expect(check(fixture("panel-colors-come-from-tokens"))).toEqual([
      "apps/panel/src/ui/qr.tsx:4: cor literal",
      "apps/panel/src/ui/qr.tsx:5: cor literal",
      "apps/panel/src/ui/qr.tsx:6: cor literal",
      "apps/panel/src/ui/qr.tsx:7: cor literal",
      "apps/panel/src/ui/qr.tsx:8: cor literal",
    ]);
  });
});
