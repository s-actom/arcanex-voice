// dono: Gonçalo Ferro
// motivo: The release attaches complete SBOMs for every distributed image. A new image,
//   architecture or source must not silently drop out of SBOM coverage.
// revisar em: 2027-06-18
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { exists, read, REPO_ROOT } from "./_lib";

const WORKFLOW = ".github/workflows/publish-image.yml";

function expectedProcesses(): string[] {
  const common = read(REPO_ROOT, "install/_common.sh");
  const appServices = /^APP_SERVICES="([^"]+)"/m.exec(common)?.[1] ?? "";
  return [...appServices.split(/\s+/).filter(Boolean), "laya", "wacalls"].sort();
}

function matrixArches(): string[] {
  const doc = parse(read(REPO_ROOT, WORKFLOW), { merge: true }) as {
    jobs?: { build?: { strategy?: { matrix?: { include?: Array<{ arch?: string }> } } } };
  };
  return (doc.jobs?.build?.strategy?.matrix?.include ?? [])
    .map((entry) => entry.arch ?? "")
    .filter(Boolean)
    .sort();
}

describe("complete SBOM coverage in publish-image", () => {
  it("covers every distributed process for both published architectures", () => {
    expect(exists(REPO_ROOT, "docs/sbom.md")).toBe(true);
    expect(exists(REPO_ROOT, "scripts/licenses/validate-sbom.mjs")).toBe(true);
    expect(expectedProcesses()).toEqual(["laya", "panel", "routines", "voice", "wacalls"]);
    expect(matrixArches()).toEqual(["amd64", "arm64"]);
  });

  it("installs pinned Trivy and scans each per-architecture digest plus the local WaCalls image", () => {
    const workflow = read(REPO_ROOT, WORKFLOW);
    const installAt = workflow.indexOf("Install pinned Trivy release");
    const scanAt = workflow.indexOf("Generate complete CycloneDX SBOMs for this architecture");
    const mergeAt = workflow.indexOf("Collect image digests for merging");
    expect(installAt).toBeGreaterThan(-1);
    expect(scanAt).toBeGreaterThan(installAt);
    expect(mergeAt).toBeGreaterThan(scanAt);

    const install = workflow.slice(installAt, scanAt);
    expect(install).toMatch(/TRIVY_VERSION:\s*"0\.70\.0"/);
    expect(install).toMatch(/TRIVY_SHA256_LINUX_X64:\s*[0-9a-f]{64}/);
    expect(install).toMatch(/TRIVY_SHA256_LINUX_ARM64:\s*[0-9a-f]{64}/);
    expect(install).toContain("Linux-64bit");
    expect(install).toContain("Linux-ARM64");
    expect(install).toContain("sha256sum --check --strict");

    const scan = workflow.slice(scanAt, mergeAt);
    expect(scan).toContain("--format cyclonedx");
    expect(scan).toContain("--image-src remote");
    expect(scan).toContain("--image-src docker");
    expect(scan).toContain('wacalls="$(wacalls_image_ref)"');
    expect(scan).toContain('"${wacalls}"');
    expect(scan).toContain('"panel:${PANEL_REPO}:${PANEL_DIGEST}"');
    expect(scan).toContain('"voice:${VOICE_REPO}:${VOICE_DIGEST}"');
    expect(scan).toContain('"routines:${ROUTINES_REPO}:${ROUTINES_DIGEST}"');
    expect(scan).toContain('"laya:${LAYA_REPO}:${LAYA_DIGEST}"');
    expect(scan).toContain('sbom-deskvoice-${process}-${VERSION}-linux-${ARCH}.cdx.json');
    expect(scan).toContain("sbom-deskvoice-wacalls-${VERSION}-linux-${ARCH}.cdx.json");
    expect(scan).toContain("scripts/licenses/validate-sbom.mjs");
    for (const prefix of ["pkg:npm/", "pkg:pypi/", "pkg:golang/"]) {
      expect(scan).toContain(`--require-purl ${prefix}`);
    }
    expect(scan).toContain("--require-os");
    for (const process of expectedProcesses()) {
      expect(scan, `build job must scan ${process}`).toContain(process);
    }
    expect(workflow).toContain("name: sboms-${{ matrix.arch }}");
    expect(workflow).toContain("path: ${{ runner.temp }}/sboms");
  });

  it("validates every SBOM before creating the release and attaches deterministic assets", () => {
    const workflow = read(REPO_ROOT, WORKFLOW);
    const releaseAt = workflow.indexOf("  release:\n");
    expect(releaseAt).toBeGreaterThan(-1);
    const releaseJob = workflow.slice(releaseAt);
    expect(releaseJob).toContain("pattern: sboms-*");
    expect(releaseJob).toContain("merge-multiple: true");
    const validateAt = releaseJob.indexOf("Validate complete CycloneDX SBOMs");
    const createAt = releaseJob.indexOf('gh release create "v${VERSION}"');
    expect(validateAt).toBeGreaterThan(-1);
    expect(createAt).toBeGreaterThan(validateAt);

    const validation = releaseJob.slice(validateAt, createAt);
    const archesLine = /for arch in ([^;]+); do/.exec(validation)?.[1] ?? "";
    expect(archesLine.trim().split(/\s+/).sort()).toEqual(matrixArches());
    const processesLine = /for process in ([^;]+); do/.exec(validation)?.[1] ?? "";
    expect(processesLine.trim().split(/\s+/).sort()).toEqual(expectedProcesses());
    expect(validation).toContain("scripts/licenses/validate-sbom.mjs");
    expect(validation).toContain("--require-purl pkg:npm/");
    expect(validation).toContain("--require-purl pkg:pypi/");
    expect(validation).toContain("--require-purl pkg:golang/");
    expect(validation).toContain("--require-os");
    expect(validation).toContain("sbom-deskvoice-${process}-${VERSION}-linux-${arch}.cdx.json");
    for (const process of expectedProcesses()) {
      expect(validation, `release job must validate ${process}`).toContain(process);
    }

    const create = releaseJob.slice(createAt);
    expect(create).toContain('"${RUNNER_TEMP}/THIRD_PARTY_LICENSES.txt"');
    expect(create).toContain('"${RUNNER_TEMP}/sbom-node-source-${VERSION}.cdx.json"');
    expect(create).toContain('"${RUNNER_TEMP}"/sboms/sbom-deskvoice-*.cdx.json');
    expect(workflow).not.toContain("sbom.cdx.json");
  });
});
