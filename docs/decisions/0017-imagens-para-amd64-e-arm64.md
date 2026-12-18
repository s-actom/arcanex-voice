<a name="0017-as-imagens-publicadas-atendem-amd64-e-arm64"></a>

# 0017: Publish images for amd64 and arm64

- **Status:** Proposed on November 14, 2026, to take effect when the PR merged. Supersedes [0013](0013-imagens-so-amd64.md).
- **Decision maker:** Maintainers, who decide the release architectures and publication workflow
  under [governance](../../GOVERNANCE.md). um contribuidor proposed the change in upstream PR #228
  after [issue #120](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/120). Review added the
  installer check for the ARM manifest before pulling.

<a name="contexto"></a>

## Context

Decision 0013 limited images to `linux/amd64` until an arm64 request and a free native ARM runner
became available. Issue #120 described an Oracle Cloud Ampere A1 VM (aarch64, 2 OCPUs, 12 GB, free
plan) running DeskcommCRM from published arm64 images. The phone system needed `--build` on that
host. Voice and routines images were about 940 MB each in the [real installation record](../fundacao/instalacao-real.md).
Build time and memory on ARM were unmeasured, and the request sought to keep that build off a production CRM host.

GitHub's January 16, 2025 announcement documented free `ubuntu-24.04-arm` and `ubuntu-22.04-arm`
runners for public repositories. This proposal did not run a build on either. The
[`Dockerfile`](../../Dockerfile) base `node:22.23.5-alpine@sha256:1314fb30…` listed
`linux/arm64/v8` in `docker buildx imagetools inspect`. The pinned Postgres, Caddy, Asterisk, and
WaCalls images used then also had arm64. WAHA already used a separate ARM image through
`WAHA_IMAGE_ARM64`. See [0012](0012-whatsapp-por-qr-code.md).

<a name="decisão"></a>

## Decision

Publish `linux/amd64` and `linux/arm64` under the same `X.Y.Z` tag, starting with the first
release using the new workflow. ARM installs can pull the image when the release has one.

1. **Build natively on each architecture.** In `publish-image.yml`, use `ubuntu-latest` for amd64
   and `ubuntu-24.04-arm` for arm64. Neither uses QEMU.
2. **Build in parallel.** Give each 90 minutes and use `fail-fast: false` to retain both logs.
3. **Push by digest, then merge manifests.** Each job pushes the three images by digest and
   uploads an artifact with those digests. The `merge` job creates a tagged index for both with
   `docker buildx imagetools create --tag`. Putting the same tag on both jobs would let the last
   job overwrite the other. The intended result is a flat index with one manifest per platform
   plus attestations, checked against a local `registry:2` instance.
4. **Publish the tag only when both builds exist.** The `merge` job fails on a missing digest.
   `verify-public` checks each index for both platforms before creating the release. Intermittent
   arm64 support would break installations that assume a newer release has ARM images.
5. **Keep the existing release trigger.** Publish from a `vX.Y.Z` tag on `main`, use image tag
   `X.Y.Z`, check public visibility, and create the release last. Routine pushes do not publish.
6. **Check ARM availability before pulling.** On arm64, `install.sh` and `update.sh` request
   the image index with anonymous registry read access, as `docker pull` does. Versions before
   this change remain valid `--to` and `DESKVOICE_VERSION` values, but those without `linux/arm64`
   stop with `--build` instructions before downloading and, for updates, before backup. If the
   registry is unreachable, warn and proceed to a pull, which reports its own failure. At the
   time of this decision, amd64 was available for every published version. `--build` remains available for local source.
7. **Build locally for the host only.** `pnpm`, `docker compose build`, and `--build` use the
   host architecture. The CI installation check stays as before.

<a name="alternativas"></a>

## Alternatives

| Alternative | Reason for declining |
|---|---|
| QEMU ARM job on a separate amd64 runner | Still incurs slower, unmeasured emulation when free native ARM runners are available |
| Build both platforms in one job | One becomes emulated and a failure kills both builds and shares one log |
| Separate architecture tags (`X.Y.Z-amd64`, `X.Y.Z-arm64`) | Leaves two registry tags the installer never requests |
| Publish amd64 when arm64 fails | ARM support would appear and disappear across releases |
| Keep local ARM builds | The original request sought to avoid building the roughly 940 MB voice and routines images on an active CRM host |

<a name="consequências"></a>

## Consequences

- A failed ARM build postpones the release for all platforms. This accepts the release-level
  dependency that decision 0013 avoided. Separate jobs improve logs and build time.
- To drop arm64 for a version, change the build matrix and the manifest verification through a
  new decision. The installer will reject a missing ARM image with instructions.
- For a transient ARM runner, network, or registry failure, read `build (arm64)` and rerun
  failed jobs. The amd64 digest artifact expires after a day. After expiry, rerun the whole
  workflow to regenerate digests. Until `merge` sets the tag, repeat publication by digest
  does not overwrite that tag. If ARM code fails, fix it in a PR and issue a new version. The
  older Git tag may remain without images or a release. At the time of this proposal, a fresh
  installation could select that tag and fail before downloading or during the pull. These
  recovery paths had not been exercised.
- The workflow adds a probe, two builds, merge, public verification, and release, with a
  one-day digest artifact.
- ARM build time on a native runner had not been measured. If a release exceeds 90 minutes,
  adjust the ARM job limit.
- The registry keeps separate layers per architecture because the Node base differs. Shared
  layers between voice and routines are still checked per architecture.
- An ARM installation using `--build` and version `local` can move to a published ARM build
  with `bash install/update.sh --to VERSION`. If the release has no ARM image, it stops before
  backup. No real ARM installation had exercised this path.
- No release ran the new publication workflow during this proposal.

<a name="quando-revisar"></a>

## Review triggers

Read Actions timings after the first real ARM publication. If the ARM build has little headroom
after 60 minutes, revisit its limit and cache. Use the first reported real ARM installation to
measure memory, disk, and time. The review deadline was May 14, 2027.
