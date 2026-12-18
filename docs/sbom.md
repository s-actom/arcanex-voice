# Software bill of materials (SBOM)

ARCANEX Voice publishes complete CycloneDX image SBOMs with each future release. They describe the
packages actually present in the distributed images and in the WaCalls image built from the
vendored source, per image and per architecture.

## Scope

Every distributed image is covered for both published architectures (`linux/amd64` and
`linux/arm64`):

| Image | Architecture-specific SBOM asset |
|---|---|
| panel | `sbom-deskvoice-panel-<version>-linux-<arch>.cdx.json` |
| voice | `sbom-deskvoice-voice-<version>-linux-<arch>.cdx.json` |
| routines | `sbom-deskvoice-routines-<version>-linux-<arch>.cdx.json` |
| laya | `sbom-deskvoice-laya-<version>-linux-<arch>.cdx.json` |
| wacalls | `sbom-deskvoice-wacalls-<version>-linux-<arch>.cdx.json` |

That is ten complete SBOM files per release (five images times two architectures). The SBOMs list
OS packages and the language packages that Trivy discovers in each image:

- the panel, voice and routines images contain Node.js/npm packages;
- the Laya image contains Python/pypi packages and the Debian OS packages of its base image;
- the WaCalls image contains the Go modules compiled into its binary and Alpine OS packages.

The panel image also includes the Node.js packages bundled by the standalone Next.js build; the
complete image SBOM covers what is actually shipped, not only the workspace lockfile.

These are artifact SBOMs, not source manifests. They reflect the final image filesystem, including
bundled dependencies and base-image OS packages.

## Generation and provenance

The publication workflow (`.github/workflows/publish-image.yml`) builds each image on its native
architecture runner. In the same build jobs, after the digests are pushed, the workflow:

1. installs the pinned official Trivy release (`0.70.0`) for the runner architecture with
   SHA-256 verification;
2. scans the pushed digest for each of `voice`, `routines`, `panel` and `laya` with
   `trivy image --image-src remote --format cyclonedx`;
3. scans the locally built WaCalls image for that architecture from `deploy/wacalls` with
   `trivy image --image-src docker --format cyclonedx`;
4. validates every file with `scripts/licenses/validate-sbom.mjs`, including the expected package
   ecosystems (`pkg:npm/`, `pkg:pypi/`, `pkg:golang/`, and OS packages);
5. uploads the architecture's five SBOM files as the `sboms-<arch>` workflow artifact.

WaCalls is built from vendored source on the operator's VPS (or during installation) rather than
pulled from a published image. Its CI SBOM comes from the same per-architecture build recipe used
for the verification build, so it covers the Go modules and Alpine packages that recipe produces.

The release job runs after both architectures pass public verification. It downloads both SBOM
artifacts, requires all ten expected files, validates each one again, and only then creates the
GitHub release with the deterministic asset names above. A missing image, failed scan, missing
SBOM or invalid SBOM fails the release job before the release is created.

The complete assets are attached to the GitHub release for that version; existing releases and
tags are not rewritten by this workflow.

## Supplementary Node.js assets

The release also carries two Node.js-source-scoped assets:

- `sbom-node-source-<version>.cdx.json` — the CycloneDX source inventory produced by
  `scripts/licenses/inventory.mjs` on the release runner;
- `THIRD_PARTY_LICENSES.txt` — the human-readable Node.js dependency notice bundle.

They are supplementary. The Node.js source inventory is single-platform, is generated from the
dependency tree rather than from each distributed image, and does not enumerate the WaCalls Go
modules or the Laya Python packages. Use the complete per-image SBOMs as the primary artifact
SBOMs. Licence texts and attribution remain in [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)
and inside the images.

## Validation

The validation script checks the CycloneDX structure (required fields, `metadata.component`,
component types, PURL shape, dependencies shape) and optional ecosystem requirements. It uses only
Node.js built-ins, so the same check runs in CI and locally:

```bash
node scripts/licenses/validate-sbom.mjs --require-purl pkg:npm/ --require-os \
  sbom-deskvoice-panel-1.0.0-linux-amd64.cdx.json
```

Use `--require-purl pkg:pypi/ --require-os` for `laya`, `--require-purl pkg:golang/ --require-os`
for `wacalls`, and `--require-purl pkg:npm/ --require-os` for `panel`, `voice` and `routines`.

## Limits

Trivy inventories packages whose metadata is discoverable in the image. A binary with no embedded
package metadata may be listed as an application component rather than expanded into its
libraries. The SBOM is a package inventory, not a vulnerability verdict and not a substitute for
the licence and notice files. CI generation is the authority; local scans with the same Trivy
version are useful for checking the pipeline shape, not for replacing a release artifact.
