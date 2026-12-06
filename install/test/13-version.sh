#!/usr/bin/env bash
# Persist a version number instead of a channel. Find the latest release through tags in the clone.
# After the first release, build on the VPS only when requested.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"; E="$D/.env"; A="$D/app.env"
export DESKVOICE_DOMAIN="" DESKVOICE_ORG_NAME="Clínica Exemplo" DESKVOICE_OWNER_NAME="Ana Exemplo" DESKVOICE_OWNER_EMAIL=ana@exemplo.com.br DESKVOICE_OWNER_PASSWORD="senha-de-teste-123"
export DESKVOICE_HEALTH_TIMEOUT=0
echo 1 > "$FAKE_DIR/users_count"
printf 'asterisk|ok|PJSIP 20.20.1\n' > "$FAKE_DIR/voice_health"
printf '%s\n' 'panel|ok|respondendo' 'trunk|warn|sem linha' 'engine|warn|sem chave' > "$FAKE_DIR/panel_health"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"; cp "$FAKE_DIR/counts_backup" "$FAKE_DIR/counts_restore"
install() { : > "$FAKE_DIR/calls.log"; bash "$KIT/install.sh" --yes --force "$@" 2>&1; }
update() { : > "$FAKE_DIR/calls.log"; bash "$KIT/update.sh" --yes "$@" 2>&1; }
calls() { grep -c -- "$1" "$FAKE_DIR/calls.log"; }
version() { env_get "$E" DESKVOICE_VERSION; }
fresh() { rm -f "$E" "$A" "$D/migrate.env" "$D/docker-compose.override.yml"; }
# Read the image address from its canonical source without duplicating it in tests.
prefix="$(env_get "$REPO/deploy/images.env" DESKVOICE_IMAGE_PREFIX)"
check "images.env holds image addresses" test -n "$prefix"
with_versions() { printf '%s\n' v0.2.1-rc.1 v0.2.0 v0.1.0 > "$FAKE_DIR/git_tags"; }

# Use one version format and convert between the Git tag and the version number.
equal "Git tag normalizes to a version number" 0.3.0 "$(version_of_tag v0.3.0)"
equal "plain version number stays the same" 0.3.0 "$(version_of_tag 0.3.0)"
equal "version number formats as a Git tag" v0.3.0 "$(tag_of_version 0.3.0)"
check "accept a valid version number" is_version 0.3.0
check "accept a prerelease version" is_version 1.2.0-rc.1
refuse "reject a channel as a version number" is_version stable
refuse "version storage format omits the v prefix" is_version v0.3.0
refuse "reject a partial version number" is_version 0.3
equal "image name comes from the configured address with no v prefix in the version" "$prefix/deskvoice-panel:0.3.0" "$(image_ref panel 0.3.0)"
: > "$FAKE_DIR/git_tags"; equal "clone without a release tag has no published version" "" "$(latest_version)"
with_versions; equal "select the highest stable tag and exclude prereleases" 0.2.0 "$(latest_version)"

# Before the first release, build locally and avoid recording a channel.
: > "$FAKE_DIR/git_tags"
out="$(install)"; equal "install without a published version" 0 "$?"
equal "without a published version, record local instead of a channel" local "$(version)"
contains "without a published version, announce a local build" "$out" "has no published release yet"
equal "without a published version, build images locally" 1 "$(calls ' build panel voice routines')"
equal "without a published version, skip pulling unpublished images" 0 "$(calls ' pull -q panel')"
lacks "installations do not save their own copy of the image address" "$(cat "$E")" "DESKVOICE_IMAGE_PREFIX"
check "Compose uses the canonical image address" grep -q -- "--env-file $D/images.env --env-file $E" "$FAKE_DIR/calls.log"

# For a published release, persist the version number and pull the images without building.
fresh; with_versions
out="$(install)"; equal "install a published version" 0 "$?"
equal "record the latest version number" 0.2.0 "$(version)"
check "schedule the update agent during installation" test -f "$DESKVOICE_SYSTEMD_DIR/deskvoice-agent.timer"
check "generate the update agent secret during installation" test -n "$(env_get "$E" UPDATE_AGENT_TOKEN)"
contains "report the installed version" "$out" "Version: 0.2.0, the latest release"
equal "baixa as imagens" 1 "$(calls ' pull -q panel voice routines')"
equal "skip local build for a published version" 0 "$(calls ' build ')"
equal "check published versions before selecting a version" 1 "$(calls '^git .* fetch --tags')"
# Rerun the installer at the same version without network access. Version changes are handled by
# update.sh.
printf '%s\n' v0.3.0 v0.2.0 v0.1.0 > "$FAKE_DIR/git_tags"; touch "$FAKE_DIR/git_fetch_fail"
out="$(install)"; equal "reinstall with a recorded version exits with status 0 even if Git is offline" 0 "$?"
equal "reinstall preserves the version" 0.2.0 "$(version)"
rm "$FAKE_DIR/git_fetch_fail"

# A published release with an unavailable image produces a clear error and skips building.
fresh; with_versions; touch "$FAKE_DIR/pull_fail"
out="$(install)"; equal "image pull failure exits with an error" 1 "$?"
equal "image pull failure does not silently build" 0 "$(calls ' build ')"
equal "image pull failure leaves all services stopped" 0 "$(calls ' up -d')"
equal "image pull failure leaves the version unsaved" "" "$(version)"
contains "image pull failure shows Docker’s response" "$out" "manifest unknown"
contains "image pull failure gives the diagnostic command" "$out" "docker pull $prefix/deskvoice-panel:0.2.0"
contains "image pull failure explains how to request a local build" "$out" "bash install/install.sh --build"
# An explicit developer build stores the version as local.
out="$(install --build)"; equal "--build: instala" 0 "$?"
equal "--build saves local as the version" local "$(version)"
equal "--build builds images locally" 1 "$(calls ' build panel voice routines')"
equal "--build skips pulling Arcanex Voice images" 0 "$(calls ' pull -q panel')"
rm "$FAKE_DIR/pull_fail"
# Reject a pinned version with --build before writing anything so neither choice is silently
# ignored.
fresh; out="$(DESKVOICE_VERSION=0.2.0 install --build)"; equal "reject a requested version with --build" 1 "$?"
contains "name both options when rejecting a requested version with --build" "$out" "DESKVOICE_VERSION=0.2.0 and --build are mutually exclusive"
refuse "requested version with --build saves nothing" test -e "$E"
equal "requested version with --build performs only the Docker ownership query" 0 "$(grep -vc 'ps -a --filter label=' "$FAKE_DIR/calls.log")"

# Validate DESKVOICE_APPLY_UFW against yes before writing anything.
fresh; out="$(DESKVOICE_APPLY_UFW=talvez install)"; equal "reject invalid ufw value" 1 "$?"
contains "show the accepted ufw value" "$out" "DESKVOICE_APPLY_UFW=yes"
refuse "invalid ufw option writes nothing" test -e "$E"
touch "$FAKE_DIR/ufw_active"
out="$(DESKVOICE_APPLY_UFW=yes install)"; equal "ufw ativo e yes: instala" 0 "$?"
equal "active ufw with yes applies the telephony rules" 1 "$(calls '^ufw allow 5060/udp')"
contains "active ufw with yes reports applying the rules" "$out" "Applied ufw rules"
# Docker publishes ports outside ufw rules (measured in docs/fundacao/ufw-e-docker.md). Do not
# advertise those rules as protection or imply that omitting them makes calls silent.
contains "explain that ufw cannot filter Docker-published ports by itself" "$out" "does not filter ports published by Docker"
lacks "avoid claiming that omitting the firewall rule causes a silent call" "$out" "can connect without audio"
lacks "avoid calling rules necessary when they do not filter traffic" "$out" "Required rules"
out="$(install)"; equal "active ufw without a firewall option or terminal lets install finish" 0 "$?"
equal "active ufw without explicit configuration leaves rules untouched" 0 "$(calls '^ufw allow')"
contains "report that no ufw rules were applied" "$out" "Skipped ufw rules"
lacks "active ufw without explicit configuration does not promise a silent call" "$out" "can connect without audio"
contains "active ufw without explicit configuration points to DOCKER-USER and the provider firewall" "$out" "DOCKER-USER"
rm "$FAKE_DIR/ufw_active"
out="$(DESKVOICE_APPLY_UFW=yes install)"; equal "ufw inativo e yes: instala" 0 "$?"
contains "inactive ufw with yes reports that the option had no effect" "$out" "DESKVOICE_APPLY_UFW=yes had no effect"

# If version discovery fails, show the recovery command instead of falling back to a channel.
fresh; with_versions; touch "$FAKE_DIR/git_fetch_fail"
out="$(install)"; equal "offline Git exits with an error" 1 "$?"
contains "offline Git gives the diagnostic command" "$out" "fetch --tags origin"
contains "offline Git explains how to supply a version" "$out" "DESKVOICE_VERSION=<version> bash install/install.sh"
refuse "offline Git saves nothing" test -e "$E"
equal "offline Git pulls and starts nothing in Docker" 0 "$(grep -cE ' (pull|build|up) ' "$FAKE_DIR/calls.log")"
rm "$FAKE_DIR/git_fetch_fail" "$FAKE_DIR/git_tags"
out="$(install)"; equal "directory outside a Git checkout exits with an error" 1 "$?"
contains "directory outside a Git checkout explains how to supply a version" "$out" "DESKVOICE_VERSION=<version> bash install/install.sh"
refuse "directory outside a Git checkout saves nothing" test -e "$E"
out="$(DESKVOICE_VERSION=v0.3.0 install)"; equal "requested version allows install outside a Git checkout" 0 "$?"
equal "store the requested version number without v" 0.3.0 "$(version)"
out="$(DESKVOICE_VERSION=stable install)"; equal "reject a channel supplied as a version" 1 "$?"
contains "channel rejection explains valid versions" "$out" "DESKVOICE_VERSION"

# Dry run reports the version it would install without fetching or writing.
fresh; with_versions
out="$(install --dry-run)"; equal "dry run for a published version exits with status 0" 0 "$?"
contains "dry run reports the version it would pull" "$out" "download images for version 0.2.0"
equal "dry run does not fetch from the repository" 0 "$(calls '^git .* fetch')"
refuse "dry run writes nothing" test -e "$E"

# An installation predating the unified format has a recorded channel, locally built images, and a
# copied image address in .env. Reinstall and update converge to the version number.
legacy() {  # legacy <recorded version>
  fresh; with_versions
  write_env_files "http://203.0.113.10" 203.0.113.10 ":80" 10000 10200; apply_entry caddy ""
  env_set "$E" DESKVOICE_VERSION "$1"; env_set "$E" DESKVOICE_IMAGE_PREFIX "$prefix"
  secrets="$(secrets_now)"
}
secrets_now() { grep -hE '^(POSTGRES_PASSWORD|APP_DB_PASSWORD|SYSTEM_DB_PASSWORD|DESKVOICE_SECRET_KEY|INTERNAL_TOKEN|ARI_PASSWORD)=' "$E" "$A" "$D/migrate.env"; }
kept() { equal "$1: nenhum segredo mudou" "$secrets" "$(secrets_now)"; }
legacy stable
out="$(install)"; equal "reinstalar sobre canal: zero" 0 "$?"
equal "reinstall from a channel converges to a version number" 0.2.0 "$(version)"
lacks "reinstall from a channel removes the copied address from .env" "$(cat "$E")" "DESKVOICE_IMAGE_PREFIX"
equal "reinstall from a channel pulls images without building" "1 0" "$(calls ' pull -q panel') $(calls ' build ')"
kept "reinstalar sobre canal"
equal "reinstall from a channel stops no services and removes no volumes" 0 "$(grep -cE ' (down|volume|rm) ' "$FAKE_DIR/calls.log")"
check "reinstall from a channel applies migrations to the existing database" grep -q 'run --rm migrate' "$FAKE_DIR/calls.log"
# A failed image pull leaves the old installation intact.
legacy stable; touch "$FAKE_DIR/pull_fail"
out="$(install)"; equal "reinstall from a channel fails if an image is unavailable" 1 "$?"
equal "reinstall from a channel without an image preserves the recorded version" stable "$(version)"
equal "reinstall from a channel without an image starts nothing and runs no migrations" 0 "$(grep -cE ' (up -d|run --rm migrate|build) ' "$FAKE_DIR/calls.log")"
rm "$FAKE_DIR/pull_fail"

position() { grep -n -- "$1" "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1; }
legacy stable
out="$(update)"; equal "update from a channel exits with status 0" 0 "$?"
contains "update from a channel reports the previous channel" "$out" "Current: stable"
contains "updating from a channel targets the latest version number" "$out" "Target:  0.2.0"
equal "updating from a channel saves the version number" 0.2.0 "$(version)"
check "updating from a channel checks out the Git tag with a v prefix" grep -q 'checkout --quiet refs/tags/v0.2.0' "$FAKE_DIR/calls.log"
check "updating from a channel backs up before migrations" test "$(position ' pg_dump ')" -lt "$(position 'run --rm migrate')"
check "updating from a channel keeps the old image for rollback" grep -q "tag $prefix/deskvoice-panel:stable $prefix/deskvoice-panel:rollback" "$FAKE_DIR/calls.log"
equal "updating from a channel pulls images without building" "1 0" "$(calls ' pull -q panel') $(calls ' build ')"
lacks "updating from a channel removes the copied address from .env" "$(cat "$E")" "DESKVOICE_IMAGE_PREFIX"
kept "atualizar a partir de canal"
out="$(update)"; equal "already on the latest version exits with status 0" 0 "$?"
contains "already on the latest version reports no work needed" "$out" "already on version 0.2.0"

# Normalize a version saved with its Git tag’s v prefix by an early updater.
legacy v0.2.0
out="$(update)"; equal "a saved v prefix still allows updating" 0 "$?"
equal "normalize a saved tag to a plain version number" 0.2.0 "$(version)"
legacy v0.1.0
out="$(install)"; equal "reinstall with a saved v prefix exits with status 0" 0 "$?"
equal "reinstall with a saved v prefix keeps the same version without v" 0.1.0 "$(version)"

# The updater also converges installations built locally before the first release.
legacy local
out="$(update --to v0.1.0)"; equal "updating local to a requested v-prefixed version exits with status 0" 0 "$?"
equal "--to accepts a tag and saves the plain version number" 0.1.0 "$(version)"
out="$(update --to 0.2.0)"; equal "--to accepts a version number" 0 "$?"
equal "--to with a version number saves the number" 0.2.0 "$(version)"
refuse "--to rejects a nonexistent version" bash "$KIT/update.sh" --yes --to 9.9.9
refuse "--to rejects a channel" bash "$KIT/update.sh" --yes --to stable

# An update without an available image stops before touching the database, restores the checkout,
# and skips building.
legacy 0.1.0; touch "$FAKE_DIR/pull_fail"
out="$(update)"; equal "update without an image exits with an error" 1 "$?"
equal "update without an image preserves the version" 0.1.0 "$(version)"
equal "update without an image does not silently build" 0 "$(calls ' build ')"
equal "update without an image leaves the database and services untouched" 0 "$(grep -cE ' (run --rm migrate|up -d|stop) |rename to deskvoice' "$FAKE_DIR/calls.log")"
check "update without an image restores the original checkout" grep -q 'checkout --quiet main' "$FAKE_DIR/calls.log"
contains "update without an image reports that nothing changed" "$out" "The installation remains on version 0.1.0 and the database is unchanged"
contains "update without an image gives the diagnostic command" "$out" "docker pull $prefix/deskvoice-panel:0.2.0"
lacks "update without an image prevents a success message" "$out" "Atualizado para"
rm "$FAKE_DIR/pull_fail"

# Updating requires a published version. Report a network failure with the recovery command.
legacy local; : > "$FAKE_DIR/git_tags"
out="$(update)"; equal "update without a published version exits with an error" 1 "$?"
contains "update without a published version explains why" "$out" "There are no published releases to update to"
equal "update without a published version preserves the installed version" local "$(version)"
with_versions; touch "$FAKE_DIR/git_fetch_fail"
out="$(update)"; equal "update with Git offline exits with an error" 1 "$?"
contains "update with Git offline gives the diagnostic command" "$out" "fetch --tags origin"
# Install code and images from the same version. A checkout at main HEAD cannot install an earlier
# release image.
rm -f "$FAKE_DIR/git_fetch_fail"; fresh; with_versions; echo commit-da-ponta-da-main > "$FAKE_DIR/git_head"
out="$(install)"; equal "checkout on a different version skips install" 1 "$?"
contains "checkout on a different version gives the checkout command" "$out" "checkout v0.2.0 && bash install/install.sh"
contains "checkout on a different version suggests --build to run main explicitly" "$out" "--build"
equal "checkout on a different version pulls and starts nothing" 0 "$(calls ' pull \| up -d')"
out="$(install --build)"; equal "checkout on a different version with --build installs current worktree code" 0 "$?"
rm -f "$FAKE_DIR/git_head"

# On ARM, pull only releases whose registry index includes arm64. Releases before 0017 lack it. This
# fixture matches the index returned by ghcr.io, including attestations, with arm64 added.
arm64_index() {
  printf '%s\n' '{' '  "schemaVersion": 2,' '  "mediaType": "application/vnd.oci.image.index.v1+json",' '  "manifests": [' \
    '    { "digest": "sha256:aaa", "platform": { "architecture": "amd64", "os": "linux" } },' \
    '    { "digest": "sha256:bbb", "platform": { "architecture": "arm64", "os": "linux" } },' \
    '    { "digest": "sha256:ccc", "platform": { "architecture": "unknown", "os": "unknown" } }' '  ]' '}' > "$FAKE_DIR/registry_index"
}
manifest_asked() { calls "ghcr.io/v2/${prefix#ghcr.io/}/deskvoice-panel/manifests/$1"; }
fresh; with_versions
out="$(install)"; equal "x86_64: instala" 0 "$?"
equal "x86_64 skips querying the registry because every release provides amd64" 0 "$(calls 'ghcr.io')"
# An index with arm64 permits an image pull and installation as on amd64.
fresh; with_versions; arm64_index
out="$(FAKE_ARCH=aarch64 install)"; equal "ARM with an arm64 image installs successfully" 0 "$?"
equal "ARM with an arm64 image checks the release index" 1 "$(manifest_asked 0.2.0)"
check "ARM with an arm64 image uses an anonymous read token" grep -q "ghcr.io/token?scope=repository:${prefix#ghcr.io/}/deskvoice-panel:pull" "$FAKE_DIR/calls.log"
equal "ARM with an arm64 image saves the plain version number" 0.2.0 "$(version)"
contains "ARM with an arm64 image reports verification" "$out" "version 0.2.0 is available for arm64"
equal "ARM with an arm64 image pulls images" 1 "$(calls ' pull -q panel voice routines')"
equal "ARM with an arm64 image avoids building locally" 0 "$(calls ' build ')"
rm "$FAKE_DIR/registry_index"
# An index with amd64 only gives installer guidance instead of a Docker pull error.
fresh; with_versions
out="$(FAKE_ARCH=aarch64 install)"; equal "ARM without an arm64 image stops installation" 1 "$?"
contains "ARM without an arm64 image identifies the missing ARM image" "$out" "version 0.2.0 has no published image for ARM (aarch64)"
contains "ARM without an arm64 image suggests --build" "$out" "bash install/install.sh --build"
lacks "ARM without an arm64 image reports the installer message instead of an unexpected error" "$out" "Unexpected failure"
equal "ARM without an arm64 image pulls nothing" 0 "$(calls ' pull ')"
refuse "ARM without an arm64 image writes nothing" test -e "$E"
# A version explicitly requested but unknown to the registry gives the same guidance.
fresh; echo 404 > "$FAKE_DIR/registry_status"
out="$(DESKVOICE_VERSION=0.1.0 FAKE_ARCH=arm64 install)"; equal "ARM with a missing registry tag stops installation" 1 "$?"
contains "ARM with a missing registry tag uses the same installer message" "$out" "version 0.1.0 has no published image for ARM (arm64)"
rm "$FAKE_DIR/registry_status"
# If the registry does not respond, warn that its contents could not be checked and let the pull
# determine availability.
fresh; with_versions; touch "$FAKE_DIR/registry_down"
out="$(FAKE_ARCH=aarch64 install)"; equal "ARM with an unreachable registry continues" 0 "$?"
contains "ARM with an unreachable registry reports the unverified availability" "$out" "Could not check the registry for an ARM image for version 0.2.0"
rm "$FAKE_DIR/registry_down"
# Building the current ARM checkout deliberately skips querying the registry.
fresh
out="$(FAKE_ARCH=aarch64 install --build)"; equal "ARM with --build installs successfully" 0 "$?"
equal "ARM with --build records a local version" local "$(version)"
equal "ARM with --build builds locally" 1 "$(calls ' build panel voice routines')"
equal "ARM with --build does not pull Arcanex Voice images" 0 "$(calls ' pull -q panel voice routines')"
equal "ARM with --build skips querying the registry" 0 "$(calls 'ghcr.io')"
# On ARM, --to targeting a release without arm64 stops before backup and explains why.
legacy local
out="$(FAKE_ARCH=aarch64 update --to 0.1.0)"; equal "ARM update without an arm64 image exits with an error" 1 "$?"
contains "ARM update without an arm64 image names the missing image" "$out" "version 0.1.0 has no published image for ARM (aarch64)"
contains "ARM update without an arm64 image reports that nothing changed" "$out" "No changes were made. The installation remains on version local"
lacks "ARM update without an arm64 image reports the installer message instead of an unexpected error" "$out" "Unexpected failure"
equal "ARM update without an arm64 image skips backup, pull, and checkout" 0 "$(grep -cE ' (pg_dump|pull) |checkout' "$FAKE_DIR/calls.log")"
equal "ARM update without an arm64 image preserves the installed version" local "$(version)"
legacy local; arm64_index
out="$(FAKE_ARCH=aarch64 update --to 0.2.0)"; equal "ARM update with an arm64 image exits with status 0" 0 "$?"
equal "ARM update with an arm64 image queries the target version’s index" 1 "$(manifest_asked 0.2.0)"
equal "ARM update with an arm64 image records the plain version number" 0.2.0 "$(version)"
rm "$FAKE_DIR/registry_index"
finish
