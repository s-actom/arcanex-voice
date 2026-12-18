// dono: Gonçalo Ferro
// motivo: The pipeline engine (R5) composes a transcriber, model and voice. The engine receives
//   components through their interfaces so an agent can use a different model or voice with no
//   engine change. During review of #566 (DESA-417), a failing control that imported a transcriber
//   directly passed every repository check. DESA-419 control S1c found the same issue one hop away:
//   a `loadBrains` import from `./load` lets the engine choose a component indirectly. This check also
//   rejects imports of the discovery modules (`load`, `brain-load`) and their package re-exports.
// revisar em: 2027-05-23
import path from "node:path";
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";

const SRC = "packages/voice-engine/src";
/** Os motores: a pasta descoberta, com o pipeline dentro desde a fatia 5b-1 (`engines/pipeline.ts`). */
const ENGINE_DIR = `${SRC}/engines`;
const PIECE_DIRS = ["transcribers", "synthesizers", "brains"];
/** Folder discovery and its index reexports would let an engine choose components indirectly. */
const DISCOVERY = new Set([`${SRC}/load`, `${SRC}/brain-load`, `${SRC}/index`, SRC]);
/** The package name without a subpath resolves to the index (`exports["."]`). */
const PACKAGE = "@deskvoice/voice-engine";
// `from "x"`, `import "x"`, `import("x")` e `require("x")`, inclusive `export … from "x"`.
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

/**
 * Return the component reached by the specifier (`brains/openai`), the discovery entry (`load`,
 * `brain-load`, `index`), or `undefined`. Allow imports of each directory’s `types` contract.
 */
function pieceOf(file: string, specifier: string): string | undefined {
  let target: string;
  if (specifier === PACKAGE || specifier === `${PACKAGE}/`) target = `${SRC}/index`;
  else if (specifier.startsWith(".")) target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
  else {
    const inside = /(?:^|\/)voice-engine\/src\/(.+)$/.exec(specifier);
    if (!inside) return undefined;
    target = `${SRC}/${inside[1]}`;
  }
  const bare = target.replace(/\/$/, "").replace(/\.[jt]s$/, "");
  if (DISCOVERY.has(bare)) return bare === SRC ? "index" : bare.slice(SRC.length + 1);
  for (const dir of PIECE_DIRS) {
    const prefix = `${SRC}/${dir}/`;
    if (!target.startsWith(prefix)) continue;
    const name = target.slice(prefix.length).replace(/\.[jt]s$/, "");
    return name === "types" ? undefined : `${dir}/${name}`;
  }
  return undefined;
}

function check(root: string): string[] {
  const files = listFiles(root, ENGINE_DIR, isSource);
  const violations: string[] = [];
  for (const file of files.filter((f) => !isTest(f))) {
    const pieces = new Set<string>();
    for (const match of read(root, file).matchAll(SPECIFIER)) {
      const piece = pieceOf(file, match[1] ?? "");
      if (piece) pieces.add(piece);
    }
    for (const piece of [...pieces].sort()) violations.push(`${file}: imports ${piece.includes("/") ? "component" : "discovery entry"} ${piece}`);
  }
  return violations;
}

describe("engines-do-not-import-pieces", () => {
  it("keeps concrete transcription, brain, and voice components out of engine imports", () => {
    expectClean(
      check(REPO_ROOT),
      "Inject components into the engine with `PipelineConnectOptions.pieces`. Engines may depend on the interfaces (`types.ts`, `brain.ts`). Leave discovery (`load`, `brain-load`) and the package index out of engine imports. The caller opening the connection chooses the components with `loadTranscribers()`, `loadBrains()`, and `loadSynthesizers()`.",
    );
  });

  it("rejects static and dynamic imports and reexports of concrete components or discovery in engines and pipeline, while allowing contracts and tests", () => {
    expect(check(fixture("engines-do-not-import-pieces"))).toEqual([
      "packages/voice-engine/src/engines/bad.ts: imports component brains/openai",
      "packages/voice-engine/src/engines/bad.ts: imports component synthesizers/elevenlabs",
      "packages/voice-engine/src/engines/bad.ts: imports component transcribers/simulated",
      "packages/voice-engine/src/engines/hop.ts: imports discovery entry brain-load",
      "packages/voice-engine/src/engines/hop.ts: imports discovery entry index",
      "packages/voice-engine/src/engines/hop.ts: imports discovery entry load",
      "packages/voice-engine/src/engines/pipeline.ts: imports component brains/deepseek",
      "packages/voice-engine/src/engines/pipeline.ts: imports discovery entry index",
      "packages/voice-engine/src/engines/pipeline.ts: imports discovery entry load",
      "packages/voice-engine/src/engines/sneaky.ts: imports component synthesizers/simulated",
    ]);
  });
});
