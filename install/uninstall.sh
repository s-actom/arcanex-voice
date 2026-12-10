#!/usr/bin/env bash
# Remove ARCANEX Voice and all its data from this Linux computer. Other products and their data stay.
#
#   bash install/uninstall.sh              the copy of ARCANEX Voice that contains this script
#   bash install/uninstall.sh <directory>  another copy
#
# Piped into bash, it removes ~/arcanex-voice. On macOS and Windows, use the installer's own uninstall option.
set -euo pipefail

main() {
  local dir="${1:-}" as_root="" as_docker="" answer projects="" roots root ids all p where real tail f u
  die() { printf '\n%s\n' "$*" >&2; exit 1; }
  if [ -z "$dir" ]; then
    dir="$HOME/arcanex-voice"
    if [ -f "${BASH_SOURCE[0]:-}" ]; then dir="$(dirname "${BASH_SOURCE[0]}")/.."; fi
  fi
  dir="$(cd "$dir" 2>/dev/null && pwd -P)" || die "ARCANEX Voice is not installed in that directory."
  [ -f "$dir/install/install.sh" ] && [ -d "$dir/.git" ] || die "$dir is not a copy of ARCANEX Voice. Nothing was removed."
  cd /
  [ "$(id -u)" = 0 ] || as_root=sudo

  # Find the containers before touching anything. Compare real paths, because the product may have been
  # started through a symbolic link, and keep the path as written: the scheduled jobs use it.
  roots="$dir"
  if command -v docker >/dev/null; then
    # Use the Docker this user works with; sudo can reach a different one (rootless or Docker Desktop).
    docker info >/dev/null 2>&1 || as_docker="$as_root"
    $as_docker docker info >/dev/null 2>&1 || die "Docker is not running, so the data cannot be removed. Start Docker and run this again."
    ids="$($as_docker docker ps -aq --filter label=com.docker.compose.project)"
    if [ -n "$ids" ]; then
      # shellcheck disable=SC2086 # one id per word
      all="$($as_docker docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}' $ids | sort -u)"
      while read -r p where; do
        real="$(cd "$where" 2>/dev/null && pwd -P)" || real="$where"
        case "$real/" in
          "$dir"/*) projects="$projects $p"; tail="${real#"$dir"}"; roots="$roots"$'\n'"${where%"$tail"}" ;;
        esac
      done <<<"$all"
    fi
  fi
  if [ -z "$projects" ] && { [ -f "$dir/.env" ] || [ -f "$dir/deploy/.env" ]; }; then
    die "ARCANEX Voice is installed in $dir, but this Docker does not show its containers. Nothing was removed. If you already removed them, delete the directory yourself: ${as_root:+$as_root }rm -rf '$dir'"
  fi

  printf 'This deletes ARCANEX Voice and all its data in %s, including any backups kept there. Type DELETE to continue: ' "$dir"
  read -r answer </dev/tty || answer=""
  [ "$answer" = DELETE ] || die "Nothing was removed."

  # Scheduled jobs first: they act on the containers while these are being removed.
  while read -r root; do
    if command -v crontab >/dev/null && crontab -l >/dev/null 2>&1; then
      crontab -l | ROOT="$root" awk '{ d = ENVIRON["ROOT"]; if (!(index($0, d "/") || index($0, d " ") || index($0, d ":"))) print }' | crontab -
    fi
    for f in /etc/systemd/system/deskvoice-*.service /etc/cron.d/deskvoice-*; do
      if $as_root grep -qsF "$root/" "$f"; then
        u="$(basename "$f" .service)"
        $as_root systemctl disable --now "$u.timer" "$u.service" >/dev/null 2>&1 || true
        $as_root rm -f "/etc/systemd/system/$u.timer" "$f"
      fi
    done
  done <<<"$(printf '%s\n' "$roots" | sort -u)"

  for p in $(printf '%s\n' $projects | sort -u); do $as_docker docker compose -p "$p" down --volumes --remove-orphans </dev/null; done
  # The database files belong to another user.
  $as_root rm -rf "$dir"
  printf '\nARCANEX Voice was removed.\n'
}

main "$@"
