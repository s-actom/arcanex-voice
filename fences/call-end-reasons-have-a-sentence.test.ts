// dono: Gonçalo Ferro
// motivo: every stored call refusal or end code needs a readable English timeline message.
// The scan recognizes literal codes. Codes assembled at runtime require review.
// revisar em: 2027-05-14
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";

const SOURCES = ["apps/voice/src", "packages/core/src"];
const DICTIONARY = "apps/panel/src/i18n/en/timeline.ts";
const CODE = /^[a-z]+(?:_[a-z]+)*$/;
const QUOTED = /"([a-z]+(?:_[a-z]+)+)"/g;
const WRITES = [
  /end_reason = '([a-z_]+)'/g,
  /endReason: "([a-z_]+)"/g,
  /"call_(?:ended|refused)", \{[^}]*?\breason: "([a-z_]+)"/g,
  /\.stop\("([a-z_]+)"\)/g,
];

function reasonsWritten(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const add = (code: string, file: string): void => {
    if (CODE.test(code) && !found.has(code)) found.set(code, file);
  };
  for (const dir of SOURCES) {
    for (const file of listFiles(root, dir, (f) => isSource(f) && !isTest(f) && !f.includes("/testing/"))) {
      const source = read(root, file);
      for (const pattern of WRITES) for (const match of source.matchAll(pattern)) add(match[1] ?? "", file);
      for (const call of source.matchAll(/await closeUnanswered\(([\s\S]*?)\);/g)) {
        for (const match of (call[1] ?? "").matchAll(QUOTED)) add(match[1] ?? "", file);
      }
      for (const union of source.matchAll(/type (?:OutboundRefusalCode|Refusal|EngineRefusal) = ([^;]+);/g)) {
        for (const match of (union[1] ?? "").matchAll(QUOTED)) add(match[1] ?? "", file);
      }
    }
  }
  return found;
}

function sentences(root: string): Set<string> {
  const source = read(root, DICTIONARY);
  const start = source.indexOf("\n  reasons: {");
  const block = start === -1 ? "" : source.slice(start, source.indexOf("\n  },", start));
  return new Set([...block.matchAll(/^\s+([a-z_]+):/gm)].map((match) => match[1] ?? ""));
}

function check(root: string): string[] {
  const known = sentences(root);
  return [...reasonsWritten(root)].filter(([code]) => !known.has(code)).map(([code, file]) => `${file}: reason \`${code}\` has no message in \`timeline.reasons\``);
}

describe("call-end-reasons-have-a-sentence", () => {
  it("gives each stored refusal or end reason an English timeline message", () => {
    expectClean(check(REPO_ROOT), `Add the message to \`reasons\` in ${DICTIONARY} and translate it in pt-BR and es.`);
  });

  it("flags only reasons without a timeline message", () => {
    expect(check(fixture("call-end-reasons-have-a-sentence")).sort()).toEqual([
      "apps/voice/src/a.ts: reason `line_dropped` has no message in `timeline.reasons`",
      "apps/voice/src/a.ts: reason `ring_timeout` has no message in `timeline.reasons`",
      "apps/voice/src/a.ts: reason `server_going_down` has no message in `timeline.reasons`",
      "apps/voice/src/a.ts: reason `wa_failed` has no message in `timeline.reasons`",
      "apps/voice/src/b.ts: reason `after_hours` has no message in `timeline.reasons`",
      "apps/voice/src/b.ts: reason `number_blocked` has no message in `timeline.reasons`",
      "packages/core/src/c.ts: reason `engine_gone` has no message in `timeline.reasons`",
    ]);
  });
});
