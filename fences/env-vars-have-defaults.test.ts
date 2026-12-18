// dono: Gonçalo Ferro
// motivo: New features in ARCANEX CRM required hand-edited environment files, leaving existing VPS
//   installations without a working default. Connecting a trunk, for example, required editing a
//   file over SSH.
// revisar em: 2027-05-10
import { describe, it, expect } from "vitest";
import { ENV_ALLOWLIST } from "./env-allowlist";
import { REPO_ROOT, exists, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";

// Recognize `process.env.X`, `env.X`, `env["X"]`, `const { X } = process.env`, and uppercase keys
// in the `packages/core/src/config.ts` schema used by `loadConfig`. This heuristic misses dynamic
// access such as `process.env[name]`. Exclude tests because their configuration does not reach
// operator VPS installations.
const DIRECT = /\benv\s*(?:\?\.|\.|\[\s*["'])([A-Z][A-Z0-9_]+)/g;
const DESTRUCTURED = /\{([^}]*)\}\s*=\s*process\.env\b/g;
const CONFIG_FILE = "packages/core/src/config.ts";
const CONFIG_KEY = /^\s+([A-Z][A-Z0-9_]{2,})\s*:/gm;

function check(root: string, allowlist: Record<string, string>): string[] {
  const violations: string[] = [];
  const report = (file: string, name: string): void => {
    const line = `${file}: reads ${name}, which is missing from fences/env-allowlist.ts`;
    if (!(name in allowlist) && !violations.includes(line)) violations.push(line);
  };
  for (const dir of ["packages", "apps"]) {
    for (const file of listFiles(root, dir, (f) => isSource(f) && !isTest(f))) {
      const source = read(root, file);
      for (const match of source.matchAll(DIRECT)) report(file, match[1] ?? "");
      for (const match of source.matchAll(DESTRUCTURED)) {
        for (const part of (match[1] ?? "").split(",")) {
          const name = part.split(/[:=]/)[0]?.trim() ?? "";
          if (/^[A-Z][A-Z0-9_]+$/.test(name)) report(file, name);
        }
      }
    }
  }
  if (exists(root, CONFIG_FILE)) {
    for (const match of read(root, CONFIG_FILE).matchAll(CONFIG_KEY)) report(CONFIG_FILE, match[1] ?? "");
  }
  return violations;
}

describe("env-vars-have-defaults", () => {
  it("requires defaults or installer-generated values for all application environment variables", () => {
    expectClean(
      check(REPO_ROOT, ENV_ALLOWLIST),
      "Use `settings` and the panel for operator feature controls. For an infrastructure variable, provide a default in `loadConfig` or generate it in `install/install.sh`, then add it to fences/env-allowlist.ts as `default` or `generated`.",
    );
  });

  it("rejects unlisted variables across read forms, including routes under a test directory", () => {
    expect(check(fixture("env-vars-have-defaults"), { DATABASE_URL: "generated" })).toEqual([
      "apps/panel/src/app/api/v1/whatsapp/test/route.ts: reads ROUTE_IN_TEST_DIR, which is missing from fences/env-allowlist.ts",
      "apps/voice/src/feature.ts: reads NEW_FEATURE_FLAG, which is missing from fences/env-allowlist.ts",
      "apps/voice/src/feature.ts: reads BRACKET_VAR, which is missing from fences/env-allowlist.ts",
      "apps/voice/src/feature.ts: reads DESTRUCTURED_VAR, which is missing from fences/env-allowlist.ts",
      "packages/core/src/config.ts: reads SCHEMA_ONLY_VAR, which is missing from fences/env-allowlist.ts",
    ]);
  });
});
