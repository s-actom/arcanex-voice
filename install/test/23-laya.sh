#!/usr/bin/env bash
# Laya is available through a Compose profile (R12, slice 8a). Without a marker, installation and
# update neither pull nor start its image, so existing installations behave as before.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR
C="$REPO/deploy/docker-compose.yml"
export DESKVOICE_HEALTH_TIMEOUT=0
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"; cp "$FAKE_DIR/counts_backup" "$FAKE_DIR/counts_restore"

# ── O nome da imagem ──
equal "image_ref resolves the Laya image in the same way as other services" "$(image_prefix)/deskvoice-laya:1.2.3" "$(image_ref laya 1.2.3)"
lacks "exclude Laya from APP_SERVICES, the list pulled by the updater" " $APP_SERVICES " " laya "
equal "APP_SERVICES still contains the three main processes" "panel voice routines" "$APP_SERVICES"

# Verify the Laya service in Compose.
laya_block="$(awk '/^  laya:/ { on = 1; next } on && /^  [a-z-]+:/ { on = 0 } on' "$C")"
contains "Laya profile prevents pulling or starting the service by default" "$laya_block" 'profiles: ["laya"]'
# shellcheck disable=SC2016  # Match the literal Compose text.
contains "use the project image tagged with the release version" "$laya_block" 'image: ${DESKVOICE_IMAGE_PREFIX:-localhost}/deskvoice-laya:${DESKVOICE_VERSION:-dev}'
contains "build the image from deploy/laya/" "$laya_block" 'build: { context: ./laya, target: laya }'
lacks "Laya publishes no port" "$laya_block" "ports:"
lacks "Laya does not load app.env" "$laya_block" "env_file"
lacks "Laya receives no keys or secrets" "$laya_block" "KEY"
contains "Laya has a memory cap" "$laya_block" "mem_limit: 3g"
# shellcheck disable=SC2016  # Match the literal Compose text.
contains "Laya has a CPU cap with a default" "$laya_block" 'cpus: "${LAYA_CPUS:-3}"'
contains "Laya has a health check" "$laya_block" "healthcheck:"
contains "Laya runs only on the internal network" "$laya_block" "networks: [internal]"
lacks "Laya mounts no volume" "$laya_block" "volumes:"

# An update does not enable Laya automatically.
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.2.0 --yes 2>&1)"; equal "update exits with status 0" 0 "$?"
contains "update pulls the three main processes" "$(grep ' pull ' "$FAKE_DIR/calls.log")" "pull -q panel voice routines"
# Strip paths from logged commands before searching so a directory containing “laya” does not fail
# the test.
calls="$(cat "$FAKE_DIR/calls.log")"; calls="${calls//"$SANDBOX"/}"; calls="${calls//"$REPO"/}"
lacks "update does not pull, build, or start Laya" "$calls" "laya"
lacks "update leaves the Laya profile disabled" "$calls" "--profile laya"
lacks "update leaves the Laya marker absent" "$(cat "$DESKVOICE_DEPLOY_DIR/.env")" "LAYA"

finish
