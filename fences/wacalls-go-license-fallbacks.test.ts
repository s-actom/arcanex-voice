// dono: Gonçalo Ferro
// motivo: An earlier WaCalls image had three Go modules with no licence record. The committed
//   fallback texts and manifest must stay verified, and the collector must apply them deterministically.
// revisar em: 2027-06-18
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const WACALLS = path.join(ROOT, "deploy/wacalls");
const COLLECTOR = path.join(WACALLS, "collect-go-licenses.sh");
const FALLBACKS = path.join(WACALLS, "go-license-fallbacks");
const MANIFEST = path.join(FALLBACKS, "manifest.tsv");

interface FallbackRow {
  module: string;
  version: string;
  file: string;
  upstreamPath: string;
  sourceUrl: string;
  sourceRef: string;
  archiveUrl: string;
  retrieved: string;
  sha256: string;
}

const EXPECTED_FALLBACKS: FallbackRow[] = [
  {
    module: "github.com/agnivade/levenshtein",
    version: "v1.2.1",
    file: "github.com/agnivade/levenshtein@v1.2.1/License.txt",
    upstreamPath: "License.txt",
    sourceUrl: "https://raw.githubusercontent.com/agnivade/levenshtein/v1.2.1/License.txt",
    sourceRef: "v1.2.1",
    archiveUrl: "https://proxy.golang.org/github.com/agnivade/levenshtein/@v/v1.2.1.zip",
    retrieved: "2026-12-18",
    sha256: "911d0fb30ff3345e4df60da21c2f2340a69bd98c0e3d1e79d27ae6177ebeb617",
  },
  {
    module: "github.com/kr/pretty",
    version: "v0.3.1",
    file: "github.com/kr/pretty@v0.3.1/License",
    upstreamPath: "License",
    sourceUrl: "https://raw.githubusercontent.com/kr/pretty/v0.3.1/License",
    sourceRef: "v0.3.1",
    archiveUrl: "https://proxy.golang.org/github.com/kr/pretty/@v/v0.3.1.zip",
    retrieved: "2026-12-18",
    sha256: "283c28b781bc7487bd7bcaf453cbd811f5ee8d7ce625cfcf8dcacae6ba1f4bb5",
  },
  {
    module: "github.com/kr/text",
    version: "v0.2.0",
    file: "github.com/kr/text@v0.2.0/License",
    upstreamPath: "License",
    sourceUrl: "https://raw.githubusercontent.com/kr/text/v0.2.0/License",
    sourceRef: "v0.2.0",
    archiveUrl: "https://proxy.golang.org/github.com/kr/text/@v/v0.2.0.zip",
    retrieved: "2026-12-18",
    sha256: "283c28b781bc7487bd7bcaf453cbd811f5ee8d7ce625cfcf8dcacae6ba1f4bb5",
  },
];

function listFiles(dir: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...listFiles(path.join(dir, entry.name), relative));
    else files.push(relative);
  }
  return files.sort();
}

function parseManifest(): FallbackRow[] {
  return readFileSync(MANIFEST, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    .map((line) => {
      const fields = line.split("\t");
      if (fields.length !== 9) throw new Error(`manifest row must have 9 fields: ${line}`);
      const [module = "", version = "", file = "", upstreamPath = "", sourceUrl = "", sourceRef = "", archiveUrl = "", retrieved = "", sha256 = ""] = fields;
      return { module, version, file, upstreamPath, sourceUrl, sourceRef, archiveUrl, retrieved, sha256 };
    });
}

describe("WaCalls Go licence fallbacks", () => {
  it("keeps only verified upstream licence texts and their provenance", () => {
    expect(parseManifest()).toEqual(EXPECTED_FALLBACKS);
    expect(listFiles(FALLBACKS).filter((file) => file !== "manifest.tsv")).toEqual(
      EXPECTED_FALLBACKS.map((row) => row.file).sort(),
    );

    for (const row of EXPECTED_FALLBACKS) {
      const content = readFileSync(path.join(FALLBACKS, row.file));
      expect(createHash("sha256").update(content).digest("hex")).toBe(row.sha256);
      expect(row.retrieved).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(row.sourceUrl).toContain(row.sourceRef);
      expect(row.archiveUrl).toContain(`${row.version}.zip`);
    }

    const texts: Record<string, string> = Object.fromEntries(
      EXPECTED_FALLBACKS.map((row) => [row.module, readFileSync(path.join(FALLBACKS, row.file), "utf8")]),
    );
    expect(texts["github.com/agnivade/levenshtein"] ?? "").toContain("Copyright (c) 2015 Agniva De Sarker");
    expect(texts["github.com/kr/pretty"] ?? "").toContain("Copyright 2012 Keith Rarick");
    expect(texts["github.com/kr/text"] ?? "").toContain("Copyright 2012 Keith Rarick");
    for (const text of Object.values(texts)) {
      expect(text).toContain("Permission is hereby granted, free of charge");
    }
  });

  it("copies recursive module licences and applies exact fallback matches once", () => {
    const fixture = mkdtempSync(path.join(os.tmpdir(), "arcanex-voice-wacalls-licences-"));
    try {
      const hasLicense = path.join(fixture, "modules", "example.com", "has-license");
      mkdirSync(path.join(hasLicense, "nested"), { recursive: true });
      writeFileSync(path.join(hasLicense, "LICENSE"), "root licence\n");
      writeFileSync(path.join(hasLicense, "nested", "NOTICE.txt"), "nested notice\n");

      const pretty = path.join(fixture, "modules", "github.com", "kr", "pretty");
      mkdirSync(pretty, { recursive: true });
      writeFileSync(path.join(pretty, "Readme"), "no licence here\n");

      const krText = path.join(fixture, "modules", "github.com", "kr", "text");
      mkdirSync(krText, { recursive: true });
      writeFileSync(path.join(krText, "License"), "module source licence\n");

      const mixedCase = path.join(fixture, "modules", "example.com", "mixed-case");
      mkdirSync(mixedCase, { recursive: true });
      writeFileSync(path.join(mixedCase, "License"), "mixed-case licence\n");

      const unlicensed = path.join(fixture, "modules", "example.com", "unlicensed");
      mkdirSync(unlicensed, { recursive: true });
      writeFileSync(path.join(unlicensed, "README.md"), "no licence\n");

      const list = path.join(fixture, "modules.list");
      writeFileSync(
        list,
        [
          `example.com/has-license|v1.0.0|${hasLicense}`,
          `example.com/mixed-case|v1.0.0|${mixedCase}`,
          `example.com/unlicensed|v1.0.0|${unlicensed}`,
          `github.com/agnivade/levenshtein|v1.2.1|${path.join(fixture, "not-downloaded")}`,
          `github.com/kr/pretty|v0.3.1|${pretty}`,
          `github.com/kr/text|v0.2.0|${krText}`,
        ].join("\n") + "\n",
      );
      const bin = path.join(fixture, "bin");
      mkdirSync(bin);
      writeFileSync(path.join(bin, "go"), '#!/bin/sh\ncat "$GO_LICENSE_FIXTURE"\n');
      chmodSync(path.join(bin, "go"), 0o755);

      const destination = path.join(fixture, "out");
      execFileSync("sh", [COLLECTOR, destination, FALLBACKS], {
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          GO_LICENSE_FIXTURE: list,
        },
        encoding: "utf8",
      });

      const modules = readFileSync(path.join(destination, "MODULES.txt"), "utf8");
      expect(modules).toContain("example.com/has-license@v1.0.0\t2\tmodule");
      expect(modules).toContain("example.com/mixed-case@v1.0.0\t1\tmodule");
      expect(modules).toContain("example.com/unlicensed@v1.0.0\t0\tnone");
      expect(modules).toContain("github.com/agnivade/levenshtein@v1.2.1\t1\tfallback");
      expect(modules).toContain("github.com/kr/pretty@v0.3.1\t1\tfallback");
      expect(modules).toContain("github.com/kr/text@v0.2.0\t1\tfallback");

      expect(existsSync(path.join(destination, "modules/example.com_has-license@v1.0.0/LICENSE"))).toBe(true);
      expect(existsSync(path.join(destination, "modules/example.com_has-license@v1.0.0/nested/NOTICE.txt"))).toBe(true);
      expect(existsSync(path.join(destination, "modules/example.com_mixed-case@v1.0.0/License"))).toBe(true);
      expect(existsSync(path.join(destination, "modules/github.com_kr_text@v0.2.0/License"))).toBe(true);
      expect(existsSync(path.join(destination, "modules/github.com_kr_pretty@v0.3.1/License"))).toBe(true);
      expect(existsSync(path.join(destination, "modules/github.com_agnivade_levenshtein@v1.2.1/License.txt"))).toBe(true);
      expect(readFileSync(path.join(destination, "modules/github.com_kr_text@v0.2.0/License"), "utf8")).toBe(
        readFileSync(path.join(FALLBACKS, "github.com/kr/text@v0.2.0/License"), "utf8"),
      );

      expect(readFileSync(path.join(destination, "modules/github.com_kr_pretty@v0.3.1/License"), "utf8")).toBe(
        readFileSync(path.join(FALLBACKS, "github.com/kr/pretty@v0.3.1/License"), "utf8"),
      );
      expect(readFileSync(path.join(destination, "modules/github.com_agnivade_levenshtein@v1.2.1/License.txt"), "utf8")).toBe(
        readFileSync(path.join(FALLBACKS, "github.com/agnivade/levenshtein@v1.2.1/License.txt"), "utf8"),
      );

      const provenance = readFileSync(path.join(destination, "FALLBACKS.txt"), "utf8");
      expect(provenance).toContain(
        "github.com/kr/pretty@v0.3.1\tLicense\thttps://raw.githubusercontent.com/kr/pretty/v0.3.1/License\tv0.3.1",
      );
      expect(provenance).toContain(
        "github.com/agnivade/levenshtein@v1.2.1\tLicense.txt\thttps://raw.githubusercontent.com/agnivade/levenshtein/v1.2.1/License.txt\tv1.2.1",
      );
      expect(provenance).toContain(
        "github.com/kr/text@v0.2.0\tLicense\thttps://raw.githubusercontent.com/kr/text/v0.2.0/License\tv0.2.0",
      );
      expect(provenance).not.toContain("example.com/");
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("copies the fallback directory in the WaCalls build and checks every module row", () => {
    const dockerfile = readFileSync(path.join(WACALLS, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("COPY go-license-fallbacks /usr/local/share/wacalls/go-license-fallbacks");
    expect(dockerfile).toContain(
      "collect-go-licenses.sh /out/go-licenses /usr/local/share/wacalls/go-license-fallbacks",
    );
    expect(readFileSync(path.join(WACALLS, ".dockerignore"), "utf8")).toContain("!go-license-fallbacks/**");
    expect(readFileSync(path.join(WACALLS, "THIRD_PARTY_NOTICES.md"), "utf8")).toContain(
      "/usr/share/licenses/wacalls/go/FALLBACKS.txt",
    );
    expect(readFileSync(path.join(WACALLS, "README.md"), "utf8")).toContain("go-license-fallbacks/");
    expect(readFileSync(path.join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8")).toContain("go-license-fallbacks/");

    const check = readFileSync(path.join(ROOT, "scripts/licenses/check-image-notices.sh"), "utf8");
    expect(check).toContain("/usr/share/licenses/wacalls/go/FALLBACKS.txt");
    expect(check).toContain("$2 == 0");
  });
});
