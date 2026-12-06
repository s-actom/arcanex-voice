#!/usr/bin/env bash
# Update Arcanex Voice. The updater verifies a backup first and rolls back if the new version is unhealthy.
#
#   bash install/update.sh             update to the latest release
#   bash install/update.sh --to 0.3.0   update to a specific version
#   --yes                              skip the confirmation prompt
#
# The updater prints the current and target versions, verifies the backup, applies migrations,
# and checks health. If an essential service fails, it restores the prior version and database.
#
# If the target images cannot be downloaded, the update stops before changing the installation.
# The updater only uses published images.
#
# The installed updater chooses the target, creates the backup, checks out the new code, and
# hands off to the target version's update.sh with --resume. That runs configuration migrations
# and other setup from the target version instead of the old script already in memory.
# The previous version sets DESKVOICE_UPDATE_* variables, so preserve existing names and meaning
# and give any new variable a default.
#
#
# or change their meaning. New variables need a default.
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

# Bash reads the script incrementally and checkout can replace it during an update. Put the entire
# script in a function so Bash reads it before the update begins.
# shellcheck disable=SC2034  # confirm() in _common.sh reads ASSUME_YES.
main() {

target=""; ASSUME_YES=0; resume=0
while [ $# -gt 0 ]; do
  case "$1" in
    --to) target="${2:-}"; shift ;;
    --yes|-y) ASSUME_YES=1 ;;
    # Internal entry point for handing off from the previous release's updater.
    --resume) resume=1 ;;
    -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $1." "Use --to <version>, --yes, or both." ;;
  esac
  shift
done
require_install
docker info >/dev/null 2>&1 || die "Could not reach Docker." "Check if Docker is running with sudo systemctl start docker."

is_git=0; if is_clone; then is_git=1; fi
previous_commit=""; backup_dir=""; entry_was_ok=0

if [ "$resume" = 1 ]; then
  # The previous updater already backed up the installation, switched the code, and performed preflight
  # checks.
  current="${DESKVOICE_UPDATE_FROM:-}"; previous_commit="${DESKVOICE_UPDATE_FROM_REF:-}"
  backup_dir="${DESKVOICE_UPDATE_BACKUP:-}"; entry_was_ok="${DESKVOICE_UPDATE_ENTRY_WAS_OK:-0}"
  target="$(version_of_tag "$target")"
  { [ -n "$current" ] && is_version "$target" && [ -f "$backup_dir/manifest.txt" ]; } \
    || die "--resume is for internal updater use and requires the original version, target version, and backup." "Run without this option: bash install/update.sh"
else

# The recorded version can be a number, `local` for images built here, or an older tag or channel.
# Converge whenever it differs from the target.
current="$(env_get "$ENV_FILE" DESKVOICE_VERSION)"

step "Versions"
if [ -z "$target" ]; then
  [ "$is_git" = 1 ] || die "Could not find the latest release because this directory is not a Git checkout." "Specify a version: bash install/update.sh --to <version>"
  fetch_versions || die "Could not look up published releases." "Check the VPS connection with git -C $REPO_DIR fetch --tags origin, or specify the version with bash install/update.sh --to <version>."
  target="$(latest_version)"
  [ -n "$target" ] || die "There are no published releases to update to." "Run again after a release is published, or specify one with bash install/update.sh --to <version>."
fi
# Accept the version number (0.3.0) or Git tag (v0.3.0) and use the bare number from here.
target="$(version_of_tag "$target")"
is_version "$target" || die "Invalid version '$target'." "Enter a version number such as 0.3.0."
target_tag="$(tag_of_version "$target")"
info "Current: $current"
info "Target:  $target"
if [ "$current" = "$target" ]; then
  # Install the agent for updates from releases that did not have it.
  converge_agent
  # Create any missing WhatsApp service keys.
  converge_whatsapp_keys
  ok "This installation is already on version $target."
  exit 0
fi

if [ "$is_git" = 1 ]; then
  [ -z "$(git -C "$REPO_DIR" status --porcelain --untracked-files=no)" ] \
    || die "The checkout has local edits that the update could overwrite." "Check git status. Save or revert your edits before trying again."
  previous_commit="$(git -C "$REPO_DIR" symbolic-ref -q --short HEAD || git -C "$REPO_DIR" rev-parse HEAD)"
  git -C "$REPO_DIR" fetch --tags --quiet origin || warn "Could not fetch releases from GitHub. Continuing with the local tags."
  git -C "$REPO_DIR" rev-parse --verify --quiet "refs/tags/$target_tag" >/dev/null \
    || die "Version $target does not exist in this repository. Tag $target_tag is missing." "List versions with git tag --list and run again with --to <version>."
fi
# On ARM, check that the target publishes an arm64 image before taking a backup. Releases before 0017
# do not have one. This produces a clear error before Docker tries to pull.
arch="$(uname -m)"
case "$arch" in aarch64|arm64)
  arm64_rc=0; published_arm64 "$target" || arm64_rc=$?
  case "$arm64_rc" in
    0) ;;
    1) die "$(no_arm64_image "$target" "$arch") No changes were made. The installation remains on version $current." "Update to a release with an ARM image, or build $target on this machine with: git -C $REPO_DIR checkout $target_tag && bash install/install.sh --build" ;;
    *) warn "Could not check the registry for an ARM image for version $target. If the download fails, the installation will stay on its current version." ;;
  esac ;;
esac
missing_network="$(missing_proxy_network)"
[ -z "$missing_network" ] || die "The configured proxy network $missing_network is missing. Services could not start after the update without it. No changes were made." "Start the other system to recreate the network, then try again. To remove the network mapping, run DESKVOICE_PROXY_NETWORK=off bash install/install.sh."
confirm "Update from $current to $target? The updater backs up first and rolls back if the update fails." \
  || die "Update canceled. No changes were made." "Run the updater again when ready."

step "Creating a backup before updating"
# For a panel-requested update, back up after the agent claims the request. The agent starts this
# script with the request in `running`. Rollback restores this database, so it must include the running
# request for the agent to complete afterward.
backup_dir="$(bash "$KIT_DIR/backup.sh" | tee /dev/stderr | tail -n 1)" \
  || die "Backup failed. The update did not start and no changes were made." "Resolve the backup error with bash install/backup.sh, then run the updater again."
[ -f "$backup_dir/manifest.txt" ] || die "The backup manifest is missing from '$backup_dir'. A verified backup is required." "Run bash install/backup.sh and check the error."

# Tag the running images for rollback so it needs neither a download nor a build.
for service in $APP_SERVICES; do
  docker tag "$(image_ref "$service" "$current")" "$(image_ref "$service" rollback)" 2>/dev/null || true
done
fi   # End of steps run only by the previous version.

apply_version() {  # apply_version <version> <source commit or tag>
  if [ "$is_git" = 1 ] && [ -n "$2" ]; then git -C "$REPO_DIR" checkout --quiet "$2" || return 1; fi
  env_set "$ENV_FILE" DESKVOICE_VERSION "$1"
}
# An entry point that is already unreachable, for example because a certificate is pending, should not
# trigger rollback on its own. If an entry point that responded before the update stops responding,
# roll back. Match only its health line. The health exit status is also 2 for unrelated failures such
# as a trunk rejected by the carrier. With pipefail, that status made this test falsely report the
# entry point as already down and disabled rollback for regressions.
entry_ok() {
  local report re='"id":"entry"[^}]*"status":"ok"'
  report="$(NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" --json 2>/dev/null || true)"
  [[ "$report" =~ $re ]]
}
wait_healthy() {
  local waited=0 timeout="${DESKVOICE_HEALTH_TIMEOUT:-240}"
  until NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" --essential >/dev/null 2>&1 && { [ "$entry_was_ok" = 0 ] || entry_ok; }; do
    [ "$waited" -lt "$timeout" ] || return 1
    sleep 5; waited=$((waited + 5))
  done
}
roll_back() {  # roll_back "<o que falhou>"
  fail "$1"
  step "Rolling back to version $current"
  NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" --essential 2>&1 | sed 's/^/  /' >&2 || true
  local problems=""
  apply_version "$current" "$previous_commit" || problems="$problems could not check out the previous commit $previous_commit;"
  # Render the previous release's Asterisk templates in a subshell so failure can be reported without
  # aborting rollback. Use --rollback because older releases may have no modules.conf or logger.conf
  # template. Run the restored release's wait_healthy in a new Bash process so it reads the file on
  # disk.
  ( render_asterisk_config --rollback ) >/dev/null 2>&1 || problems="$problems could not regenerate Asterisk configuration for $current;"
  for service in $APP_SERVICES; do
    docker tag "$(image_ref "$service" rollback)" "$(image_ref "$service" "$current")" 2>/dev/null || true
  done
  # Restore the backed-up database in case the new release already applied migrations.
  bash "$KIT_DIR/restore.sh" --yes "$backup_dir" || problems="$problems database restore failed;"
  dc up -d --remove-orphans >/dev/null 2>&1 || problems="$problems services failed to start;"
  # Restart the existing Caddy to pick up the restored Caddyfile.
  dc restart caddy >/dev/null 2>&1 || true
  # Have Asterisk read the previous release configuration rendered above.
  converge_asterisk
  if [ -z "$problems" ] && wait_healthy; then
    die "The update to $target failed and rolled back to version $current. The database was restored from $backup_dir. The services are responding." "Changes made during the update attempt were lost. Run bash install/diagnose.sh and attach the report to an issue about the rollback from $target."
  fi
  die "The update to $target failed, and rollback to $current did not complete:${problems:- the previous version did not respond after rollback.}" "Your data is in the backup at $backup_dir. Run bash install/diagnose.sh and share the report when asking for help before making other changes."
}
# Old releases leave about 2 GB of unused images. Remove them only after verification and after
# removing the temporary `rollback` tag, which this update uses for recovery. Keep the running and
# immediately previous release images for offline rollback. A previous `local` build can be removed
# after switching to published images. Use only the three exact project image names and ordinary
# `docker rmi`, which refuses images still in use. Warn if removal fails.
# Third-party images such as WAHA, WaCalls and Caddy can also remain after changing the pinned digest
# (issue #163; WAHA can use over 3 GB). Remove only an exact digest from this project's previous
# Compose file that the new release no longer pins. Leave images referenced by containers alone. Unlike
# project images, these previous third-party images must be pulled again to roll back. Use `docker rmi`
# without force, and warn on failure. Never prune.
pinned_images() { sed -nE 's/^[[:space:]]*image:[[:space:]]*(\$\{[A-Z_]+:-)?([^}[:space:]]+@sha256:[0-9a-f]{64})\}?[[:space:]]*$/\2/p' | sort -u; }
remove_unpinned_images() {
  local before after ref out removed=""
  [ -n "$previous_commit" ] || return 0
  before="$(git -C "$REPO_DIR" show "$previous_commit:deploy/docker-compose.yml" 2>/dev/null | pinned_images)"
  after="$(pinned_images < "$DEPLOY_DIR/docker-compose.yml")"
  for ref in $before; do
    if printf '%s\n' "$after" | grep -qxF "$ref"; then continue; fi
    if out="$(docker rmi "$ref" 2>&1)"; then removed="$removed $ref"; continue; fi
    case "$out" in
      *"No such image"*) ;;
      *) warn "The update completed, but unused image $ref could not be removed. Check for containers using it with: docker ps -a --filter ancestor=$ref" ;;
    esac
  done
  [ -n "$removed" ] || return 0
  ok "Removed third-party images no longer used by version $target to free disk space:"
  for ref in $removed; do info "  $ref"; done
  info "Rolling back to $current requires an internet connection to download them again."
}

remove_old_images() {
  local service repo tags tag ref removed="" local_removed=0
  for service in $APP_SERVICES; do
    repo="$(image_repo "$service")"
    if ! tags="$(docker image ls --format '{{.Tag}}' "$repo" 2>/dev/null)"; then
      warn "Could not list old images for $repo. They will remain on disk."; continue
    fi
    for tag in $tags; do
      if [ "$tag" = "$target" ] || [ "$tag" = "<none>" ]; then continue; fi
      if [ "$tag" = "$current" ] && [ "$current" != "$LOCAL_VERSION" ]; then continue; fi
      ref="$(image_ref "$service" "$tag")"
      if docker rmi "$ref" >/dev/null 2>&1; then
        removed="$removed $ref"
        if [ "$tag" = "$LOCAL_VERSION" ]; then local_removed=1; fi
      else
        warn "The update completed, but the old image $ref could not be removed. Check for containers using it with: docker ps -a --filter ancestor=$ref"
      fi
    done
  done
  [ -n "$removed" ] || return 0
  ok "Removed old Arcanex Voice images to free disk space:"
  for ref in $removed; do info "  $ref"; done
  if [ "$current" != "$LOCAL_VERSION" ]; then info "The image for $current stays on disk for an offline rollback."; fi
  if [ "$local_removed" = 1 ]; then
    info "Removed the locally built image. The installation now runs the published $target image. To use a local build again, run bash install/install.sh --build."
  fi
}

if [ "$resume" = 0 ]; then
  if entry_ok; then entry_was_ok=1; fi
  step "Switching to version $target"
  if [ -n "$previous_commit" ]; then
    git -C "$REPO_DIR" checkout --quiet "refs/tags/$target_tag" || die "Could not check out version $target. No changes were made. The installation remains on version $current." "Check git -C $REPO_DIR status and try again."
    # The target code is now on disk. Check that its updater loads, then hand over. If it cannot load,
    # restore the previous code before changing anything else.
    if grep -q 'DESKVOICE_UPDATE_FROM' "$KIT_DIR/update.sh" 2>/dev/null; then
      if ! bash -n "$KIT_DIR/update.sh" || ! bash -n "$KIT_DIR/_common.sh"; then
        git -C "$REPO_DIR" checkout --quiet "$previous_commit" || true
        die "The updater for version $target could not load. See the syntax error above. No changes were made. The installation remains on version $current." "Open an issue with the original and target versions."
      fi
      export DESKVOICE_UPDATE_FROM="$current" DESKVOICE_UPDATE_FROM_REF="$previous_commit" DESKVOICE_UPDATE_BACKUP="$backup_dir" DESKVOICE_UPDATE_ENTRY_WAS_OK="$entry_was_ok"
      exec bash "$KIT_DIR/update.sh" --resume --to "$target" --yes
    fi
    # If the target predates handoff, continue with the updater already loaded in memory.
  fi
fi
env_set "$ENV_FILE" DESKVOICE_VERSION "$target"
# Create missing WAHA credentials for the panel, voice and routines while leaving activation to the
# operator. On ARM, set the WAHA image for Compose. Apply the same credential migration to WaCalls.
ensure_waha || true
ensure_wacalls || true
# Pull images before changing services or the database. If images are unavailable, restore the previous
# code instead of building locally.
# shellcheck disable=SC2086
if pull_output="$(dc pull -q $APP_SERVICES 2>&1)"; then ok "Pulled the images for version $target"
else
  printf '%s\n' "$pull_output" | tail -n 5 | sed 's/^/    /' >&2
  apply_version "$current" "$previous_commit" \
    || die "Could not pull the images for version $target or check out the previous commit $previous_commit." "Services are still on the previous version and the database is unchanged. Run git -C $REPO_DIR checkout $previous_commit, then bash install/diagnose.sh for a report to share when asking for help."
  die "Could not pull the images for version $target. See the Docker error above. The installation remains on version $current and the database is unchanged." "Check the VPS connection and ghcr.io status. If the version just shipped, wait a few minutes for the images. Try docker pull $(image_ref panel "$target") before rerunning bash install/update.sh."
fi
# Only pull the third-party WAHA image when the operator enabled WhatsApp. Pull it before database
# migrations so failure only requires reverting the version checkout, not a full rollback.
if whatsapp_enabled && ! pull_output="$(dc pull -q waha 2>&1)"; then
  printf '%s\n' "$pull_output" | tail -n 5 | sed 's/^/    /' >&2
  apply_version "$current" "$previous_commit" \
    || die "Could not pull the WhatsApp service image (WAHA) or check out the previous commit $previous_commit." "Services are still on the previous version and the database is unchanged. Run git -C $REPO_DIR checkout $previous_commit, then bash install/diagnose.sh for a report to share when asking for help."
  die "Could not pull the WhatsApp service image (WAHA). See the Docker error above. The installation remains on version $current and the database is unchanged." "Check the VPS connection and Docker Hub status. If Docker Hub rate-limited the download, wait an hour. Check disk space with df -h because the image uses about 3.2 GB. Then rerun bash install/update.sh."
fi
# If enabled, build WaCalls from pinned local source before changing the database.
if whatsapp_calls_enabled && ! pull_output="$(wacalls_build 2>&1)"; then
  printf '%s\n' "$pull_output" | tail -n 5 | sed 's/^/    /' >&2
  apply_version "$current" "$previous_commit" \
    || die "Could not build the WhatsApp calls image (WaCalls) or check out the previous commit $previous_commit." "Services are still on the previous version and the database is unchanged. Run git -C $REPO_DIR checkout $previous_commit, then bash install/diagnose.sh for a report to share when asking for help."
  die "Could not build the WhatsApp calls image (WaCalls). See the Docker error above. The installation remains on version $current and the database is unchanged." "Check Docker storage and the build output before rerunning bash install/update.sh."
fi
render_asterisk_config
# Move older installations to Caddy as the only published entry point, preserving the panel port.
# Current layouts do not change.
converge_entry
# Read all image addresses from deploy/images.env.
env_unset "$ENV_FILE" DESKVOICE_IMAGE_PREFIX
# The recreated panel receives the update agent secret when it starts.
ensure_agent_token || true

step "Applying database changes"
# shellcheck disable=SC2086
dc stop $APP_SERVICES >/dev/null 2>&1 || true
dc run --rm migrate || roll_back "Database migrations for version $target failed."
ok "Database updated"

step "Starting and checking services"
dc up -d --remove-orphans || roll_back "Services for version $target failed to start."
# Restart Caddy to read the new bind-mounted Caddyfile after the version checkout replaces it.
dc restart caddy >/dev/null 2>&1 || true
# Reload changed Asterisk configuration without dropping active calls when possible. converge_asterisk
# restarts only when a reload cannot apply the changes.
converge_asterisk
wait_healthy || roll_back "Version $target started, but an essential service stopped responding or the dashboard became unreachable at its previous address."

for service in $APP_SERVICES; do docker rmi "$(image_ref "$service" rollback)" >/dev/null 2>&1 || true; done
# Install the updater agent for older installs that lack it. Verify the schedule for others.
install_agent_schedule
ok "Updated to $target. All essential services are responding."
# Check the published port the operator actually uses and report the result. The earlier rollback check
# uses the entry point inside the container network.
probe_url="$(published_probe_url "$(env_get "$APP_ENV_FILE" PUBLIC_IP)")"
reach="$(probe_published "$probe_url")"
if [ "$reach" = 200 ]; then ok "The dashboard responds through the published port ($probe_url)"
elif [ -n "$reach" ]; then warn "Services respond, but the published dashboard port (${probe_url:-none}) did not answer this check (response: $reach). Open the dashboard in your browser and run bash install/healthcheck.sh."
else warn "The published dashboard port could not be checked because curl is unavailable. Try opening the dashboard in your browser."; fi
remove_old_images || warn "The update completed. Cleanup of old images stopped early."
remove_unpinned_images || warn "The update completed. Cleanup of third-party images stopped early."
# Keep this marker near the end because the panel displays only the output tail. It proves which
# updater version finished.
if [ "$resume" = 1 ]; then info "The updater from version $target took over the update from $current."; fi
info "Backup taken before the update: $backup_dir"
info "Full report: bash install/healthcheck.sh"
}
main "$@"
