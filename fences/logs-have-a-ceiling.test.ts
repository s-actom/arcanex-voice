// dono: Gonçalo Ferro
// motivo: Asterisk wrote to the image's default `/var/log/asterisk/messages.log` without
//   rotation or a size limit. One test installation reached 20 GB and 97% disk usage in two
//   weeks, and another reached 9.7 GB. Compose's `logging` limit applies to container output.
// revisar em: 2027-05-26
import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { REPO_ROOT, asRecord, exists, expectClean, fixture, read } from "./_lib";

const COMPOSE = "deploy/docker-compose.yml";
const LOGGER = "deploy/asterisk/logger.conf";
const LOGGER_MOUNT = "./asterisk/generated/logger.conf:/etc/asterisk/logger.conf:ro";
// Console writes to container output and syslog routes elsewhere. Any other channel name creates a
// file.
const NO_FILE = /^(console|syslog(\.\w+)?)$/;

function checkCompose(root: string): string[] {
  if (!exists(root, COMPOSE)) return [`${COMPOSE}: file is missing`];
  const violations: string[] = [];
  const services = asRecord(asRecord(parse(read(root, COMPOSE), { merge: true })).services);
  for (const [name, value] of Object.entries(services)) {
    const service = asRecord(value);
    const logging = asRecord(service.logging);
    const options = asRecord(logging.options);
    if (!["json-file", "local"].includes(String(logging.driver)) || !options["max-size"] || !options["max-file"]) {
      violations.push(`${COMPOSE}: \`${name}\` needs \`logging\` with the json-file or local driver, max-size, and max-file`);
    }
  }
  const volumes = asRecord(services.asterisk).volumes;
  if (!Array.isArray(volumes) || !volumes.includes(LOGGER_MOUNT)) {
    violations.push(`${COMPOSE}: \`asterisk\` must mount \`${LOGGER_MOUNT}\`. The image default writes messages.log`);
  }
  return violations;
}

function checkLogger(root: string): string[] {
  if (!exists(root, LOGGER)) return [`${LOGGER}: file is missing`];
  const violations: string[] = [];
  let section = "";
  for (const [index, raw] of read(root, LOGGER).split("\n").entries()) {
    const line = raw.replace(/;.*/, "").trim();
    const header = /^\[(.+)\]$/.exec(line);
    if (header) section = header[1] ?? "";
    else if (section === "logfiles" && line) {
      const channel = line.split(/\s*=>?\s*/)[0] ?? "";
      if (!NO_FILE.test(channel)) violations.push(`${LOGGER}:${index + 1}: channel \`${channel}\` writes to an unbounded file in the container`);
    }
  }
  return violations;
}

const check = (root: string): string[] => [...checkCompose(root), ...checkLogger(root)];

describe("logs-have-a-ceiling", () => {
  it("limits Docker logs per service and keeps Asterisk from writing a log file", () => {
    expectClean(
      check(REPO_ROOT),
      "Use `logging: *logging` (json-file with max-size and max-file) for every production Compose service. Route Asterisk logs only to container output (`console => ...` in deploy/asterisk/logger.conf), since a log channel written to a file can grow without limit.",
    );
  });

  it("rejects missing log limits, missing Asterisk logger.conf, and file channels, and accepts console and syslog", () => {
    expect(check(fixture("logs-have-a-ceiling"))).toEqual([
      "deploy/docker-compose.yml: `voice` needs `logging` with the json-file or local driver, max-size, and max-file",
      "deploy/docker-compose.yml: `routines` needs `logging` with the json-file or local driver, max-size, and max-file",
      "deploy/docker-compose.yml: `asterisk` needs `logging` with the json-file or local driver, max-size, and max-file",
      "deploy/docker-compose.yml: `asterisk` must mount `./asterisk/generated/logger.conf:/etc/asterisk/logger.conf:ro`. The image default writes messages.log",
      "deploy/asterisk/logger.conf:8: channel `messages.log` writes to an unbounded file in the container",
      "deploy/asterisk/logger.conf:9: channel `security` writes to an unbounded file in the container",
    ]);
  });
});
