# Vendored WaCalls source

This optional service builds locally from the pinned WaCalls source archive. The install kit activates it only on request. For local development, run `docker compose --profile whatsapp-calls build wacalls` with the deploy Compose file.

The archive contains unmodified build inputs from WaCalls commit `a6f66b912b6eb3e6970dae8b6460d54370426714`, Git tree `ac644dc28613f74df6cdbb6df6d5b0ccb512f072`. It includes `client/`, `cmd/`, `internal/`, `go.mod`, `go.sum`, and `LICENSE`. Release workflows and repository administration files are excluded. The upstream source archive SHA-256 was `df760362b80c4be3a7dbc5062b838790d948883b9eb95954de010d660f7f5578`. To reproduce the vendored snapshot, package those regular files in path order with original permissions, zero timestamps, and empty ownership metadata, then gzip without a filename or timestamp. The Dockerfile checks the resulting checksum in `source.sha256`.

WaCalls is MIT-licensed. Keep the upstream license and the MLow codec notice at `internal/voip/codec/mlow/LICENSE` when distributing the archive or container. The recipe uses the maintained dependency lock overlays in this folder and digest-pinned base images. The compiler and web bundler run on the build platform. The Go binary is compiled for the requested image architecture. Building or running the service does not fetch source from the original owner.

When the recipe, dependency lock overlays, or source archive changes, update the local image tag in `../docker-compose.yml` so an update can restore the previous image if it rolls back. The tag uses the first 12 hex characters of the source archive SHA-256, then the first 12 of the SHA-256 of the concatenated Dockerfile, go.mod, go.sum, and package-lock.json. The tag is local to the host and the Compose pull policy is `never`.

[Exact source revision](https://github.com/DeskLabs-OpenSource/WaCalls/commit/a6f66b912b6eb3e6970dae8b6460d54370426714)
