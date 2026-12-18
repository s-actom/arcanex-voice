// dono: Gonçalo Ferro
// motivo: Production Compose used floating `postgres:17-alpine` and `caddy:2-alpine` tags.
//   Installations from the same commit could pick up different databases on different days.
//   The `Dockerfile` base (`node:22-alpine`) and the CI Postgres image had the same problem,
//   so releases could use a different Node build and CI could test a different database from production.
// revisar em: 2027-05-11
import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { REPO_ROOT, asRecord, exists, expectClean, fixture, jobs, listFiles, loadWorkflows, read } from "./_lib";

const COMPOSE = "deploy/docker-compose.yml";
// Match the digest at the end of the image name, directly or as a variable default
// (`${VAR:-nome@sha256:...}`).
const PINNED = /@sha256:[0-9a-f]{64}\}?$/;

function checkCompose(root: string): string[] {
  if (!exists(root, COMPOSE)) return [`${COMPOSE}: file is missing`];
  const violations: string[] = [];
  const services = asRecord(asRecord(parse(read(root, COMPOSE), { merge: true })).services);
  for (const [name, value] of Object.entries(services)) {
    const service = asRecord(value);
    // A service with `build` is a project image covered by image-name-has-one-source.
    if ("build" in service) continue;
    const image = typeof service.image === "string" ? service.image : "";
    if (!PINNED.test(image)) violations.push(`${COMPOSE}: image for \`${name}\` (\`${image}\`) is not pinned by digest`);
  }
  return violations;
}

/** Check the base of each stage. `FROM <estágio anterior>` and `FROM scratch` pull nothing. */
function checkDockerfiles(root: string): string[] {
  const violations: string[] = [];
  for (const file of listFiles(root, ".", (f) => /(^|\/)Dockerfile(\.[^/]+)?$/.test(f))) {
    const stages = new Set(["scratch"]);
    for (const [index, line] of read(root, file).split("\n").entries()) {
      const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
      if (!from) continue;
      const image = from[1] ?? "";
      if (!stages.has(image.toLowerCase()) && !PINNED.test(image)) violations.push(`${file}:${index + 1}: base image \`${image}\` is not pinned by digest`);
      if (from[2]) stages.add(from[2].toLowerCase());
    }
  }
  return violations;
}

/** Check images pulled by CI `services` and `container` so tests use the production version. */
function checkWorkflows(root: string): string[] {
  const violations: string[] = [];
  for (const { file, doc } of loadWorkflows(root)) {
    for (const [name, job] of jobs(doc)) {
      const containers: Array<[string, unknown]> = [
        ...Object.entries(asRecord(job.services)).map(([service, value]): [string, unknown] => [`services.${service}`, value]),
        ...("container" in job ? [["container", job.container] as [string, unknown]] : []),
      ];
      for (const [where, value] of containers) {
        const image = typeof value === "string" ? value : String(asRecord(value).image ?? "");
        if (!PINNED.test(image)) violations.push(`${file}: \`jobs.${name}.${where}\` uses \`${image}\` without a pinned digest`);
      }
    }
  }
  return violations;
}

const check = (root: string): string[] => [...checkCompose(root), ...checkDockerfiles(root), ...checkWorkflows(root)];

describe("third-party-images-are-pinned", () => {
  it("pins third-party images by digest in production Compose, Dockerfile bases, and CI jobs", () => {
    expectClean(
      check(REPO_ROOT),
      "Pin the exact version and digest as `name:1.2.3-alpine@sha256:<digest>`. Run `docker buildx imagetools inspect name:1.2.3-alpine`, use the Digest line for the multi-architecture index, and confirm the registry has that version.",
    );
  });

  it("rejects tags without digests and accepts digests in variable defaults and references to prior build stages", () => {
    expect(check(fixture("third-party-images-are-pinned"))).toEqual([
      "deploy/docker-compose.yml: image for `postgres` (`postgres:17-alpine`) is not pinned by digest",
      "deploy/docker-compose.yml: image for `caddy` (`caddy:2.11.9-alpine`) is not pinned by digest",
      "Dockerfile:1: base image `node:22-alpine` is not pinned by digest",
      "Dockerfile:7: base image `node:22.23.5-alpine` is not pinned by digest",
      "tools/Dockerfile.dev:1: base image `golang:1.25` is not pinned by digest",
      ".github/workflows/ci.yml: `jobs.db.services.postgres` uses `postgres:17-alpine` without a pinned digest",
      ".github/workflows/ci.yml: `jobs.build.container` uses `node:22` without a pinned digest",
    ]);
  });
});
