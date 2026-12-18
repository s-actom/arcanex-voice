// dono: Gonçalo Ferro
// motivo: The agent screen's Play button reads the engine voice's `sample` path (DESA-397,
//   slice 1a). A wrong path or deleted file only surfaces when someone tries to play it.
//   Every engine `sample` must point to a file under `apps/panel/public/`.
// revisar em: 2027-05-23
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, exists, fixture, isTest, listFiles, read } from "./_lib";

const ENGINES = "packages/voice-engine/src/engines";
const PUBLIC = "apps/panel/public";
const SAMPLES_DIR = "voice-samples";
/** Match the literal `sample:` object across one or more lines, without nested keys. */
const SAMPLE = /\bsample\s*:\s*(\{[^{}]*\}|[^,}\n]*)/g;
/** Cada valor de idioma dentro do objeto: `"pt-BR": "voice-samples/…"`, `en: '…'`. */
const ENTRY = /(?:"[^"]+"|'[^']+'|[A-Za-z_]\w*)\s*:\s*(?:"([^"]*)"|'([^']*)'|(\S[^,}\n]*))/g;

function check(root: string): string[] {
  const violations: string[] = [];
  for (const file of listFiles(root, ENGINES, (f) => f.endsWith(".ts") && !isTest(f))) {
    for (const match of read(root, file).matchAll(SAMPLE)) {
      const body = match[1]?.trim() ?? "";
      // Only literals can be checked here. A variable would hide the path from this test.
      if (!body.startsWith("{")) {
        violations.push(`${file}: \`sample\` must be a literal object (${body || "empty"})`);
        continue;
      }
      for (const entry of body.matchAll(ENTRY)) {
        const src = entry[1] ?? entry[2];
        if (src === undefined) {
          violations.push(`${file}: \`sample\` value must be a string literal (${entry[3]?.trim()})`);
        } else if (!src.startsWith(`${SAMPLES_DIR}/`)) {
          violations.push(`${file}: sample path outside ${PUBLIC}/${SAMPLES_DIR}/: ${src}`);
        } else if (src.split("/").includes("..") || !exists(root, path.posix.join(PUBLIC, src))) {
          violations.push(`${file}: sample file is missing under ${PUBLIC}/: ${src}`);
        }
      }
    }
  }
  return violations;
}

describe("voice-samples-exist", () => {
  it("requires every engine sample to reference an existing file", () => {
    expectClean(
      check(REPO_ROOT),
      `Save the file at ${PUBLIC}/voice-samples/<engine>/<voice>.<language>.mp3 and record its source in FONTES.md, or remove the \`sample\` path. Use a path relative to ${PUBLIC}/ starting with ${SAMPLES_DIR}/, without "..".`,
    );
  });

  it("accepts existing samples and rejects missing files, paths outside voice-samples, and nonliteral paths", () => {
    expect(check(fixture("voice-samples-exist"))).toEqual([
      `${ENGINES}/broken.ts: sample file is missing under ${PUBLIC}/: voice-samples/broken/Ana.en.mp3`,
      `${ENGINES}/broken.ts: sample path outside ${PUBLIC}/voice-samples/: ../secret.mp3`,
      `${ENGINES}/broken.ts: sample path outside ${PUBLIC}/voice-samples/: logo.mp3`,
      `${ENGINES}/broken.ts: sample file is missing under ${PUBLIC}/: voice-samples/../secret.mp3`,
      `${ENGINES}/broken.ts: \`sample\` value must be a string literal (samplePath)`,
      `${ENGINES}/broken.ts: \`sample\` must be a literal object (SAMPLES)`,
    ]);
  });

  it("rejects a previously valid sample when its file is deleted", () => {
    const root = fixture("voice-samples-exist");
    expect(check(root).filter((v) => v.includes("good.ts"))).toEqual([]);
    fs.rmSync(path.join(root, PUBLIC, "voice-samples/good/Bia.pt-BR.mp3"));
    expect(check(root).filter((v) => v.includes("good.ts"))).toEqual([`${ENGINES}/good.ts: sample file is missing under ${PUBLIC}/: voice-samples/good/Bia.pt-BR.mp3`]);
  });
});
