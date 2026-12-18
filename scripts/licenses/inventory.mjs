#!/usr/bin/env node
/**
 * Generate the third-party Node.js dependency notices and a CycloneDX SBOM.
 *
 * Input is the JSON produced by `pnpm licenses list --json` (all installed
 * dependencies), or a file passed with --input. Only Node.js built-ins are used.
 * The generated files never contain local filesystem paths.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const USAGE = `Usage:
  node scripts/licenses/inventory.mjs --notices <file> [--sbom <file>]
      [--input <pnpm-licenses.json>] [--root <dir>] [--version <version>]

Without --input, runs \`pnpm licenses list --json\` in --root (default: cwd).`;

function parseArgs(argv) {
  const options = { root: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (!next) throw new Error(`${arg} requires a value`);
      i += 1;
      return next;
    };
    switch (arg) {
      case "--input":
        options.input = path.resolve(value());
        break;
      case "--root":
        options.root = path.resolve(value());
        break;
      case "--sbom":
        options.sbom = path.resolve(value());
        break;
      case "--notices":
        options.notices = path.resolve(value());
        break;
      case "--version":
        options.version = value();
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function readPackageJson(dir) {
  const file = path.join(dir, "package.json");
  if (!existsSync(file)) return null;
  try {
    return readJson(file);
  } catch {
    return null;
  }
}

function normalizeSource(repository) {
  const raw = typeof repository === "string" ? repository : repository?.url;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  return raw.replace(/^git\+/, "").replace(/^git:\/\//, "https://");
}

function readLicenseFiles(dir) {
  if (!dir || !existsSync(dir)) return [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const seen = new Set();
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^(LICEN[CS]E|COPYING|NOTICE|COPYRIGHT)/i.test(entry.name)) continue;
    const text = readFileSync(path.join(dir, entry.name), "utf8").replace(/\r\n/g, "\n");
    const digest = sha256(text);
    if (seen.has(digest)) continue;
    seen.add(digest);
    files.push({ name: entry.name, sha256: digest, text });
  }
  return files.sort((left, right) => left.name.localeCompare(right.name));
}

function readLicenseData(options) {
  if (options.input) return readJson(options.input);
  const output = execFileSync("pnpm", ["licenses", "list", "--json"], {
    cwd: options.root,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", CI: "1" },
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(output);
}

function buildComponents(data, root) {
  const byKey = new Map();
  const add = (key, component) => {
    const current = byKey.get(key);
    if (!current) {
      byKey.set(key, component);
      return;
    }
    if (!current.homepage && component.homepage) current.homepage = component.homepage;
    if (!current.source && component.source) current.source = component.source;
    for (const file of component.licenseFiles) {
      if (!current.licenseFiles.some((existing) => existing.sha256 === file.sha256)) current.licenseFiles.push(file);
    }
  };

  for (const [declaredLicense, packages] of Object.entries(data ?? {})) {
    for (const entry of packages ?? []) {
      const paths = Array.isArray(entry.paths) ? entry.paths : [];
      for (const rawPath of paths) {
        const packageDir = path.isAbsolute(rawPath) ? rawPath : path.join(root, rawPath);
        const pkg = readPackageJson(packageDir);
        const name = typeof pkg?.name === "string" ? pkg.name : entry.name;
        const version = typeof pkg?.version === "string" ? pkg.version : entry.versions?.[0];
        if (!name || !version) continue;
        const key = `${name}@${version}`;
        add(key, {
          name,
          version,
          license: typeof pkg?.license === "string" ? pkg.license : declaredLicense,
          homepage: typeof pkg?.homepage === "string" ? pkg.homepage : entry.homepage,
          source: normalizeSource(pkg?.repository),
          licenseFiles: readLicenseFiles(packageDir),
        });
      }
      if (paths.length === 0) {
        for (const version of entry.versions ?? []) {
          if (!entry.name || !version) continue;
          add(`${entry.name}@${version}`, {
            name: entry.name,
            version,
            license: declaredLicense,
            homepage: entry.homepage,
            source: null,
            licenseFiles: [],
          });
        }
      }
    }
  }

  return [...byKey.values()].sort(
    (left, right) =>
      left.name.localeCompare(right.name) ||
      left.version.localeCompare(right.version, undefined, { numeric: true }),
  );
}

function safePackageDirectory(name) {
  return name.replace(/\//g, "__");
}

function resolvedLicenseDirectory(root, name, version) {
  return path.join(root, "licenses", "npm-resolved", `${safePackageDirectory(name)}@${version}`);
}

function readResolvedManifest(root) {
  const file = path.join(root, "licenses", "npm-resolved", "manifest.json");
  if (!existsSync(file)) return null;
  try {
    return readJson(file);
  } catch {
    return null;
  }
}

/**
 * Merge committed fallback license files into packages whose installed tarball
 * shipped none. A fallback entry only applies to the exact package@version it
 * was retrieved for; unresolved packages stay unresolved and are still listed
 * as missing.
 */
function applyResolvedLicenses(components, root) {
  const manifest = readResolvedManifest(root);
  if (!manifest || !Array.isArray(manifest.entries)) return;
  const byKey = new Map();
  for (const entry of manifest.entries) {
    if (typeof entry?.name !== "string" || typeof entry?.version !== "string") continue;
    byKey.set(`${entry.name}@${entry.version}`, entry);
  }
  for (const component of components) {
    const entry = byKey.get(`${component.name}@${component.version}`);
    if (!entry) continue;
    const directory = resolvedLicenseDirectory(root, component.name, component.version);
    const files = [];
    for (const file of Array.isArray(entry.files) ? entry.files : []) {
      const storedAs = typeof file?.storedAs === "string" ? file.storedAs : null;
      if (!storedAs || storedAs === "." || storedAs === ".." || storedAs.includes("/") || storedAs.includes("\\")) continue;
      const source = path.join(directory, storedAs);
      if (!existsSync(source)) continue;
      const text = readFileSync(source, "utf8").replace(/\r\n/g, "\n");
      files.push({ name: storedAs, sha256: sha256(text), text });
    }
    if (files.length === 0) continue;
    for (const file of files) {
      if (!component.licenseFiles.some((existing) => existing.sha256 === file.sha256)) component.licenseFiles.push(file);
    }
    component.licenseFiles.sort((left, right) => left.name.localeCompare(right.name));
    component.licenseSource = {
      repository: typeof entry.repository === "string" ? entry.repository : null,
      ref: typeof entry.ref === "string" ? entry.ref : null,
      path: typeof entry.path === "string" ? entry.path : null,
      sourceUrl: typeof entry.sourceUrl === "string" ? entry.sourceUrl : null,
      retrievedAt: typeof entry.retrievedAt === "string" ? entry.retrievedAt : null,
      note: typeof entry.note === "string" ? entry.note : null,
    };
  }
}

const SPDX_IDS = new Set([
  "0BSD",
  "AFL-2.1",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BlueOak-1.0.0",
  "CC-BY-4.0",
  "CC0-1.0",
  "ISC",
  "LGPL-3.0-or-later",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "Unlicense",
]);

function licenseChoice(license) {
  const value = String(license ?? "UNKNOWN").trim();
  return SPDX_IDS.has(value) ? { license: { id: value } } : { license: { name: value } };
}

function purl(name, version) {
  if (name.startsWith("@")) {
    const [scope, packageName] = name.slice(1).split("/", 2);
    return `pkg:npm/%40${encodeURIComponent(scope)}/${encodeURIComponent(packageName)}@${encodeURIComponent(version)}`;
  }
  return `pkg:npm/${encodeURIComponent(name)}@${encodeURIComponent(version)}`;
}

function deterministicUuid(seed) {
  const digits = sha256(seed).slice(0, 32).split("");
  digits[12] = "4";
  digits[16] = ((Number.parseInt(digits[16], 16) & 0x3) | 0x8).toString(16);
  const value = digits.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

function externalReferences(component) {
  const references = [];
  if (typeof component.homepage === "string" && /^https?:\/\//.test(component.homepage)) {
    references.push({ type: "website", url: component.homepage });
  }
  if (typeof component.source === "string" && /^https?:\/\//.test(component.source)) {
    references.push({ type: "vcs", url: component.source });
  }
  return references;
}

function renderSbom(project, components) {
  const rootRef = `${project.name}@${project.version}`;
  const componentRecords = components.map((component) => {
    const record = {
      type: "library",
      "bom-ref": `${component.name}@${component.version}`,
      name: component.name,
      version: component.version,
      purl: purl(component.name, component.version),
      licenses: [licenseChoice(component.license)],
    };
    const references = externalReferences(component);
    if (references.length > 0) record.externalReferences = references;
    if (component.licenseSource) {
      const source = component.licenseSource;
      const value = [source.repository, source.ref, source.path].filter(Boolean).join(" ");
      if (value) {
        record.properties = [
          { name: "arcanex:license-source", value },
          ...(source.sourceUrl ? [{ name: "arcanex:license-source-url", value: source.sourceUrl }] : []),
          ...(source.retrievedAt ? [{ name: "arcanex:license-source-retrieved", value: source.retrievedAt }] : []),
        ];
      }
    }
    return record;
  });
  const seed = JSON.stringify([project, components.map((component) => [component.name, component.version, component.license]), process.platform, process.arch]);
  const sbom = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: `urn:uuid:${deterministicUuid(seed)}`,
    version: 1,
    metadata: {
      tools: [{ vendor: "ARCANEX", name: "license-inventory", version: "1.0.0" }],
      component: {
        type: "application",
        "bom-ref": rootRef,
        name: project.name,
        version: project.version,
        licenses: [licenseChoice(project.license)],
      },
      properties: [
        { name: "arcanex:inventory-scope", value: "all installed pnpm Node.js dependencies for the generator platform" },
        { name: "arcanex:inventory-platform", value: `${process.platform}/${process.arch}` },
        { name: "arcanex:artifact-scope", value: "source dependency inventory; not a multi-architecture image SBOM" },
        { name: "arcanex:generator", value: "scripts/licenses/inventory.mjs" },
      ],
    },
    components: componentRecords,
  };
  return `${JSON.stringify(sbom, null, 2)}\n`;
}

function renderNotices(project, components) {
  const missing = components.filter((component) => component.licenseFiles.length === 0);
  const counts = new Map();
  for (const component of components) {
    counts.set(component.license, (counts.get(component.license) ?? 0) + 1);
  }
  const out = [];
  out.push("Third-party dependency license notices");
  out.push("============================================================");
  out.push(`Product: ${project.name}`);
  out.push(`Dependency count: ${components.length}`);
  out.push(`Packages without a shipped license file: ${missing.length}`);
  out.push(`License files recovered from committed fallback bundle: ${components.filter((component) => component.licenseSource).length}`);
  out.push("Scope: every Node.js package installed in the dependency tree used to build this");
  out.push("artifact, including development and test dependencies installed there.");
  out.push("The machine-readable equivalent is sbom.cdx.json when the release workflow publishes it.");
  out.push("");
  out.push("Declared license summary");
  out.push("------------------------");
  for (const [license, count] of [...counts.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    out.push(`${license}: ${count}`);
  }
  out.push("");

  for (const component of components) {
    out.push("============================================================");
    out.push(`${component.name}@${component.version}`);
    out.push(`Declared license: ${component.license}`);
    if (component.homepage) out.push(`Homepage: ${component.homepage}`);
    if (component.source) out.push(`Source: ${component.source}`);
    if (component.licenseFiles.length === 0) {
      out.push("No license file was shipped with this package in the installed dependency tree.");
    } else {
      out.push(`License files: ${component.licenseFiles.map((file) => file.name).join(", ")}`);
      if (component.licenseSource) {
        const source = component.licenseSource;
        if (source.repository || source.ref || source.path) {
          out.push(`License source: ${[source.repository, source.ref, source.path].filter(Boolean).join(" ")}`);
        }
        if (source.sourceUrl) out.push(`Source URL: ${source.sourceUrl}`);
        if (source.retrievedAt) out.push(`Retrieved: ${source.retrievedAt}`);
        if (source.note) out.push(`License source note: ${source.note}`);
      }
      for (const file of component.licenseFiles) {
        out.push("");
        out.push(`--- ${file.name} ---`);
        out.push(file.text.trimEnd());
      }
    }
    out.push("");
  }

  if (missing.length > 0) {
    out.push("============================================================");
    out.push("Packages without a shipped license file");
    out.push("============================================================");
    for (const component of missing) {
      out.push(`${component.name}@${component.version} (${component.license})`);
    }
    out.push("");
  }

  return `${out.join("\n").trimEnd()}\n`;
}

function writeOutput(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!options.sbom && !options.notices) throw new Error("at least one of --sbom or --notices is required");

  const rootPackage = readPackageJson(options.root);
  if (!rootPackage?.name || !rootPackage?.version) {
    throw new Error(`cannot read name and version from ${path.join(options.root, "package.json")}`);
  }
  const project = {
    name: rootPackage.name,
    version: options.version ?? rootPackage.version,
    license: typeof rootPackage.license === "string" ? rootPackage.license : "MIT",
  };
  const components = buildComponents(readLicenseData(options), options.root);
  applyResolvedLicenses(components, options.root);

  if (options.notices) {
    writeOutput(options.notices, renderNotices(project, components));
  }
  if (options.sbom) {
    writeOutput(options.sbom, renderSbom(project, components));
  }

  const withoutFile = components.filter((component) => component.licenseFiles.length === 0).length;
  process.stdout.write(
    `license inventory: ${components.length} package(s), ${withoutFile} without a shipped license file\n`,
  );
  if (options.notices) process.stdout.write(`notices: ${options.notices}\n`);
  if (options.sbom) process.stdout.write(`sbom: ${options.sbom}\n`);
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
