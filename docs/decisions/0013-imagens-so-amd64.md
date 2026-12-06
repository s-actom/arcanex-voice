<a name="0013-imagens-publicadas-só-para-amd64"></a>

# 0013: Publish amd64 images only

- **Status:** Accepted from 0.1.0, then superseded by [0017](0017-imagens-para-amd64-e-arm64.md)
  on November 14, 2026, following the arm64 request in upstream issue #120.
- **Date:** November 11, 2026, in PR #10. Recorded November 12, 2026.
- **Decision maker:** The implementer responded to review in the second commit of PR #10. The
  owner merged it. The foundation review's item 12.5 required a written decision before removing a declared architecture.

<a name="contexto"></a>

## Context

Before PR #10, `publish-image.yml` built `panel`, `voice`, and `routines` for
`linux/amd64,linux/arm64` in the same step. An amd64 GitHub runner used QEMU for arm64, within a
60-minute limit. No release ran this way. Version 0.1.0 shipped for amd64 only.

Emulation made steps like `pnpm install` and `next build` slower than native builds. An arm64
timeout failed the combined step, leaving a Git tag and changelog entry without images, even for
amd64. The team had not measured whether arm64 under QEMU fit in 60 minutes.

<a name="decisão"></a>

## Decision

At this stage, the workflow declared `platforms: linux/amd64` and the README reflected that.
ARM owners could build images on their VPS with `bash install/install.sh --build`. Without
that flag, the installer identified arm64 and printed the command. Local builds used terminal
updates. The panel updater pulled published images. See [decision 0010](0010-atualizar-pela-tela.md).

<a name="alternativas"></a>

## Alternatives

| Alternative | Design | Why it was deferred |
|---|---|---|
| Native ARM runner and merged manifest | One runner per architecture, push by digest, then merge with `docker buildx imagetools create` | Adds a job, manifest work, and verification. The project still had to decide whether to release if one architecture fails |
| Separate QEMU job | Emulate arm64 in a job that does not block amd64 | Retains a slow, unmeasured build. ARM support would appear and disappear across releases |
| Extend the limit for the combined build | Keep one step with more time | An arm64 failure still blocks the amd64 image |

<a name="consequências"></a>

## Consequences

An arm64 VPS such as Ampere or Graviton builds images locally, which takes extra time, memory,
and disk. Those costs were unmeasured. The Dockerfile base is pinned by Node version and digest
and already includes arm64. The build host is the difference.

<a name="quando-revisar"></a>

## Review triggers

Review when someone requests arm64 images, reports an ARM installation, or when GitHub offers a
free ARM runner for the repository. Issue #120 requested it for Oracle Ampere A1. The team later
confirmed `ubuntu-24.04-arm` for public repositories and adopted it in [0017](0017-imagens-para-amd64-e-arm64.md).
The original review deadline was May 12, 2027.
