import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/licenses/inventory.mjs");
const BUNDLE = path.join(ROOT, "licenses/npm-resolved");
const MANIFEST = path.join(BUNDLE, "manifest.json");

// Evidence-backed host/Linux counts from the remediation audit. A change to the
// dependency graph or to the fallback bundle must update these deliberately.
const EXPECTED_COUNTS = {
  "darwin-arm64": 14,
  "linux-arm64": 17,
  "linux-x64": 17,
};
const EXPECTED_RESOLVED = 28;
const EXPECTED_UNRESOLVED = 0;

interface FallbackFile {
  path: string;
  storedAs: string;
  sourceUrl: string;
  sha256: string;
  bytes: number;
}

interface ResolvedEntry {
  name: string;
  version: string;
  declaredLicense: string;
  repository: string;
  refType: string;
  ref: string;
  commit: string;
  path: string;
  sourceUrl: string;
  retrievedAt: string;
  files: FallbackFile[];
  note: string | null;
  sourceType?: "upstream-later" | "upstream-license" | "canonical-spdx" | "canonical-spdx-conflict";
  upstreamRepository?: string | null;
  upstreamRef?: string | null;
}

interface UnresolvedEntry {
  name: string;
  version: string;
  declaredLicense: string | null;
  repository: string | null;
  ref: string | null;
  reason: string;
  evidence: string;
}

interface Manifest {
  schemaVersion: number;
  generatedAt: string;
  entries: ResolvedEntry[];
  unresolved: UnresolvedEntry[];
  coverage: {
    platforms: Record<string, string[]>;
    counts: Record<string, number>;
  };
}

const LICENSE_MARKERS: Record<string, RegExp> = {
  MIT: /Permission is hereby granted/i,
  "Apache-2.0": /Apache License/i,
  "LGPL-3.0-or-later": /LGPLv3|GNU LESSER GENERAL PUBLIC LICENSE/i,
  ISC: /Permission to use, copy, modify/i,
  "BSD-2-Clause": /Redistribution and use in source and binary forms/i,
  "CC0-1.0": /CC0 1\.0 Universal/i,
};

const keyOf = (entry: { name: string; version: string }): string => `${entry.name}@${entry.version}`;
const safeName = (name: string): string => name.replace(/\//g, "__");
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const readManifest = (): Manifest => JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest;

describe("committed npm license fallback", () => {
  it("covers every known missing package across host and Linux installs", () => {
    const manifest = readManifest();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(manifest.coverage.counts).toEqual(EXPECTED_COUNTS);
    for (const [platform, count] of Object.entries(EXPECTED_COUNTS)) {
      expect(manifest.coverage.platforms[platform], platform).toHaveLength(count);
    }

    const resolvedKeys = new Set(manifest.entries.map(keyOf));
    const unresolvedKeys = new Set(manifest.unresolved.map(keyOf));
    expect(resolvedKeys.size).toBe(manifest.entries.length);
    expect(unresolvedKeys.size).toBe(manifest.unresolved.length);
    expect(resolvedKeys.size).toBe(EXPECTED_RESOLVED);
    expect(unresolvedKeys.size).toBe(EXPECTED_UNRESOLVED);

    const coverageKeys = new Set(Object.values(manifest.coverage.platforms).flat());
    for (const key of coverageKeys) {
      const resolved = resolvedKeys.has(key);
      const unresolved = unresolvedKeys.has(key);
      expect(resolved || unresolved, `${key} is neither resolved nor explicitly unresolved`).toBe(true);
      expect(resolved && unresolved, `${key} is both resolved and unresolved`).toBe(false);
    }
    expect(new Set([...resolvedKeys, ...unresolvedKeys])).toEqual(coverageKeys);
  });

  it("stores upstream license text with provenance for every resolved package", () => {
    const manifest = readManifest();
    for (const entry of manifest.entries) {
      const label = keyOf(entry);
      expect(entry.name, label).toBeTruthy();
      expect(entry.version, label).toBeTruthy();
      expect(entry.declaredLicense, label).toBeTruthy();
      expect(entry.repository, label).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+$/);
      expect(["tag", "commit"], label).toContain(entry.refType);
      expect(entry.ref, label).toBeTruthy();
      expect(entry.commit, label).toMatch(/^[0-9a-f]{40}$/);
      if (entry.refType === "commit") expect(entry.ref, label).toBe(entry.commit);
      expect(entry.retrievedAt, label).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const repositorySlug = entry.repository.replace("https://github.com/", "");
      const expectedPrimaryUrl = `https://raw.githubusercontent.com/${repositorySlug}/${entry.ref}/${entry.path}`;
      expect(entry.sourceUrl, label).toBe(expectedPrimaryUrl);
      expect(entry.files.length, label).toBeGreaterThan(0);
      expect(entry.files[0]?.path, label).toBe(entry.path);
      expect(entry.files[0]?.sourceUrl, label).toBe(entry.sourceUrl);

      const marker = LICENSE_MARKERS[entry.declaredLicense];
      expect(marker, `${label} has no known license marker`).toBeTruthy();
      if (entry.sourceType) {
        expect(["upstream-later", "upstream-license", "canonical-spdx", "canonical-spdx-conflict"], label).toContain(entry.sourceType);
      }

      for (const file of entry.files) {
        expect(file.storedAs, label).toBe(path.basename(file.path));
        expect(file.storedAs, label).not.toContain("/");
        expect(file.sha256, label).toMatch(/^[0-9a-f]{64}$/);
        expect(file.bytes, label).toBeGreaterThan(0);
        expect(file.sourceUrl, label).toBe(
          `https://raw.githubusercontent.com/${repositorySlug}/${entry.ref}/${file.path}`,
        );
        const stored = path.join(BUNDLE, `${safeName(entry.name)}@${entry.version}`, file.storedAs);
        expect(existsSync(stored), `${label}: ${stored} must exist`).toBe(true);
        const text = readFileSync(stored, "utf8");
        expect(sha256(text), `${label}: ${file.storedAs} sha256`).toBe(file.sha256);
        expect(Buffer.byteLength(text, "utf8"), `${label}: ${file.storedAs} bytes`).toBe(file.bytes);
        expect(text.trim(), `${label}: ${file.storedAs} must not be empty`).not.toBe("");

        if (/^(LICEN[CS]E|COPYING)/i.test(path.basename(file.path))) {
          expect(text, `${label}: ${file.path} must match declared ${entry.declaredLicense}`).toMatch(marker!);
        }
        if (entry.sourceType === "canonical-spdx") {
          expect(text, `${label}: canonical SPDX text must match declared ${entry.declaredLicense}`).toMatch(marker!);
        }
        if (entry.sourceType === "canonical-spdx-conflict") {
          if (path.basename(file.path) === "MIT.txt") expect(text, label).toMatch(/Permission is hereby granted/);
          if (path.basename(file.path) === "ISC.txt") expect(text, label).toMatch(/Permission to use, copy, modify/);
        }
        if (path.basename(file.path) === "THIRD-PARTY-NOTICES.md") {
          expect(text, `${label}: notice must identify the LGPLv3 components`).toMatch(/LGPLv3/i);
        }
      }
      if (entry.note !== null) expect(entry.note.trim().length, `${label}: note`).toBeGreaterThan(20);
    }
  });

  it("leaves every unresolved package explicit, evidenced and without invented text", () => {
    const manifest = readManifest();
    for (const entry of manifest.unresolved) {
      const label = keyOf(entry);
      expect(entry.name, label).toBeTruthy();
      expect(entry.version, label).toBeTruthy();
      expect(entry.reason.trim().length, `${label}: reason`).toBeGreaterThan(20);
      expect(entry.evidence.trim().length, `${label}: evidence`).toBeGreaterThan(20);
      if (entry.repository !== null) expect(entry.repository).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+$/);
      const directory = path.join(BUNDLE, `${safeName(entry.name)}@${entry.version}`);
      expect(existsSync(directory), `${label} must not have a fallback license directory`).toBe(false);
    }
  });

  it("merges fallback files only for the matching package@version into the generated inventory", () => {
    const fixture = mkdtempSync(path.join(os.tmpdir(), "arcanex-license-fallback-"));
    const sbom = path.join(fixture, "sbom.cdx.json");
    const notices = path.join(fixture, "THIRD_PARTY_LICENSES.txt");
    const alpha = path.join(fixture, "node_modules", "alpha");
    const beta = path.join(fixture, "node_modules", "beta");
    const fallbackDir = path.join(fixture, "licenses", "npm-resolved", "alpha@1.0.0");
    try {
      mkdirSync(alpha, { recursive: true });
      mkdirSync(beta, { recursive: true });
      mkdirSync(fallbackDir, { recursive: true });
      writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.2.3", license: "MIT" }));
      writeFileSync(path.join(alpha, "package.json"), JSON.stringify({ name: "alpha", version: "1.0.0", license: "MIT" }));
      writeFileSync(path.join(beta, "package.json"), JSON.stringify({ name: "beta", version: "2.0.0", license: "MIT" }));
      writeFileSync(
        path.join(fixture, "licenses.json"),
        JSON.stringify({
          MIT: [
            { name: "alpha", versions: ["1.0.0"], paths: [alpha] },
            { name: "beta", versions: ["2.0.0"], paths: [beta] },
          ],
        }),
      );
      const fallbackText = "Alpha upstream license text\nPermission is hereby granted, free of charge\n";
      writeFileSync(path.join(fallbackDir, "LICENSE"), fallbackText);
      writeFileSync(
        path.join(fixture, "licenses", "npm-resolved", "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          entries: [
            {
              name: "alpha",
              version: "1.0.0",
              declaredLicense: "MIT",
              repository: "https://github.com/example/alpha",
              refType: "tag",
              ref: "v1.0.0",
              commit: "1111111111111111111111111111111111111111",
              path: "LICENSE",
              sourceUrl: "https://raw.githubusercontent.com/example/alpha/v1.0.0/LICENSE",
              retrievedAt: "2026-12-18",
              note: null,
              files: [
                {
                  path: "LICENSE",
                  storedAs: "LICENSE",
                  sourceUrl: "https://raw.githubusercontent.com/example/alpha/v1.0.0/LICENSE",
                  sha256: sha256(fallbackText),
                  bytes: Buffer.byteLength(fallbackText, "utf8"),
                },
              ],
            },
          ],
        }),
      );

      const stdout = execFileSync(
        process.execPath,
        [
          SCRIPT,
          "--input",
          path.join(fixture, "licenses.json"),
          "--root",
          fixture,
          "--sbom",
          sbom,
          "--notices",
          notices,
        ],
        { encoding: "utf8" },
      );
      expect(stdout).toContain("2 package(s), 1 without a shipped license file");

      const text = readFileSync(notices, "utf8");
      expect(text).toContain("Packages without a shipped license file: 1");
      expect(text).toContain("License files recovered from committed fallback bundle: 1");
      expect(text).toContain("alpha@1.0.0");
      expect(text).toContain("License files: LICENSE");
      expect(text).toContain("License source: https://github.com/example/alpha v1.0.0 LICENSE");
      expect(text).toContain("Source URL: https://raw.githubusercontent.com/example/alpha/v1.0.0/LICENSE");
      expect(text).toContain("Retrieved: 2026-12-18");
      expect(text).toContain("Alpha upstream license text");
      expect(text).toContain("beta@2.0.0");
      expect(text).toContain("No license file was shipped with this package");
      expect(text).not.toContain(fixture);

      const cdx = JSON.parse(readFileSync(sbom, "utf8")) as {
        components: Array<{ name: string; properties?: Array<{ name: string; value: string }> }>;
      };
      const alphaComponent = cdx.components.find((component) => component.name === "alpha");
      expect(alphaComponent?.properties).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "arcanex:license-source", value: "https://github.com/example/alpha v1.0.0 LICENSE" }),
          expect.objectContaining({
            name: "arcanex:license-source-url",
            value: "https://raw.githubusercontent.com/example/alpha/v1.0.0/LICENSE",
          }),
        ]),
      );
      const betaComponent = cdx.components.find((component) => component.name === "beta");
      expect(betaComponent?.properties).toBeUndefined();
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("ships the fallback bundle to the image notice generator", () => {
    const dockerfile = readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
    const copyIndex = dockerfile.indexOf("COPY licenses ./licenses");
    const runIndex = dockerfile.indexOf("RUN node scripts/licenses/inventory.mjs --notices /usr/share/licenses/arcanex-voice/");
    expect(copyIndex).toBeGreaterThan(-1);
    expect(runIndex).toBeGreaterThan(copyIndex);
    expect(dockerfile).toContain("COPY licenses /usr/share/licenses/arcanex-voice/licenses");
    expect(readFileSync(path.join(ROOT, ".dockerignore"), "utf8")).toContain("!licenses/npm-resolved/**");
  });
});
