import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/licenses/validate-sbom.mjs");

function sample(): Record<string, unknown> {
  return {
    $schema: "http://cyclonedx.org/schema/bom-1.6.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: "urn:uuid:11111111-2222-4333-8444-555555555555",
    version: 1,
    metadata: {
      timestamp: "2026-12-18T00:00:00+00:00",
      tools: { components: [{ type: "application", name: "trivy", version: "0.70.0" }] },
      component: {
        type: "container",
        "bom-ref": "pkg:oci/example@sha256:abc",
        name: "example:1.0.0",
      },
    },
    components: [
      {
        type: "operating-system",
        name: "alpine",
        version: "3.21.0",
        "bom-ref": "os",
      },
      {
        type: "library",
        name: "left-pad",
        version: "1.3.0",
        "bom-ref": "npm",
        purl: "pkg:npm/left-pad@1.3.0",
      },
      {
        type: "library",
        name: "example-go",
        version: "v1.0.0",
        "bom-ref": "go",
        purl: "pkg:golang/example.com/mod@v1.0.0",
      },
      {
        type: "library",
        name: "example-python",
        version: "2.0.0",
        "bom-ref": "pypi",
        purl: "pkg:pypi/example-python@2.0.0",
      },
    ],
    dependencies: [
      { ref: "pkg:oci/example@sha256:abc", dependsOn: ["os", "npm", "go", "pypi"] },
    ],
  };
}

function run(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

describe("CycloneDX SBOM validation", () => {
  it("accepts a CycloneDX 1.6 SBOM with the required ecosystems", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "deskvoice-sbom-"));
    const file = path.join(dir, "sbom.cdx.json");
    try {
      writeFileSync(file, JSON.stringify(sample()));
      const result = run([
        "--require-purl",
        "pkg:npm/",
        "--require-purl",
        "pkg:pypi/",
        "--require-purl",
        "pkg:golang/",
        "--require-os",
        file,
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("valid CycloneDX SBOM (4 components)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects malformed JSON and non-CycloneDX documents", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "deskvoice-sbom-"));
    try {
      const malformed = path.join(dir, "malformed.json");
      writeFileSync(malformed, "{ not json");
      const badJson = run([malformed]);
      expect(badJson.status).not.toBe(0);
      expect(badJson.stderr).toContain("invalid JSON");

      const notCyclone = path.join(dir, "not-cyclone.json");
      writeFileSync(notCyclone, JSON.stringify({ ...sample(), bomFormat: "SPDX" }));
      const badFormat = run([notCyclone]);
      expect(badFormat.status).not.toBe(0);
      expect(badFormat.stderr).toContain('bomFormat must be "CycloneDX"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an SBOM missing a required ecosystem or OS package", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "deskvoice-sbom-"));
    const file = path.join(dir, "sbom.cdx.json");
    try {
      const bom = sample();
      bom.components = [
        {
          type: "library",
          name: "left-pad",
          version: "1.3.0",
          "bom-ref": "npm",
          purl: "pkg:npm/left-pad@1.3.0",
        },
      ];
      writeFileSync(file, JSON.stringify(bom));
      const result = run(["--require-purl", "pkg:pypi/", "--require-os", file]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('no component has a purl starting with "pkg:pypi/"');
      expect(result.stderr).toContain("no operating-system component or OS package purl was found");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an empty component list", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "deskvoice-sbom-"));
    const file = path.join(dir, "empty.cdx.json");
    try {
      writeFileSync(file, JSON.stringify({ ...sample(), components: [] }));
      const result = run([file]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("components must not be empty");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
