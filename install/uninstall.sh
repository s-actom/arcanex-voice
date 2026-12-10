#!/usr/bin/env bash
# Remove ARCANEX Voice and all its data from this Linux computer. Other products and their data stay.
#
#   bash install/uninstall.sh              the copy of ARCANEX Voice that contains this script
#   bash install/uninstall.sh <directory>  another copy
#
# Piped into bash, it removes ~/arcanex-voice. On macOS and Windows, use the installer's own uninstall option.
set -euo pipefail

main() {
  local dir="${1:-}" as_root="" answer projects="" ids all p f u
  die() { printf '\n%s\n' "$*" >&2; exit 1; }
  if [ -z "$dir" ]; then
    dir="$HOME/arcanex-voice"
    if [ -f "${BASH_SOURCE[0]:-}" ]; then dir="$(dirname "${BASH_SOURCE[0]}")/.."; fi
  fi
  dir="$(cd "$dir" 2>/dev/null && pwd -P)" || die "ARCANEX Voice is not installed in that directory."
  [ -f "$dir/install/install.sh" ] && [ -d "$dir/.git" ] || die "$dir is not a copy of ARCANEX Voice. Nothing was removed."
  cd /
  [ "$(id -u)" = 0 ] || as_root=sudo

  printf 'This deletes ARCANEX Voice and all its data in %s. Type DELETE to continue: ' "$dir"
  read -r answer </dev/tty || answer=""
  [ "$answer" = DELETE ] || die "Nothing was removed."

  if command -v docker >/dev/null; then
    $as_root docker info >/dev/null 2>&1 || die "Docker is not running, so the data cannot be removed. Start Docker and run this again."
  fi
  # Scheduled jobs first: they act on the containers while these are being removed.
  if command -v crontab >/dev/null && crontab -l >/dev/null 2>&1; then
    crontab -l | DIR="$dir" awk '{ d = ENVIRON["DIR"]; if (!(index($0, d "/") || index($0, d " ") || index($0, d ":"))) print }' | crontab -
  fi
  for f in /etc/systemd/system/*.service; do
    if grep -qsF "$dir/" "$f"; then
      u="$(basename "$f" .service)"
      $as_root systemctl disable --now "$u.timer" "$u.service" >/dev/null 2>&1 || true
      $as_root rm -f "/etc/systemd/system/$u.timer" "$f"
    fi
  done

  if command -v docker >/dev/null; then
    ids="$($as_root docker ps -aq --filter label=com.docker.compose.project)"
    if [ -n "$ids" ]; then
      # shellcheck disable=SC2086 # one id per word
      all="$($as_root docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}/' $ids)"
      projects="$(printf '%s\n' "$all" | DIR="$dir" awk 'index(substr($0, length($1) + 2), ENVIRON["DIR"] "/") == 1 { print $1 }' | sort -u)"
    fi
    for p in $projects; do $as_root docker compose -p "$p" down --volumes --remove-orphans; done
  fi
  # The database files belong to another user.
  $as_root rm -rf "$dir"
  printf '\nARCANEX Voice was removed.\n'
}

main "$@"
