// dono: Gonçalo Ferro
// motivo: The publishing workflow, installer and Compose each declared image addresses. CI used
//   X.Y.Z where the updater expected vX.Y.Z, so updates missed published images and built on
//   the VPS. The installer also recorded the `stable` channel instead of a version number.
// revisar em: 2027-05-11
// Review the WaCalls pin exception by 2027-02-13, or earlier when JotaDev66/WaCalls#69 ships.
import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { REPO_ROOT, asRecord, exists, expectClean, fixture, listFiles, read } from "./_lib";

const SOURCE = "deploy/images.env";
const COMPOSE = "deploy/docker-compose.yml";
const PUBLISH = ".github/workflows/publish-image.yml";
// The image address is used by publication, installation, and Compose.
const SIDES = [".github", "install", "deploy"];
const isText = (file: string): boolean => !/\.(png|jpe?g|gif|ico|webp|ulaw|wav|gz|zip)$/i.test(file);

function check(root: string): string[] {
  if (!exists(root, SOURCE)) return [`${SOURCE}: file is missing`];
  const prefix = /^DESKVOICE_IMAGE_PREFIX=(\S+)$/m.exec(read(root, SOURCE))?.[1];
  if (!prefix) return [`${SOURCE}: missing DESKVOICE_IMAGE_PREFIX=<address>`];
  const violations: string[] = [];
  const escaped = prefix.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  const pinnedWacalls = new RegExp(`${escaped}/wacalls@sha256:[0-9a-f]{64}`);
  for (const dir of SIDES) {
    for (const file of listFiles(root, dir, isText)) {
      const text = read(root, file);
      // The WaCalls fork shares the registry with Arcanex Voice but remains a separate image. Pin
      // it by digest so an Arcanex Voice fork changing its registry prefix still pulls the same
      // WaCalls image. Remove this exception once upstream publishes JotaDev66/WaCalls#69 and
      // Compose returns to the upstream image. Review by 2027-02-13 even if the PR has not
      // progressed.
      const own = text.split("\n").filter((line) => !pinnedWacalls.test(line)).join("\n");
      if (file !== SOURCE && own.includes(prefix)) violations.push(`${file}: duplicates \`${prefix}\`, which belongs only in ${SOURCE}`);
      // Channel tags are not allowed in Compose defaults or installer-recorded versions. Exempt
      // installer tests because they deliberately reproduce a legacy channel-based installation.
      if (!file.startsWith("install/test/") && /DESKVOICE_VERSION[^\n]*\bstable\b/.test(text)) violations.push(`${file}: uses the \`stable\` channel as the installation version`);
    }
  }
  if (exists(root, COMPOSE)) {
    const services = asRecord(asRecord(parse(read(root, COMPOSE), { merge: true })).services);
    for (const [name, value] of Object.entries(services)) {
      const service = asRecord(value);
      const target = asRecord(service.build).target;
      if (typeof target !== "string") continue;
      const wanted = `\${DESKVOICE_IMAGE_PREFIX:-localhost}/deskvoice-${target}:\${DESKVOICE_VERSION:-dev}`;
      if (service.image !== wanted) violations.push(`${COMPOSE}: image for \`${name}\` is \`${String(service.image)}\`. Expected \`${wanted}\``);
    }
  }
  if (exists(root, PUBLISH) && /\/deskvoice-/.test(read(root, PUBLISH))) {
    violations.push(`${PUBLISH}: builds the image name manually. Use \`image_ref\` from install/_common.sh.`);
  }
  return violations;
}

describe("image-name-has-one-source", () => {
  it("uses one source for image addresses and one version format", () => {
    expectClean(
      check(REPO_ROOT),
      "Keep image addresses in deploy/images.env. Use `image_ref <service> <version>` from install/_common.sh in installer scripts and workflows. In Compose, use `${DESKVOICE_IMAGE_PREFIX:-localhost}/deskvoice-<target>:${DESKVOICE_VERSION:-dev}`. Store an X.Y.Z version or `local` and leave out channel tags.",
    );
  });

  it("rejects duplicate addresses, channels used as versions, malformed images, and manually assembled names", () => {
    expect(check(fixture("image-name-has-one-source"))).toEqual([
      ".github/workflows/publish-image.yml: duplicates `registro.example/projeto`, which belongs only in deploy/images.env",
      "install/_common.sh: duplicates `registro.example/projeto`, which belongs only in deploy/images.env",
      "install/_common.sh: uses the `stable` channel as the installation version",
      "deploy/docker-compose.yml: duplicates `registro.example/projeto`, which belongs only in deploy/images.env",
      "deploy/docker-compose.yml: uses the `stable` channel as the installation version",
      // O WaCalls por etiqueta reprova; o fixado por resumo (install/wacalls-pinned.sh) passa.
      "deploy/wacalls-tag.yml: duplicates `registro.example/projeto`, which belongs only in deploy/images.env",
      "deploy/docker-compose.yml: image for `panel` is `${DESKVOICE_IMAGE_PREFIX:-registro.example/projeto}/deskvoice-panel:${DESKVOICE_VERSION:-stable}`. Expected `${DESKVOICE_IMAGE_PREFIX:-localhost}/deskvoice-panel:${DESKVOICE_VERSION:-dev}`",
      "deploy/docker-compose.yml: image for `voice` is `${DESKVOICE_IMAGE_PREFIX:-localhost}/deskvoice-voz:${DESKVOICE_VERSION:-dev}`. Expected `${DESKVOICE_IMAGE_PREFIX:-localhost}/deskvoice-voice:${DESKVOICE_VERSION:-dev}`",
      ".github/workflows/publish-image.yml: builds the image name manually. Use `image_ref` from install/_common.sh.",
    ]);
  });

  it("rejects a missing source", () => {
    expect(check(fixture("docs-point-to-existing-files"))).toEqual(["deploy/images.env: file is missing"]);
  });
});
