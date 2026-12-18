#!/usr/bin/env node
/* eslint-disable no-console -- This CLI reports validation results on stdout/stderr. */
/**
 * Validate CycloneDX JSON SBOMs before a release publishes them.
 *
 * Structural checks follow the CycloneDX JSON schema and add the coverage
 * requirements of this repository's artifact SBOMs: a non-empty component list,
 * metadata.component, and optional required PURL ecosystem prefixes.
 *
 * Usage:
 *   node scripts/licenses/validate-sbom.mjs [--require-purl <prefix>]... [--require-os] <file>...
 *
 * Exits non-zero when a file is missing, unreadable, not CycloneDX, malformed,
 * or missing a required ecosystem.
 */
import { readFileSync } from "node:fs";

const USAGE =
  "Usage: node scripts/licenses/validate-sbom.mjs [--require-purl <prefix>]... [--require-os] <file>...";

const COMPONENT_TYPES = new Set([
  "application",
  "framework",
  "library",
  "container",
  "operating-system",
  "device",
  "firmware",
  "file",
  "platform",
  "device-driver",
  "machine-learning-model",
  "data",
  "cryptographic-asset",
]);

const OS_PURL_PREFIXES = ["pkg:apk/", "pkg:deb/", "pkg:rpm/", "pkg:alpm/"];
const UUID_URN = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseArgs(argv) {
  const options = { requiredPurls: [], requireOs: false, files: [], help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--require-purl") {
      const value = argv[i + 1];
      if (!value) throw new Error("--require-purl requires a value");
      options.requiredPurls.push(value);
      i += 1;
    } else if (arg === "--require-os") {
      options.requireOs = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown argument: ${arg}`);
    } else {
      options.files.push(arg);
    }
  }
  return options;
}

function validate(file, options) {
  const problems = [];
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    return [`cannot read: ${error.message}`];
  }
  if (raw.trim() === "") return ["file is empty"];

  let bom;
  try {
    bom = JSON.parse(raw);
  } catch (error) {
    return [`invalid JSON: ${error.message}`];
  }
  if (typeof bom !== "object" || bom === null || Array.isArray(bom)) {
    return ["top-level JSON value must be an object"];
  }

  if (bom.bomFormat !== "CycloneDX") problems.push('bomFormat must be "CycloneDX"');
  if (typeof bom.specVersion !== "string" || !/^1\.[456]$/.test(bom.specVersion)) {
    problems.push("specVersion must be a supported CycloneDX version (1.4, 1.5 or 1.6)");
  }
  if (!Number.isInteger(bom.version) || bom.version < 1) {
    problems.push("version must be a positive integer");
  }
  if (typeof bom.serialNumber !== "string" || !UUID_URN.test(bom.serialNumber)) {
    problems.push("serialNumber must be a urn:uuid identifier");
  }

  const metadata = bom.metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    problems.push("metadata must be an object");
  } else {
    if (typeof metadata.timestamp !== "string" || Number.isNaN(Date.parse(metadata.timestamp))) {
      problems.push("metadata.timestamp must be an ISO-8601 timestamp");
    }
    const root = metadata.component;
    if (typeof root !== "object" || root === null || Array.isArray(root)) {
      problems.push("metadata.component must be an object");
    } else {
      if (typeof root.type !== "string" || root.type === "") {
        problems.push("metadata.component.type must be a non-empty string");
      }
      if (typeof root.name !== "string" || root.name === "") {
        problems.push("metadata.component.name must be a non-empty string");
      }
      if (typeof root["bom-ref"] !== "string" || root["bom-ref"] === "") {
        problems.push('metadata.component["bom-ref"] must be a non-empty string');
      }
    }
  }

  const components = Array.isArray(bom.components) ? bom.components : null;
  if (components === null) problems.push("components must be an array");
  else if (components.length === 0) problems.push("components must not be empty");

  const purls = [];
  if (components !== null) {
    components.forEach((component, index) => {
      const where = `components[${index}]`;
      if (typeof component !== "object" || component === null || Array.isArray(component)) {
        problems.push(`${where} must be an object`);
        return;
      }
      if (typeof component.type !== "string" || !COMPONENT_TYPES.has(component.type)) {
        problems.push(`${where}.type is not a valid CycloneDX component type`);
      }
      if (typeof component.name !== "string" || component.name === "") {
        problems.push(`${where}.name must be a non-empty string`);
      }
      if (typeof component["bom-ref"] !== "string" || component["bom-ref"] === "") {
        problems.push(`${where}["bom-ref"] must be a non-empty string`);
      }
      if ("version" in component && typeof component.version !== "string") {
        problems.push(`${where}.version must be a string`);
      }
      if ("purl" in component) {
        if (typeof component.purl !== "string" || !component.purl.startsWith("pkg:")) {
          problems.push(`${where}.purl must be a package URL`);
        } else {
          purls.push(component.purl);
        }
      }
      if ("licenses" in component && !Array.isArray(component.licenses)) {
        problems.push(`${where}.licenses must be an array`);
      }
    });
  }

  if (Array.isArray(bom.dependencies)) {
    bom.dependencies.forEach((dependency, index) => {
      if (typeof dependency !== "object" || dependency === null || Array.isArray(dependency)) {
        problems.push(`dependencies[${index}] must be an object`);
        return;
      }
      if (typeof dependency.ref !== "string" || dependency.ref === "") {
        problems.push(`dependencies[${index}].ref must be a non-empty string`);
      }
      if (
        "dependsOn" in dependency &&
        !(Array.isArray(dependency.dependsOn) && dependency.dependsOn.every((value) => typeof value === "string"))
      ) {
        problems.push(`dependencies[${index}].dependsOn must be an array of strings`);
      }
    });
  } else if (bom.dependencies !== undefined) {
    problems.push("dependencies must be an array when present");
  }

  for (const prefix of options.requiredPurls) {
    if (!purls.some((purl) => purl.startsWith(prefix))) {
      problems.push(`no component has a purl starting with "${prefix}"`);
    }
  }

  if (options.requireOs) {
    const hasOs =
      components !== null &&
      components.some((component) => {
        if (typeof component !== "object" || component === null || Array.isArray(component)) return false;
        if (component.type === "operating-system") return true;
        return (
          typeof component.purl === "string" &&
          OS_PURL_PREFIXES.some((prefix) => component.purl.startsWith(prefix))
        );
      });
    if (!hasOs) problems.push("no operating-system component or OS package purl was found");
  }

  return { problems, components: components === null ? 0 : components.length };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    console.error(USAGE);
    process.exit(2);
  }
  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (options.files.length === 0) {
    console.error(USAGE);
    process.exit(2);
  }

  let failed = false;
  for (const file of options.files) {
    const result = validate(file, options);
    if (Array.isArray(result)) {
      failed = true;
      for (const problem of result) console.error(`${file}: ${problem}`);
      continue;
    }
    if (result.problems.length > 0) {
      failed = true;
      for (const problem of result.problems) console.error(`${file}: ${problem}`);
    } else {
      console.log(`${file}: valid CycloneDX SBOM (${result.components} components)`);
    }
  }
  process.exit(failed ? 1 : 0);
}

main();
