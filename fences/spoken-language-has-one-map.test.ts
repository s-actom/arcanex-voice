// dono: Gonçalo Ferro
// motivo: Voicemail notices, agent handoff greetings and scheduling prompts each copied a
//   three-value language map with a manual pt-BR fallback. This caused an agent configured for
//   `en-US` to use Portuguese during handoffs and scheduling (#348).
// revisar em: 2027-05-16
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, exists, fixture, isSource, isTest, listFiles, read } from "./_lib";

/** The sole source of supported speech languages and the product default. */
const NORMALIZER = "packages/core/src/spoken-language.ts";
/** The three callers that choose a language for fixed spoken audio. */
const CALL_SITES = ["packages/core/src/voicemail.ts", "packages/tools/src/agenda-speech.ts", "apps/voice/src/call-session.ts"];
/**
 * Apply to code that produces speech. The panel’s `apps/panel/src/i18n/locales.ts` describes
 * interface dictionary languages and is outside this check.
 */
const SOURCES = ["packages", "apps/voice/src"];
/** Match a one-line literal list of the three languages in any order and with any spacing. */
const LIST = /\[[^\]\n]{0,120}\]/;
/**
 * Detect handwritten fallbacks such as `x ? y : "pt-BR"`, `x ?? "pt-BR"`, or an indexed object
 * serving the same purpose.
 */
const OWN_FALLBACK = /(?:\?[^\n]*?:|\?\?)\s*["'](?:pt-BR|en|es)["']/;

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of SOURCES.flatMap((dir) => listFiles(root, dir, (f) => isSource(f) && !isTest(f)))) {
    const text = read(root, file);
    if (file !== NORMALIZER) {
      for (const match of text.matchAll(new RegExp(LIST, "g"))) {
        const list = match[0];
        if (!["pt-BR", "en", "es"].every((tag) => list.includes(`"${tag}"`) || list.includes(`'${tag}'`))) continue;
        violations.push(`${file}: duplicates the spoken-language map. Use \`spokenLanguageOf\` from \`@deskvoice/core\`.`);
        break;
      }
    }
    for (const line of text.split("\n")) {
      if (OWN_FALLBACK.test(line)) violations.push(`${file}: uses a hardcoded spoken-language fallback; use \`spokenLanguageOf\``);
    }
  }
  // Each caller must use the language normalizer. Replacing it with a new map can miss the earlier
  // checks for literal lists and fallbacks, so test for the normalizer explicitly.
  for (const file of CALL_SITES) {
    if (!exists(root, file)) violations.push(`${file}: file is missing`);
    else if (!read(root, file).includes("spokenLanguageOf(")) violations.push(`${file}: selects a spoken language without \`spokenLanguageOf\``);
  }
  return violations;
}

describe("spoken-language-has-one-map", () => {
  it("uses the normalizer as the only spoken-language map", () => {
    expectClean(
      check(REPO_ROOT),
      "Choose the language of fixed speech with `spokenLanguageOf(stored)` from `@deskvoice/core`. It accepts `xx-YY` and `xx`, selects an available speech language, and falls back to the product default without throwing. Reuse this helper to keep the mapping and fallback in one place.",
    );
  });

  it("rejects duplicate language lists, separate fallbacks, and callers that skip normalization", () => {
    expect(check(fixture("spoken-language-has-one-map"))).toEqual([
      "packages/tools/src/agenda-speech.ts: duplicates the spoken-language map. Use `spokenLanguageOf` from `@deskvoice/core`.",
      "packages/tools/src/agenda-speech.ts: uses a hardcoded spoken-language fallback; use `spokenLanguageOf`",
      "apps/voice/src/call-session.ts: uses a hardcoded spoken-language fallback; use `spokenLanguageOf`",
      "packages/tools/src/agenda-speech.ts: selects a spoken language without `spokenLanguageOf`",
      "apps/voice/src/call-session.ts: selects a spoken language without `spokenLanguageOf`",
    ]);
  });
});
