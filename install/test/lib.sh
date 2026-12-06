#!/usr/bin/env bash
# Test helpers for temporary directories, executable stubs, and assertions.
# Each test sources these helpers and ends by calling finish.
set -uo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$TEST_DIR/.." && pwd)"
REPO="$(cd "$KIT/.." && pwd)"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/deskvoice-test.XXXXXX")"
trap '[ -n "$SANDBOX" ] && [ -d "$SANDBOX" ] && rm -rf "$SANDBOX"' EXIT

export FAKE_DIR="$SANDBOX/fake"
export DESKVOICE_DEPLOY_DIR="$SANDBOX/deploy"
export DESKVOICE_BACKUP_DIR="$SANDBOX/backups"
export NO_COLOR=1
# Store scheduler files in the sandbox to keep the host's systemd and cron state isolated.
export DESKVOICE_SYSTEMD_DIR="$SANDBOX/systemd" DESKVOICE_SYSTEMD_RUN_DIR="$SANDBOX/systemd-run" DESKVOICE_CRON_DIR="$SANDBOX/cron.d"
export PATH="$TEST_DIR/fake:$PATH"
mkdir -p "$FAKE_DIR" "$DESKVOICE_DEPLOY_DIR" "$DESKVOICE_SYSTEMD_DIR" "$DESKVOICE_SYSTEMD_RUN_DIR"
cp -R "$REPO/deploy/asterisk" "$DESKVOICE_DEPLOY_DIR/asterisk"
rm -rf "$DESKVOICE_DEPLOY_DIR/asterisk/generated"
cp "$REPO/deploy/docker-compose.yml" "$REPO/deploy/images.env" "$REPO/deploy/Caddyfile" "$DESKVOICE_DEPLOY_DIR/"
echo 203.0.113.10 > "$FAKE_DIR/public_ip"
echo 203.0.113.10 > "$FAKE_DIR/iface_ip"
: > "$FAKE_DIR/calls.log"

PASSED=0; FAILED=0
pass() { PASSED=$((PASSED + 1)); }
flunk() { FAILED=$((FAILED + 1)); printf '    ✗ %s\n' "$1"; }
check() {  # check "<description>" command... passes when the command exits zero.
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass; else flunk "$name"; fi
}
refuse() {  # refuse "<description>" command... passes when the command exits nonzero.
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then flunk "$name (expected a nonzero exit)"; else pass; fi
}
equal() {  # equal "<description>" <expected> <actual>
  if [ "$2" = "$3" ]; then pass; else flunk "$1: expected '$2', got '$3'"; fi
}
contains() {  # contains "<description>" <text> <substring>
  case "$2" in *"$3"*) pass ;; *) flunk "$1: expected to find '$3'" ;; esac
}
lacks() {  # lacks "<description>" <text> <substring>
  case "$2" in *"$3"*) flunk "$1: found unexpected '$3'" ;; *) pass ;; esac
}
mode_of() { if stat -c %a "$1" >/dev/null 2>&1; then stat -c %a "$1"; else stat -f %Lp "$1"; fi; }
# Simulate an existing installation with environment files and generated Asterisk configuration.
fake_install() {
  ( source "$KIT/_common.sh"
    write_env_files "https://voz.exemplo.com.br" 203.0.113.10 voz.exemplo.com.br 10000 10200
    env_set "$ENV_FILE" DESKVOICE_VERSION 0.1.0
    apply_entry caddy voz.exemplo.com.br
    render_asterisk_config )
  printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
  printf '%s\n' 'panel|ok|responding' 'database|ok|responding' 'routines|ok|the routines worker is connected to the database and the queue is up to date' 'trunk|warn|No phone line has been added' 'engine|warn|No voice engine key has been configured' > "$FAKE_DIR/panel_health"
  echo 0 > "$FAKE_DIR/pg_isready_exit"
  printf 'asterisk|ok|PJSIP 20.20.1\n' > "$FAKE_DIR/voice_health"
  printf 'UNCONN 0 0 0.0.0.0:5060 0.0.0.0:*\n' > "$FAKE_DIR/ss_udp"
}
finish() {
  printf '  %s: %s passed, %s failed\n' "$(basename "$0")" "$PASSED" "$FAILED"
  [ "$FAILED" = 0 ]
}
