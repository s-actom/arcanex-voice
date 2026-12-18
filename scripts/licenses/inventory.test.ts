import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/licenses/inventory.mjs");

interface IncompleteComponent {
  name: string;
  version: string;
  licenses: unknown;
}

interface IncompleteSbom {
  bomFormat: string;
  metadata: {
    component: { name: string; version: string; "bom-ref": string };
    properties: Array<{ name: string; value: string }>;
  };
  components: IncompleteComponent[];
  dependencies?: unknown[];
}

describe("license inventory generator", () => {
  it("writes a CycloneDX SBOM and a readable notice bundle from pnpm licence data", () => {
    const fixture = mkdtempSync(path.join(os.tmpdir(), "arcanex-license-inventory-"));
    const sbom = path.join(fixture, "sbom.cdx.json");
    const notices = path.join(fixture, "THIRD_PARTY_LICENSES.txt");
    try {
      const alpha = path.join(fixture, "node_modules", "alpha");
      const beta = path.join(fixture, "node_modules", "beta");
      mkdirSync(alpha, { recursive: true });
      mkdirSync(beta, { recursive: true });
      writeFileSync(path.join(fixture, "package.json"), JSON.stringify({ name: "fixture-app", version: "1.2.3", license: "MIT" }));
      writeFileSync(
        path.join(alpha, "package.json"),
        JSON.stringify({ name: "alpha", version: "1.2.3", license: "MIT", homepage: "https://example.test/alpha" }),
      );
      writeFileSync(path.join(alpha, "LICENSE"), "Alpha license text\n");
      writeFileSync(path.join(beta, "package.json"), JSON.stringify({ name: "beta", version: "2.0.0", license: "Apache-2.0" }));
      writeFileSync(
        path.join(fixture, "licenses.json"),
        JSON.stringify({
          MIT: [{ name: "alpha", versions: ["1.2.3"], paths: [alpha], license: "MIT", homepage: "https://example.test/alpha" }],
          "Apache-2.0": [{ name: "beta", versions: ["2.0.0"], paths: [beta], license: "Apache-2.0" }],
        }),
      );

      execFileSync(
        process.execPath,
        [
          SCRIPT,
          "--input",
          path.join(fixture, "licenses.json"),
          "--root",
          fixture,
          "--version",
          "9.9.9",
          "--sbom",
          sbom,
          "--notices",
          notices,
        ],
        { encoding: "utf8" },
      );

      const cdx = JSON.parse(readFileSync(sbom, "utf8")) as IncompleteSbom;
      expect(cdx.bomFormat).toBe("CycloneDX");
      expect(cdx.metadata.component).toEqual(expect.objectContaining({ name: "fixture-app", version: "9.9.9" }));
      expect(cdx.metadata.component["bom-ref"]).toBe("fixture-app@9.9.9");
      expect(cdx.dependencies).toBeUndefined();
      expect(cdx.metadata.properties).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "arcanex:artifact-scope" }),
          expect.objectContaining({ name: "arcanex:inventory-platform" }),
        ]),
      );
      const components = Object.fromEntries(cdx.components.map((component) => [component.name, component]));
      expect(components.alpha?.version).toBe("1.2.3");
      expect(components.beta?.version).toBe("2.0.0");
      expect(JSON.stringify(components.alpha?.licenses)).toContain("MIT");
      expect(JSON.stringify(components.beta?.licenses)).toContain("Apache-2.0");

      const text = readFileSync(notices, "utf8");
      expect(text).toContain("alpha@1.2.3");
      expect(text).toContain("Alpha license text");
      expect(text).toContain("beta@2.0.0");
      expect(text).toContain("No license file");
      expect(text).not.toContain(fixture);
      expect(readFileSync(sbom, "utf8")).not.toContain(fixture);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
