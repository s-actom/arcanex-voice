#!/usr/bin/env bash
# Write a diagnostic report with versions, health checks, container status, logs, and ports.
# Passwords, keys, and tokens are masked. Email addresses and phone numbers are shortened.
#
#   bash install/diagnose.sh                 write deskvoice-diagnostico-<date>.txt in the repo
#   bash install/diagnose.sh --out report.txt write to a specific file
#
# The report also works for a partial installation. Each failed section explains why.
#
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

out="$REPO_DIR/deskvoice-diagnostico-$(date +%Y%m%d-%H%M%S).txt"
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="${2:-}"; shift ;;
    -h|--help) sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $1." "Use --out <file> or run without options." ;;
  esac
  shift
done
[ -n "$out" ] || die "Missing file name after --out." "Example: bash install/diagnose.sh --out /tmp/report.txt"

section() { printf '\n===== %s =====\n' "$1"; }
# Roda um comando; se falhar, a seção registra a falha em vez de derrubar o diagnóstico.
try() { "$@" 2>&1 || printf '(could not collect: "%s" exited with code %s)\n' "$1" "$?"; }
env_keys() {  # nomes de todas as variáveis; valor só das que não são segredo
  local f="$1" line key
  [ -f "$f" ] || { echo "(file does not exist)"; return 0; }
  while IFS= read -r line; do
    key="${line%%=*}"
    case "$key" in
      *PASSWORD*|*SECRET*|*TOKEN*|*KEY*|*_URL) echo "$key=***" ;;
      *) echo "$line" ;;
    esac
  done < "$f"
}

collect() {
  echo "Arcanex Voice diagnostic report · $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "This report masks passwords and keys. Review it before sharing."

  section "Sistema"
  try uname -a
  if [ -r /etc/os-release ]; then grep -E '^(PRETTY_NAME|VERSION_ID)=' /etc/os-release; fi
  if [ -r /proc/meminfo ]; then grep -E '^(MemTotal|MemAvailable)' /proc/meminfo; fi
  try df -Ph "$REPO_DIR"

  section "Versions"
  echo "Arcanex Voice (deploy/.env): $(env_get "$ENV_FILE" DESKVOICE_VERSION)"
  if have git; then echo "Source: $(git -C "$REPO_DIR" describe --tags --always --dirty 2>/dev/null || echo 'Git unavailable')"; fi
  if have docker; then try docker --version; try docker compose version; else echo "Docker: not installed"; fi

  section "Configuration (secrets hidden)"
  for f in "$ENV_FILE" "$APP_ENV_FILE" "$MIGRATE_ENV_FILE"; do
    echo "--- $(basename "$f")"; env_keys "$f"
  done
  if [ -f "$PROXY_OVERRIDE" ]; then echo "--- docker-compose.override.yml (where the web entry point is published)"; cat "$PROXY_OVERRIDE"; fi

  section "Rede"
  echo "Configured public IP: $(env_get "$APP_ENV_FILE" PUBLIC_IP)"
  echo "Detected public IP: $(discover_public_ip || true)"
  echo "Network interface IP:    $(interface_ip)"
  if have ss; then
    echo "--- UDP listeners (5060 and audio range)"
    try ss -Hlun | awk -v a="$(env_get "$ENV_FILE" RTP_START)" -v b="$(env_get "$ENV_FILE" RTP_END)" '{ n = split($4, p, ":"); port = p[n] + 0 } port == 5060 || (port >= a && port <= b && ++shown <= 5)'
    echo "--- TCP listeners (80, 443)"
    try ss -Hltn | awk '{ n = split($4, p, ":") } p[n] == 80 || p[n] == 443'
  else echo "(ss unavailable, so the port check was skipped)"; fi
  if have ufw; then echo "--- ufw"; try ufw status; fi

  if [ -f "$ENV_FILE" ] && have docker; then
    section "Health (bash install/healthcheck.sh)"
    NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" 2>&1 || echo "(exit code: $?)"
    section "Containers"
    try dc ps -a
    for service in postgres migrate panel voice routines asterisk caddy; do
      section "Log: $service (last 60 lines)"
      try dc logs --no-color --tail 60 "$service"
    done
  else
    section "Health and containers"
    echo "(deploy/.env or Docker is unavailable, so the installation did not start)"
  fi
}

umask 077
# Tudo passa pelo filtro antes de tocar o disco: nenhum segredo chega a ser gravado.
collect | mask_secrets > "$out"
ok "Diagnostic report saved to: $out"
info "The report masks passwords and keys. Include it when requesting help"
info "(in an issue at https://github.com/s-actom/arcanex-voice/issues or when asking the community)."
