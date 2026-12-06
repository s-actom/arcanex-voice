#!/usr/bin/env bash
# shellcheck disable=SC2034  # the scripts that source this file use these variables
# Shared installer functions. Load this file with `source`.
# Supports Bash 3.2 and later so tests run on any host.
# Avoid associative arrays and mapfile.
set -euo pipefail

KIT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$KIT_DIR/.." && pwd)"
# Tests and dry runs substitute temporary directories.
DEPLOY_DIR="${DESKVOICE_DEPLOY_DIR:-$REPO_DIR/deploy}"
BACKUP_DIR="${DESKVOICE_BACKUP_DIR:-$REPO_DIR/backups}"
# Each container receives only the environment file it needs.
ENV_FILE="$DEPLOY_DIR/.env"                 # Compose interpolation. Only Postgres receives the owner password and only the panel receives the agent secret. WAHA credentials go to the panel, voice, and routines. WaCalls credentials go to WaCalls and voice.
APP_ENV_FILE="$DEPLOY_DIR/app.env"          # Panel, voice, and routines. The database owner password stays out of this file.
MIGRATE_ENV_FILE="$DEPLOY_DIR/migrate.env"  # Used only by the migrate service and by first-user creation.
GENERATED_DIR="$DEPLOY_DIR/asterisk/generated"
# The installer writes this in every mode. It defines where Caddy listens and which ports the single
# web entry point publishes.
PROXY_OVERRIDE="$DEPLOY_DIR/docker-compose.override.yml"
DB_USER="deskvoice"
DB_NAME="deskvoice"
# The installer and updater download the services in this list. Leave `laya` out because its image is
# downloaded only on request (design R12, slice 8a).
APP_SERVICES="panel voice routines"

# ── Messages ────────────────────────────────────────────────────────────────
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YLW=$'\033[33m'; C_BLD=$'\033[1m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
else
  C_RED=""; C_GRN=""; C_YLW=""; C_BLD=""; C_DIM=""; C_OFF=""
fi
step() { printf '\n%s▶ %s%s\n' "$C_BLD" "$*" "$C_OFF"; }
info() { printf '  %s\n' "$*"; }
ok()   { printf '  %s✓%s %s\n' "$C_GRN" "$C_OFF" "$*"; }
warn() { printf '  %s⚠%s %s\n' "$C_YLW" "$C_OFF" "$*" >&2; }
fail() { printf '  %s✗%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; }
dim()  { printf '  %s%s%s\n' "$C_DIM" "$*" "$C_OFF"; }

# Every error from die "<what happened>" "<how to recover>" should name a next step.
die() {
  printf '\n%s✗ %s%s\n' "$C_RED" "$1" "$C_OFF" >&2
  [ -n "${2:-}" ] && printf '  Next step: %s\n' "$2" >&2
  printf '  For a diagnostic report, run bash install/diagnose.sh\n' >&2
  exit 1
}

have() { command -v "$1" >/dev/null 2>&1; }

# Unhandled failures in installer scripts report the location.
set -E
unexpected_failure() {
  printf '\n%s✗ Unexpected failure in %s, line %s (exit code %s).%s\n' "$C_RED" "$(basename "$0")" "$2" "$1" "$C_OFF" >&2
  printf '  Next step: Try again. If it persists, run bash install/diagnose.sh and open an issue that includes the script and line above.\n' >&2
}
trap 'unexpected_failure "$?" "$LINENO"' ERR

confirm() {  # confirm "<prompt>" returns 0 for yes. ASSUME_YES=1 skips the prompt.
  [ "${ASSUME_YES:-0}" = 1 ] && return 0
  local answer=""
  read -r -p "  $1 (y/n) " answer || return 1
  case "$answer" in s|S|sim|Sim|SIM|y|Y|yes|Yes|YES) return 0 ;; *) return 1 ;; esac
}

# ── Secrets ─────────────────────────────────────────────────────────────────
random_hex() {  # random_hex <bytes> produces URL-safe text.
  if have openssl; then openssl rand -hex "$1"
  else od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'; fi
}
random_base64_32() {  # 32 bytes in Base64, the format DESKVOICE_SECRET_KEY expects.
  if have openssl; then openssl rand -base64 32
  else head -c 32 /dev/urandom | base64 | tr -d '\n'; fi
}
sha512_of_text() {  # sha512_of_text <text> returns the hash in hexadecimal.
  if have sha512sum; then printf '%s' "$1" | sha512sum | awk '{print $1}'
  elif have shasum; then printf '%s' "$1" | shasum -a 512 | awk '{print $1}'
  else printf '%s' "$1" | openssl dgst -sha512 | awk '{print $NF}'; fi
}
sha256_of() {
  if have sha256sum; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# ── .env ─────────────────────────────────────────────────────────────────────
env_get() {  # env_get <file> <KEY> returns the value, or an empty string when the key is missing.
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | head -n 1
}
env_set() {  # env_set <file> <KEY> <value> replaces or adds a value and sets file mode to 600.
  local file="$1" key="$2" tmp
  ( umask 077; [ -f "$file" ] || : > "$file" )
  tmp="$(mktemp "$file.XXXXXX")"
  # Pass the value through the environment so awk preserves backslashes.
  ENV_KEY="$key" ENV_VALUE="$3" awk '
    BEGIN { key = ENVIRON["ENV_KEY"]; value = ENVIRON["ENV_VALUE"] }
    index($0, key "=") == 1 { if (!done) print key "=" value; done = 1; next }
    { print }
    END { if (!done) print key "=" value }' "$file" > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$file"
}
env_unset() {  # env_unset <file> <KEY> removes the key if present.
  local file="$1" tmp
  [ -f "$file" ] || return 0
  tmp="$(mktemp "$file.XXXXXX")"
  ENV_KEY="$2" awk 'index($0, ENVIRON["ENV_KEY"] "=") != 1' "$file" > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$file"
}
env_set_if_missing() {  # Keep any existing secret.
  [ -n "$(env_get "$1" "$2")" ] || env_set "$1" "$2" "$3"
}

# The update agent (install/agent.sh) authenticates to the agent route with this secret. Compose
# interpolates deploy/.env and passes the secret only to the panel service through `environment`, as it
# does with the database password for Postgres. Voice and routines receive app.env without the secret.
# Returns 0 after creating it so the caller can recreate the panel, or 1 when it already exists.
ensure_agent_token() {
  local old
  # Move the secret out of app.env on installations created by the development kit that stored it
  # there.
  old="$(env_get "$APP_ENV_FILE" UPDATE_AGENT_TOKEN)"
  if [ -n "$old" ]; then env_unset "$APP_ENV_FILE" UPDATE_AGENT_TOKEN; fi
  [ -z "$(env_get "$ENV_FILE" UPDATE_AGENT_TOKEN)" ] || return 1
  env_set "$ENV_FILE" UPDATE_AGENT_TOKEN "${old:-$(random_hex 32)}"
  # If sudo rewrites the file for another installation user, keep that user's ownership so the owner
  # and the agent can still read it.
  if [ "$(id -u)" = 0 ]; then chown "$(owner_of "$DEPLOY_DIR")" "$ENV_FILE" 2>/dev/null || true; fi
}

# The panel, voice and routines services use this key to talk to WAHA when the operator enables
# WhatsApp by QR code (see whatsapp_enabled). Compose passes the key from deploy/.env through
# `environment` only to those three services. WAHA receives only WAHA_API_KEY_SHA512. The function
# preserves an existing key and returns 1. It returns 0 after creating a key so the caller can recreate
# the services.
#
# WAHA publishes the browserless image with an architecture-specific tag. Compose defaults to amd64. On
# ARM, WAHA_IMAGE selects the same version for that architecture. An installer test checks this.
WAHA_IMAGE_ARM64="devlikeapro/waha:noweb-arm-2026.10.1@sha256:fce6ae58ba819221521b2673704ef9e6d87f98571d67daec62eb737edd77c2c9"
# Check disk and memory before downloading. The image used 3.19 GB on November 11, 2026, and Docker
# temporarily stores about 0.76 GB of compressed layers. Reserve another 1 GB for the database and
# health check threshold. The total is about 5 GB. The memory requirement comes from the service's
# Compose limit (mem_limit: 1280m).
WAHA_DISK_NEEDED_MB=5120
WAHA_MEMORY_CEILING_MB=1280
MEMINFO_FILE="${DESKVOICE_MEMINFO:-/proc/meminfo}"   # os testes trocam
free_disk_mb() { df -Pm "$1" 2>/dev/null | awk 'NR == 2 { print $4 }'; }   # Free disk space for the directory, in MB.
# Docker may store images on another disk. Use the installation disk if Docker does not report a
# location.
docker_free_mb() {
  local root
  root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
  if [ -z "$root" ] || [ ! -d "$root" ]; then root="$DEPLOY_DIR"; fi
  free_disk_mb "$root"
}
available_memory_mb() { awk '/^MemAvailable:/ { print int($2 / 1024) }' "$MEMINFO_FILE" 2>/dev/null || true; }
# Read the installation's WAHA image from Compose or WAHA_IMAGE on ARM. Docker identifies the
# downloaded image by digest as `repository@sha256:...`.
waha_image_ref() {
  local ref
  ref="$(env_get "$ENV_FILE" WAHA_IMAGE)"
  if [ -z "$ref" ]; then ref="$(sed -n 's/.*WAHA_IMAGE:-\(.*\)}$/\1/p' "$DEPLOY_DIR/docker-compose.yml" | head -n 1)"; fi
  case "$ref" in *@sha256:*) printf '%s@%s\n' "${ref%%:*}" "${ref##*@}" ;; esac
}
ensure_waha() {
  local key hash created=1
  key="$(env_get "$ENV_FILE" WAHA_API_KEY)"
  if [ -z "$key" ]; then key="$(random_hex 32)"; env_set "$ENV_FILE" WAHA_API_KEY "$key"; created=0; fi
  hash="$(sha512_of_text "$key")"
  if [ "$(env_get "$ENV_FILE" WAHA_API_KEY_SHA512)" != "$hash" ]; then env_set "$ENV_FILE" WAHA_API_KEY_SHA512 "$hash"; fi
  case "$(uname -m)" in
    aarch64|arm64) if [ "$(env_get "$ENV_FILE" WAHA_IMAGE)" != "$WAHA_IMAGE_ARM64" ]; then env_set "$ENV_FILE" WAHA_IMAGE "$WAHA_IMAGE_ARM64"; fi ;;
    *) if [ -n "$(env_get "$ENV_FILE" WAHA_IMAGE)" ]; then env_unset "$ENV_FILE" WAHA_IMAGE; fi ;;
  esac
  # As with the update agent secret, preserve file ownership when rewriting with sudo.
  if [ "$(id -u)" = 0 ]; then chown "$(owner_of "$DEPLOY_DIR")" "$ENV_FILE" 2>/dev/null || true; fi
  return "$created"
}

# The optional build needs temporary compiler layers and cache in addition to the runtime image.
# This is a conservative free-disk threshold. The Compose memory cap is for the running service.
WACALLS_DISK_NEEDED_MB=5120
WACALLS_MEMORY_CEILING_MB=256
ensure_wacalls() {
  local created=1
  if [ -z "$(env_get "$ENV_FILE" WACALLS_API_TOKEN)" ]; then env_set "$ENV_FILE" WACALLS_API_TOKEN "$(random_hex 32)"; created=0; fi
  if [ -z "$(env_get "$ENV_FILE" WACALLS_ADMIN_USER)" ]; then env_set "$ENV_FILE" WACALLS_ADMIN_USER "deskvoice-$(random_hex 6)"; created=0; fi
  if [ -z "$(env_get "$ENV_FILE" WACALLS_ADMIN_PASSWORD)" ]; then env_set "$ENV_FILE" WACALLS_ADMIN_PASSWORD "$(random_hex 24)"; created=0; fi
  if [ "$(id -u)" = 0 ]; then chown "$(owner_of "$DEPLOY_DIR")" "$ENV_FILE" 2>/dev/null || true; fi
  return "$created"
}
# Match only the local WaCalls reference so disabling the service removes only its own image.
wacalls_image_ref() { sed -n 's|^ *image: \(localhost/deskvoice-wacalls:[0-9a-f]\{12\}-[0-9a-f]\{12\}\)$|\1|p' "$DEPLOY_DIR/docker-compose.yml" | head -n 1; }
wacalls_build() {
  local free
  free="$(docker_free_mb)"
  case "$free" in
    ''|*[!0-9]*) ;;
    *) if [ "$free" -lt "$WACALLS_DISK_NEEDED_MB" ]; then
         fail "The WhatsApp calls build needs $WACALLS_DISK_NEEDED_MB MB free in Docker storage. Only $free MB are available."
         return 1
       fi ;;
  esac
  dc --profile whatsapp-calls build -q wacalls
}

# Write the three environment files using the settings chosen for this run and keep existing secrets.
# Usage: write_env_files <public_url> <public_ip> <panel_domain> <rtp_start> <rtp_end>
write_env_files() {
  local pg app sys url_system
  # deploy/.env
  env_set_if_missing "$ENV_FILE" POSTGRES_PASSWORD "$(random_hex 24)"
  # The installer or updater writes the published version or `local`. Image addresses come from
  # deploy/images.env.
  env_unset "$ENV_FILE" DESKVOICE_IMAGE_PREFIX
  env_set "$ENV_FILE" PANEL_DOMAIN "$3"
  env_set "$ENV_FILE" RTP_START "$4"
  env_set "$ENV_FILE" RTP_END "$5"
  # Caddy is always installed. Remove the old optional profile setting.
  env_unset "$ENV_FILE" COMPOSE_PROFILES
  # deploy/migrate.env
  env_set_if_missing "$MIGRATE_ENV_FILE" APP_DB_PASSWORD "$(random_hex 24)"
  env_set_if_missing "$MIGRATE_ENV_FILE" SYSTEM_DB_PASSWORD "$(random_hex 24)"
  pg="$(env_get "$ENV_FILE" POSTGRES_PASSWORD)"
  app="$(env_get "$MIGRATE_ENV_FILE" APP_DB_PASSWORD)"; sys="$(env_get "$MIGRATE_ENV_FILE" SYSTEM_DB_PASSWORD)"
  url_system="postgres://deskvoice_system:${sys}@postgres:5432/${DB_NAME}"
  env_set "$MIGRATE_ENV_FILE" MIGRATION_DATABASE_URL "postgres://${DB_USER}:${pg}@postgres:5432/${DB_NAME}"
  env_set "$MIGRATE_ENV_FILE" SYSTEM_DATABASE_URL "$url_system"
  # deploy/app.env
  env_set_if_missing "$APP_ENV_FILE" DESKVOICE_SECRET_KEY "$(random_base64_32)"
  env_set_if_missing "$APP_ENV_FILE" INTERNAL_TOKEN "$(random_hex 32)"
  env_set_if_missing "$APP_ENV_FILE" ARI_PASSWORD "$(random_hex 24)"
  ensure_agent_token || true
  ensure_waha || true
  ensure_wacalls || true
  env_set "$APP_ENV_FILE" DATABASE_URL "postgres://deskvoice_app:${app}@postgres:5432/${DB_NAME}"
  env_set "$APP_ENV_FILE" SYSTEM_DATABASE_URL "$url_system"
  env_set "$APP_ENV_FILE" ARI_USERNAME deskvoice
  env_set "$APP_ENV_FILE" PUBLIC_URL "$1"
  env_set "$APP_ENV_FILE" PUBLIC_IP "$2"
}

# Asterisk templates
# Substitute only installer variables. Leave `${EXTEN}` and other Asterisk variables intact.
TEMPLATE_VARS="ARI_PASSWORD PUBLIC_IP RTP_START RTP_END"
render_template() {  # render_template <template> <destination> reads values from the environment.
  local src="$1" dst="$2" name tmp
  [ -f "$src" ] || die "Could not find template $src." "Check that the repository download completed with git status, then try again."
  for name in $TEMPLATE_VARS; do
    if grep -q "\${$name}" "$src" && [ -z "$(printenv "$name" || true)" ]; then
      die "Template $(basename "$src") requires a value for $name." "Run bash install/install.sh again to generate this value."
    fi
  done
  mkdir -p "$(dirname "$dst")"
  tmp="$(mktemp "$dst.XXXXXX")"
  TEMPLATE_VARS="$TEMPLATE_VARS" awk '
    BEGIN { n = split(ENVIRON["TEMPLATE_VARS"], names, " ") }
    { line = $0
      for (i = 1; i <= n; i++) {
        token = "${" names[i] "}"; out = ""
        while ((p = index(line, token)) > 0) { out = out substr(line, 1, p - 1) ENVIRON[names[i]]; line = substr(line, p + length(token)) }
        line = out line
      }
      print line }' "$src" > "$tmp"
  # The file has mode 644 and its directory has mode 700 (see render_asterisk_config). The container
  # reads the file as the Asterisk user. On the VPS, only the installation owner can enter the
  # directory.
  chmod 644 "$tmp"
  # Rewrite an existing file in place only when it has changed. Compose mounts Asterisk files
  # individually and pins their inodes when the container starts. Replacing the inode would leave the
  # container reading the old file even after a reload.
  # ponytail: writing in place is not atomic. The new contents are complete in $tmp before the write.
  # If the write fails, for example on a full disk, the rename below restores the disk contents and
  # converge_asterisk detects the stale mount and restarts the container.
  if [ -f "$dst" ] && { cmp -s "$tmp" "$dst" || cat "$tmp" > "$dst" 2>/dev/null; }; then rm -f "$tmp"
  else mv "$tmp" "$dst"; fi
}
render_asterisk_config() {  # render_asterisk_config [--rollback]
  ARI_PASSWORD="$(env_get "$APP_ENV_FILE" ARI_PASSWORD)" PUBLIC_IP="$(env_get "$APP_ENV_FILE" PUBLIC_IP)" \
  RTP_START="$(env_get "$ENV_FILE" RTP_START)" RTP_END="$(env_get "$ENV_FILE" RTP_END)"
  export ARI_PASSWORD PUBLIC_IP RTP_START RTP_END
  # ari.conf holds the password for call control. Compose mounts each file directly, so the directory
  # permissions can protect the password from other VPS users without depending on the Asterisk user
  # ID.
  mkdir -p "$GENERATED_DIR"
  chmod 700 "$GENERATED_DIR"
  # Generate every Asterisk bind mount here with known permissions. Mounting files directly from the
  # repository depended on the downloader's umask. With umask 077, Asterisk started as healthy but
  # could not read the dial plan or ARI configuration.
  render_asterisk_file extensions.conf extensions.conf
  render_asterisk_file http.conf http.conf
  render_asterisk_file ari.conf.tmpl ari.conf
  render_asterisk_file rtp.conf.tmpl rtp.conf
  render_asterisk_file pjsip.conf.base pjsip.conf
  # On rollback, an older release may leave modules.conf or logger.conf to the image and omit its
  # template and Compose mount. Remove a generated file whose template is absent, otherwise
  # converge_asterisk compares it with the image's file and restarts Asterisk needlessly. Outside
  # rollback, a missing template means the repository is incomplete, as with the other five templates.
  local f
  for f in modules.conf logger.conf; do
    if [ "${1:-}" = --rollback ] && [ ! -f "$DEPLOY_DIR/asterisk/$f" ]; then
      rm -f "$GENERATED_DIR/$f"
      if [ -f "$ASTERISK_PENDING" ]; then
        grep -vx "$f" "$ASTERISK_PENDING" > "$ASTERISK_PENDING.tmp" || true
        mv "$ASTERISK_PENDING.tmp" "$ASTERISK_PENDING"
      fi
    else
      render_asterisk_file "$f" "$f"
    fi
  done
  unset ARI_PASSWORD
}
# Record changes to existing files in ASTERISK_PENDING so converge_asterisk can reload them once
# containers start. A fresh Asterisk instance already reads newly created files from disk.
ASTERISK_PENDING="$GENERATED_DIR/.reload-pending"
render_asterisk_file() {  # render_asterisk_file <template in deploy/asterisk> <file in generated>
  local dst="$GENERATED_DIR/$2" before=""
  if [ -f "$dst" ]; then before="$(cksum < "$dst")"; fi
  render_template "$DEPLOY_DIR/asterisk/$1" "$dst"
  if [ -n "$before" ] && [ "$before" != "$(cksum < "$dst")" ]; then echo "$2" >> "$ASTERISK_PENDING"; fi
}

# Validators return 0 for valid input. They print the reason and return 1 for invalid input.
valid_email() {
  local v="$1" re='^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$'
  if [ -z "$v" ]; then echo "enter an email address"; return 1; fi
  if [ "${#v}" -gt 254 ]; then echo "the email address is too long"; return 1; fi
  case "$v" in *..*|.*|*.@*|*@.*|*.) echo "the email address contains a misplaced dot"; return 1 ;; esac
  [[ "$v" =~ $re ]] || { echo "enter a valid email address (for example, you@example.com)"; return 1; }
}
valid_ipv4() {
  local v="$1" re='^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$' part
  [[ "$v" =~ $re ]] || { echo "enter a valid IPv4 address (for example, 203.0.113.10)"; return 1; }
  for part in "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}"; do
    case "$part" in 0?*) echo "IP address octets cannot start with a zero"; return 1 ;; esac
    [ "$part" -le 255 ] || { echo "each IP address octet must be between 0 and 255"; return 1; }
  done
}
is_private_ipv4() {  # Returns 0 if the address is unreachable from the internet.
  case "$1" in
    10.*|192.168.*|127.*|169.254.*|0.*) return 0 ;;
    172.1[6-9].*|172.2[0-9].*|172.3[01].*) return 0 ;;
    100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) return 0 ;;
  esac
  return 1
}
valid_domain() {
  local v="$1" re='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
  if [ -z "$v" ]; then echo "enter a domain name"; return 1; fi
  case "$v" in
    *://*) echo "enter the domain without http:// or https://"; return 1 ;;
    */*) echo "enter the domain without a slash or path"; return 1 ;;
    *:*) echo "enter the domain without a port"; return 1 ;;
    *" "*) echo "the domain cannot contain spaces"; return 1 ;;
  esac
  if [ "${#v}" -gt 253 ]; then echo "the domain is too long"; return 1; fi
  if valid_ipv4 "$v" >/dev/null 2>&1; then echo "leave the domain empty to use the IP address"; return 1; fi
  [[ "$v" =~ $re ]] || { echo "enter a valid lowercase domain (for example, voice.example.com)"; return 1; }
}
valid_password() {
  local v="$1"
  if [ "${#v}" -lt 10 ]; then echo "use at least 10 characters"; return 1; fi
  if [ "${#v}" -gt 128 ]; then echo "use no more than 128 characters"; return 1; fi
  case "$v" in " "*|*" ") echo "remove spaces at the beginning or end of the password"; return 1 ;; esac
  case "$v" in *[![:print:]]*) echo "remove invisible characters such as tabs or line breaks"; return 1 ;; esac
  [[ "$v" =~ [^0-9] ]] || { echo "include a character other than a number"; return 1; }
}
valid_port() {
  local re='^[0-9]{1,5}$'
  [[ "$1" =~ $re ]] && [ "$((10#$1))" -ge 1 ] && [ "$((10#$1))" -le 65535 ] || { echo "invalid port: use a number between 1 and 65535"; return 1; }
}
# DOCKER-USER uses the ufw port format, `port` or `min:max`, followed by /tcp or /udp.
docker_user_spec_valid() {
  local re='^[0-9]{1,5}(:[0-9]{1,5})?/(tcp|udp)$'
  [[ "$1" =~ $re ]] || return 1
  local ports="${1%/*}" min max=""
  min="${ports%%:*}"
  case "$ports" in *:*) max="${ports##*:}" ;; esac
  valid_port "$min" >/dev/null || return 1
  [ -z "$max" ] || valid_port "$max" >/dev/null || return 1
  [ -z "$max" ] || [ "$((10#$min))" -le "$((10#$max))" ] || return 1
}
valid_name() {
  local v="$1"
  case "$v" in ""|" "*|*" ") echo "enter a name without leading or trailing spaces"; return 1 ;; esac
  if [ "${#v}" -gt 80 ]; then echo "use a name of at most 80 characters"; return 1; fi
  case "$v" in *[[:cntrl:]]*) echo "remove invisible characters from the name"; return 1 ;; esac
}

# System and network decisions can be tested independently of the host.
# Keep the supported systems text in sync with os_supported. RHEL requires a subscription for dnf, and
# no installation has verified it. Operators can use --force to try an unsupported system.
SUPPORTED_SYSTEMS="Ubuntu 22.04+, Debian 12+, AlmaLinux 9+ ou Rocky Linux 9+"
os_supported() {  # os_supported <ID from os-release> <VERSION_ID>
  local major="${2%%.*}"
  case "$major" in ''|*[!0-9]*) return 1 ;; esac
  case "$1" in
    ubuntu) [ "$major" -ge 22 ] ;; debian) [ "$major" -ge 12 ] ;;
    almalinux|rocky) [ "$major" -ge 9 ] ;;
    *) return 1 ;;
  esac
}
arch_supported() { case "$1" in x86_64|amd64|aarch64|arm64) return 0 ;; *) return 1 ;; esac; }

nat_status() {  # nat_status <public IP> <interface IP> returns direct, nat, or unknown.
  if [ -z "$1" ] || [ -z "$2" ]; then echo unknown
  elif [ "$1" = "$2" ]; then echo direct
  else echo nat; fi
}

# Read TCP or UDP output from `ss -Hln` and print each in-use port on its own line.
ports_from_ss() { awk '{ n = split($(NF >= 5 ? 4 : NF), a, ":"); if (a[n] ~ /^[0-9]+$/) print a[n] }' | sort -un; }

busy_in_range() {  # busy_in_range <start> <end> reads ports on stdin and returns those in range.
  awk -v a="$1" -v b="$2" '$1 >= a && $1 <= b'
}
pick_free_port() {  # pick_free_port <first candidate> reads busy ports on stdin.
  local busy candidate="$1"
  busy="$(cat)"
  while printf '%s\n' "$busy" | grep -qx "$candidate"; do candidate=$((candidate + 1)); done
  echo "$candidate"
}

# Write the single entry point's published ports. Only Caddy gets host ports.
# Usage: write_proxy_override <Caddy site> <Caddy trusted proxies> <port mapping>...
# Each mapping is a Compose `ports` entry such as "80:80" or "127.0.0.1:3080:80". Rewrite the entire
# override so a reinstall removes any legacy panel or voice port the next time Compose recreates the
# containers.
write_proxy_override() {
  local tmp site="$1" trusted="$2" port network
  shift 2
  network="$(proxy_network)"
  tmp="$(mktemp "$PROXY_OVERRIDE.XXXXXX")"
  {
    echo "# Generated by the installer. To change it, run bash install/install.sh."
    echo "services:"
    echo "  caddy:"
    echo "    environment:"
    echo "      CADDY_SITE: \"$site\""
    echo "      CADDY_TRUSTED_PROXIES: \"$trusted\""
    echo "    ports:"
    for port in "$@"; do echo "      - \"$port\""; done
    if [ -n "$network" ]; then
      echo "    networks:"
      echo "      internal: {}"
      echo "      proxy:"
      echo "        aliases: [deskvoice]"
      echo "networks:"
      echo "  proxy:"
      echo "    name: \"$network\""
      echo "    external: true"
    fi
  } > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$PROXY_OVERRIDE"
}
# Join an existing proxy's Docker network (for example the CRM's `_caddy-sites` in
# docs/guides/na-mesma-vps-do-crm.md) with the Caddy alias `deskvoice`. Declaring the network in the
# published settings survives Compose recreation during an update, rollback, or restore. A manual
# `docker network connect` does not persist (issue #221). Set DESKVOICE_PROXY_NETWORK to a network to
# record it, `off` to remove it, or leave it empty to retain the current setting.
proxy_network() {
  case "${DESKVOICE_PROXY_NETWORK:-}" in
    off) ;;
    "") if [ -f "$PROXY_OVERRIDE" ]; then sed -n 's/^    name: "\(.*\)"$/\1/p' "$PROXY_OVERRIDE" | head -n 1; fi ;;
    *) echo "$DESKVOICE_PROXY_NETWORK" ;;
  esac
}
# Return the recorded external network name if Docker no longer knows it, otherwise return nothing. A
# missing network prevents Compose from starting any Arcanex Voice service.
missing_proxy_network() {
  local network
  network="$(proxy_network)"
  if [ -n "$network" ] && ! docker network inspect "$network" >/dev/null 2>&1; then echo "$network"; fi
}
# List any proxy networks matching `*_caddy-sites`, one per line. Use this to warn installations older
# than 0.11.0 when a proxy network exists but the published settings do not declare it. A manually
# connected network disappears when Compose recreates the container.
redes_de_proxy() {
  have docker || return 0
  # shellcheck disable=SC2016  # Docker expands {{.Name}}.
  docker network ls --format '{{.Name}}' 2>/dev/null | grep '_caddy-sites$' || true
}
# Read the saved published panel address and port so a reinstall preserves a proxy or tunnel. Supports
# the current Caddy mapping (container port 80) and legacy direct panel mapping (container port 3000).
# Returns "<address> <port>" or nothing.
published_entry() {
  [ -f "$PROXY_OVERRIDE" ] || return 0
  sed -n -e 's/.*"\([0-9.]*\):\([0-9][0-9]*\):80".*/\1 \2/p' -e 's/.*"\([0-9.]*\):\([0-9][0-9]*\):3000".*/\1 \2/p' "$PROXY_OVERRIDE" | head -n 1
}
# Without a domain, the panel is either `local` (127.0.0.1 through a tunnel), `public` (open HTTP on
# port 80 or another port), or unpublished. A reinstall uses the saved mode to keep exposure unchanged
# unless the operator requests otherwise.
published_exposure() {
  local entry
  entry="$(published_entry)"
  if [ -n "$entry" ]; then
    if [ "${entry%% *}" = "127.0.0.1" ]; then echo local; else echo public; fi
  elif [ -f "$PROXY_OVERRIDE" ]; then
    if grep -q '"80:80"' "$PROXY_OVERRIDE"; then echo public; fi
  elif [ -n "$(env_get "$ENV_FILE" PANEL_DOMAIN)" ]; then echo public   # Installation predates the publishing settings file.
  fi
}
# Return the operator's panel address using the same port configuration as Compose and the health
# check. The installer uses this address in its completion message.
# Usage: published_address <public IP>
# Returns https://<domain>, http://localhost:<port>, or http://<ip>[:<port>].
published_address() {
  local site entry
  site="$(sed -n 's/.*CADDY_SITE: "\(.*\)".*/\1/p' "$PROXY_OVERRIDE" 2>/dev/null | head -n 1 || true)"
  case "$site" in ""|:*) ;; *) echo "https://$site"; return 0 ;; esac
  entry="$(published_entry)"
  if [ -n "$entry" ]; then
    if [ "${entry%% *}" = "127.0.0.1" ]; then echo "http://localhost:${entry#* }"; else echo "http://$1:${entry#* }"; fi
  elif grep -q '"80:80"' "$PROXY_OVERRIDE" 2>/dev/null; then echo "http://$1"
  fi
}
# Read the published settings to find Caddy from within the container network.
# entry_target returns "<http|https> <container port> <site name>", or nothing if unpublished.
entry_target() {
  local site
  site="$(sed -n 's/.*CADDY_SITE: "\(.*\)".*/\1/p' "$PROXY_OVERRIDE" 2>/dev/null | head -n 1 || true)"
  case "$site" in "") ;; :*) echo "http 80 localhost" ;; *) echo "https 443 $site" ;; esac
}
# Check the login through Caddy as the operator will use it. Send a login POST, call a route requiring
# the resulting session, and log out. Run inside the panel container and read the email and password on
# separate lines from stdin to keep the password out of process arguments.
# Results: ok|200, rejected|<HTTP> for invalid credentials, limited|429 for throttling, session|<HTTP>
# for an invalid session after login, or unreachable|<reason> if the panel could not be reached.
# Usage: login_probe_js <http|https> <port> <site name>
login_probe_js() {
  cat <<JS
const m=require('$1');let s='';process.stdin.on('data',d=>s+=d).on('end',async()=>{
const i=s.indexOf('\\n'),email=s.slice(0,i).trim().toLowerCase(),password=s.slice(i+1);
const call=(method,path,headers,body)=>new Promise(done=>{const q=m.request({host:'caddy',port:$2,path,method,servername:'$3',headers:{Host:'$3',...headers},rejectUnauthorized:false,timeout:15000},r=>{let b='';r.on('data',d=>b+=d).on('end',()=>done({status:r.statusCode,cookie:(r.headers['set-cookie']||[]).map(c=>c.split(';')[0]).join('; '),body:b}))});
q.on('timeout',()=>q.destroy(new Error('no response after 15s')));q.on('error',e=>done({status:0,error:String(e.code||e.message).replace(/[\\n|]/g,' ')}));if(body)q.write(body);q.end()});
const sent=JSON.stringify({email,password});
const login=await call('POST','/api/v1/auth/login',{'content-type':'application/json','content-length':Buffer.byteLength(sent)},sent);
if(login.status===0)return console.log('unreachable|'+login.error);
if(login.status===429)return console.log('limited|429');
if(login.status===400||login.status===401)return console.log('rejected|'+login.status);
if(login.status!==200||!login.cookie)return console.log('unreachable|HTTP '+login.status);
const me=await call('GET','/api/v1/auth/me',{cookie:login.cookie});
let who='';try{who=String(JSON.parse(me.body).data.email).toLowerCase()}catch(e){who=''}
await call('POST','/api/v1/auth/logout',{cookie:login.cookie});
console.log(me.status===200&&who===email?'ok|200':'session|'+me.status)});
JS
}
# Try one login through the published entry point. Returns the probe line or nothing if the probe could
# not run. The panel limits attempts per email address.
# Usage: try_login <email> <password>
try_login() {
  local target
  target="$(entry_target)"
  [ -n "$target" ] || return 0
  # shellcheck disable=SC2086  # entry_target deliberately returns three separate words.
  printf '%s\n%s' "$1" "$2" | dc exec -T panel node -e "$(login_probe_js $target)" 2>/dev/null | tail -n 1 || true
}
# Find the published entry point from this host. Use 127.0.0.1 for HTTP regardless of exposure and the
# configured domain for HTTPS.
# published_probe_url <public IP> returns the address, or nothing if unpublished.
published_probe_url() {
  local url
  url="$(published_address "$1")"
  case "$url" in
    https://*) echo "$url" ;;
    http://*:*) echo "http://127.0.0.1:${url##*:}" ;;
    http://*) echo "http://127.0.0.1" ;;
  esac
}
# Request the health route on the published port. Returns the HTTP status, 000 for no response, or
# nothing if curl is unavailable.
# Usage: probe_published <address from published_probe_url>
probe_published() {
  have curl || return 0
  curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$1/api/v1/system/health" 2>/dev/null || true
}
# Check whether our running Caddy uses ports 80/443 (1 means yes), either through a current publication
# on port 80 or through the older layout that predates the override.
own_caddy_on_80() {  # own_caddy_on_80 <whether Arcanex Voice Caddy is running: 0|1>
  [ "$1" = 1 ] || { echo 0; return 0; }
  if [ ! -f "$PROXY_OVERRIDE" ] || grep -q '"80:80"' "$PROXY_OVERRIDE"; then echo 1; else echo 0; fi
}

# Write Caddy's port mappings and the panel's proxy-hop count, and remove the old two-port publication.
# The installer supplies the selected settings, and the updater supplies the existing settings.
# Usage: apply_entry <caddy|external> <domain or empty> [<local address> <local port>]
apply_entry() {
  local mode="$1" domain="$2" has_domain=0 trust hops
  if [ -n "$domain" ]; then has_domain=1; fi
  trust="$(trust_for_mode "$mode" "$has_domain")"; hops="${trust%% *}"; trust="${trust#* }"
  if [ "$mode" = external ]; then write_proxy_override ":80" "$trust" "$3:$4:80"
  elif [ "$has_domain" = 1 ]; then write_proxy_override "$domain" "$trust" "80:80" "443:443"
  else write_proxy_override ":80" "$trust" "80:80"; fi
  env_set "$APP_ENV_FILE" TRUSTED_PROXY_HOPS "$hops"
  # The browser reaches /voice-ws through the panel address.
  env_unset "$APP_ENV_FILE" VOICE_WEB_PUBLIC_PORT
}
# Move legacy installations to the single entry point while preserving the address and port used by the
# operator's proxy or tunnel. Leave installations using the current layout alone.
converge_entry() {
  local domain entry
  domain="$(env_get "$ENV_FILE" PANEL_DOMAIN)"
  case "$domain" in :80|localhost) domain="" ;; esac
  if [ ! -f "$PROXY_OVERRIDE" ]; then apply_entry caddy "$domain"
  elif grep -q ':3000"' "$PROXY_OVERRIDE"; then
    entry="$(published_entry)"
    apply_entry external "$domain" "${entry%% *}" "${entry#* }"
  fi
  env_unset "$ENV_FILE" COMPOSE_PROFILES
}

# The panel always sits behind our Caddy. Calculate how many proxies the panel counts before the client
# (TRUSTED_PROXY_HOPS) and which proxies Caddy trusts (CADDY_TRUSTED_PROXIES).
# trust_for_mode <caddy|external> <has domain: 0|1> returns "<hop count> <Caddy trusted proxies>".
#
# Direct Caddy access (ports 80/443 or a domainless port, public or tunneled) uses one hop. Caddy
# discards incoming X-Forwarded-For and writes the connection address. A tunnel uses the same host
# address for all visitors, so they share a login limit they cannot spoof.
# Behind the operator's proxy (external mode with a domain, published on 127.0.0.1), use two hops.
# Caddy trusts private-network neighbors and appends the peer address. The panel reads the second entry
# from the end, written by the operator's proxy. A chain shorter than expected fails closed as an
# unknown client, rather than trusting a visitor-supplied value.
trust_for_mode() {
  if [ "$1" = external ] && [ "$2" = 1 ]; then echo "2 private_ranges"; else echo "1 127.0.0.1/32"; fi
}

# Use `caddy` if our Caddy can handle host ports 80/443. Use `external` to publish a single local port
# when another proxy owns them.
# Usage: decide_proxy_mode <80 busy: 0|1> <443 busy: 0|1> <owned by our Caddy: 0|1>
decide_proxy_mode() {
  if [ "$3" = 1 ]; then echo caddy
  elif [ "$1" = 1 ] || [ "$2" = 1 ]; then echo external
  else echo caddy; fi
}

# Images and version
# Keep image addresses in deploy/images.env. Image tags and DESKVOICE_VERSION use X.Y.Z without the `v`
# that Git tags use. The updater and publish-image.yml both convert with version_of_tag and
# tag_of_version.
IMAGES_FILE="$DEPLOY_DIR/images.env"
# A build made on this machine, before the first release or with --build, records the local marker.
# There is no published image with that tag.
LOCAL_VERSION="local"
version_of_tag() { printf '%s\n' "${1#v}"; }
tag_of_version() { printf 'v%s\n' "$1"; }
is_version() {  # Returns 0 for X.Y.Z or the prerelease format X.Y.Z-rc.1.
  local re='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
  [[ "$1" =~ $re ]]
}
image_prefix() { env_get "$IMAGES_FILE" DESKVOICE_IMAGE_PREFIX; }
# Laya (deploy/laya/) uses the project registry and version format through image_ref laya <version>.
# Leave it out of APP_SERVICES because its Compose profile is off by default.
image_repo() {  # image_repo <panel|voice|routines|laya> returns the image name without its tag.
  printf '%s/deskvoice-%s\n' "$(image_prefix)" "$1"
}
image_ref() {  # image_ref <panel|voice|routines|laya> <version> returns the full name used by Compose.
  printf '%s:%s\n' "$(image_repo "$1")" "$2"
}
# published_arm64 <version> returns 0 if the published image index lists arm64, 1 if it does not (such
# as a version before 0017), or 2 if the registry could not be queried. The check uses an anonymous
# read token and the tag's index, like a pull. The panel index suffices because publish-image.yml tags
# all three images together and verify-public checks both architectures in each before release.
# ponytail: the token endpoint is specific to ghcr.io, the sole publishing registry.
published_arm64() {
  local repo host path token reply
  have curl || return 2
  repo="$(image_repo panel)"; host="${repo%%/*}"; path="${repo#*/}"
  token="$(curl -fsS --max-time 10 "https://$host/token?scope=repository:$path:pull" 2>/dev/null | sed -n 's/.*"token" *: *"\([^"]*\)".*/\1/p')" || return 2
  [ -n "$token" ] || return 2
  reply="$(curl -sS --max-time 10 -w '\n%{http_code}' -H "Authorization: Bearer $token" \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
    "https://$host/v2/$path/manifests/$1" 2>/dev/null)" || return 2
  case "${reply##*$'\n'}" in
    200) printf '%s\n' "$reply" | grep -Eq '"architecture"[[:space:]]*:[[:space:]]*"arm64"' && return 0; return 1 ;;
    404) return 1 ;;
    *) return 2 ;;
  esac
}
# Share the missing ARM image message between the installer and updater.
no_arm64_image() {  # no_arm64_image <version> <architecture>
  printf 'Arcanex Voice version %s has no published image for ARM (%s). Use a release that includes ARM images.\n' "$1" "$2"
}

# The most recent release is the greatest final version tag in the clone. The kit and Compose come from
# this repository, and CI tags a commit on main. Exclude prereleases unless explicitly requested.
# Return X.Y.Z, or nothing before the first release.
is_clone() { have git && git -C "$REPO_DIR" rev-parse --git-dir >/dev/null 2>&1; }
fetch_versions() { git -C "$REPO_DIR" fetch --tags --quiet origin; }
latest_version() {
  local tag
  tag="$(git -C "$REPO_DIR" tag --list 'v[0-9]*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1 || true)"
  if [ -n "$tag" ]; then version_of_tag "$tag"; fi
}

# Docker
# The update agent (install/agent.sh) sets DESKVOICE_WHATSAPP=on in deploy/.env when the operator
# enables WAHA in the panel. Every installer command then includes its Compose profile. WhatsApp
# calling through WaCalls follows the same pattern with profile `whatsapp-calls` and
# DESKVOICE_WHATSAPP_CALLS=on.
whatsapp_enabled() { [ "$(env_get "$ENV_FILE" DESKVOICE_WHATSAPP)" = on ]; }
whatsapp_calls_enabled() { [ "$(env_get "$ENV_FILE" DESKVOICE_WHATSAPP_CALLS)" = on ]; }
dc() {
  local profile=""
  if whatsapp_enabled; then profile="--profile whatsapp"; fi
  if whatsapp_calls_enabled; then profile="$profile --profile whatsapp-calls"; fi
  # shellcheck disable=SC2086  # Deliberately expands to either no arguments or pairs of words.
  if [ -f "$PROXY_OVERRIDE" ]; then
    docker compose --env-file "$IMAGES_FILE" --env-file "$ENV_FILE" $profile -f "$DEPLOY_DIR/docker-compose.yml" -f "$PROXY_OVERRIDE" "$@"
  else
    docker compose --env-file "$IMAGES_FILE" --env-file "$ENV_FILE" $profile -f "$DEPLOY_DIR/docker-compose.yml" "$@"
  fi
}
# Compose uses the fixed project name `deskvoice`. Another clone would target the same containers and
# could overwrite secrets or switch their version and database. Return the other deploy directory if it
# owns this machine's installation, including stopped containers. Return nothing for a new
# installation, this directory owning it, or an unreachable Docker daemon. Commands handle Docker
# connectivity later.
foreign_install_dir() {
  local dirs dir mine theirs
  have docker || return 0
  dirs="$(docker ps -a --filter label=com.docker.compose.project=deskvoice --format '{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null)" || return 0
  [ -n "$dirs" ] || return 0
  mine="$(cd "$DEPLOY_DIR" 2>/dev/null && pwd -P)"
  while IFS= read -r dir; do
    # A missing or stale owner label does not identify this directory.
    theirs="$(cd "$dir" 2>/dev/null && pwd -P || true)"
    if [ -z "$theirs" ] || [ "$theirs" != "$mine" ]; then echo "${dir:-a directory Docker did not report}"; return 0; fi
  done <<EOF
$(printf '%s\n' "$dirs" | sort -u)
EOF
}
# Stop before making changes if a different directory owns the running installation.
refuse_foreign_install() {
  local other
  other="$(foreign_install_dir)"
  [ -n "$other" ] || return 0
  # The owning path may no longer exist or may belong to another user. Sending the operator there would
  # not help.
  [ -d "$other" ] || die "This installation was set up from $other, which no longer exists. This command is running from $DEPLOY_DIR. No changes were made." "To adopt the installation from this directory and keep the data, copy deploy/.env, deploy/app.env and deploy/migrate.env from the previous directory or backup to $DEPLOY_DIR, then run DESKVOICE_ADOPT=yes bash $KIT_DIR/install.sh."
  die "This installation is managed from another directory ($other). Running the command from $DEPLOY_DIR could apply different secrets, images, or database settings. No changes were made." "Run this command from the installation directory: cd $(dirname "$other") && bash install/$(basename "$0")"
}
require_install() {
  local f
  # Check ownership before local files. A second clone has no files, so asking the operator to install
  # it would be wrong.
  refuse_foreign_install
  for f in "$ENV_FILE" "$APP_ENV_FILE" "$MIGRATE_ENV_FILE"; do
    [ -f "$f" ] || die "Missing $f. Arcanex Voice is not installed here, or the installation did not finish." "Run bash install/install.sh."
  done
  have docker || die "Docker is not installed." "Run bash install/install.sh to install Docker."
}
psql_db() {  # psql_db <database> <sql> returns raw output, one line per record.
  dc exec -T postgres psql -U "$DB_USER" -d "$1" -v ON_ERROR_STOP=1 -At -c "$2"
}

# Print the exact row count for each table as `table=number`, sorted by table name.
table_counts() {  # table_counts <banco>
  psql_db "$1" "select table_name || '=' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name"
}

# Compare a backup manifest with the restored database counts.
# Print one line per mismatched table and return 1 if any differ.
#   compare_counts <manifest> <file with table=count>
compare_counts() {
  local found status=0
  # Avoid PIPESTATUS here. On Bash 3.2, the error trap reset it and a mismatch was reported as equal.
  found="$(awk -F= '
    FNR == NR { if ($1 ~ /^table:/) { expected[substr($1, 7)] = $2; total++ } ; next }
    { actual[$1] = $2 }
    END {
      if (total == 0) { print "the manifest lists no tables"; exit 1 }
      for (t in expected) {
        if (!(t in actual)) { printf "table %s: the backup had %s rows but the restored database has no such table\n", t, expected[t]; bad = 1 }
        else if (actual[t] != expected[t]) { printf "table %s: the backup had %s rows and the restored database has %s\n", t, expected[t], actual[t]; bad = 1 }
      }
      for (t in actual) if (!(t in expected)) { printf "table %s: found %s rows in the restored database but no such table in the backup\n", t, actual[t]; bad = 1 }
      exit bad
    }' "$1" "$2")" || status=$?
  if [ -n "$found" ]; then printf '%s\n' "$found" | sort; fi
  return "$status"
}

# Update agent scheduling
# Run install/agent.sh every minute via a systemd timer or an /etc/cron.d entry. If neither exists, the
# panel reports the agent as unavailable. Repeated runs rewrite only changed files.
AGENT_STATE_DIR="$DEPLOY_DIR/agent"   # Agent lock, log, and pending result.
AGENT_UNIT="deskvoice-agent"
# Tests supply temporary scheduler configuration directories and leave systemd and cron alone.
SYSTEMD_DIR="${DESKVOICE_SYSTEMD_DIR:-/etc/systemd/system}"
SYSTEMD_RUN_DIR="${DESKVOICE_SYSTEMD_RUN_DIR:-/run/systemd/system}"
CRON_DIR="${DESKVOICE_CRON_DIR:-/etc/cron.d}"
DOCKER_USER_UNIT_FILE="$SYSTEMD_DIR/deskvoice-docker-user.service"
docker_user_unit_specs() {  # The DOCKER-USER service restores these ports at boot.
  [ -f "$DOCKER_USER_UNIT_FILE" ] || return 0
  sed -n 's|^ExecStart=.*/docker-user\.sh apply \(.*\)$|\1|p' "$DOCKER_USER_UNIT_FILE"
}
agent_scheduler() {  # → systemd | cron | none
  if have systemctl && [ -d "$SYSTEMD_RUN_DIR" ]; then echo systemd
  elif [ -d "$CRON_DIR" ]; then echo cron
  else echo none; fi
}
owner_of() { if stat -c %U "$1" >/dev/null 2>&1; then stat -c %U "$1"; else stat -f %Su "$1"; fi; }
# Write a system file, using non-interactive sudo if the destination needs it. The agent has no
# terminal, so a password prompt would stall updates.
root_install() {  # root_install <origem> <destino>
  if [ -w "$(dirname "$2")" ]; then install -m 644 "$1" "$2"
  elif have sudo; then sudo -n install -m 644 "$1" "$2"
  else return 1; fi
}
root_systemctl() {
  if [ "$(id -u)" = 0 ]; then systemctl "$@"
  elif have sudo; then sudo -n systemctl "$@"
  else return 1; fi
}
# Install or update the agent schedule. On failure, print a warning with the command to run and return
# 0 so the caller can continue.
install_agent_schedule() {
  local kind user file tmp changed=0 manual="sudo bash $KIT_DIR/agent.sh --install"
  kind="$(agent_scheduler)"
  if [ "$kind" = none ]; then
    warn "Neither systemd nor cron is available. The dashboard will report the update agent as not installed. Run updates with bash install/update.sh."
    return 0
  fi
  # The path appears unquoted in a systemd unit and a cron entry.
  case "$REPO_DIR" in *[!A-Za-z0-9_./-]*)
    warn "The path $REPO_DIR contains a space or special character, so the update agent was not scheduled. Run updates with bash install/update.sh."
    return 0 ;;
  esac
  user="$(owner_of "$REPO_DIR")"
  # Prepare this in a temporary directory because the agent owns its state directory and this step can
  # run as root.
  tmp="$(mktemp -d)"
  if [ "$kind" = systemd ]; then
    AGENT_USER="$user" AGENT_DIR="$REPO_DIR" TEMPLATE_VARS="AGENT_USER AGENT_DIR" render_template "$KIT_DIR/$AGENT_UNIT.service.tmpl" "$tmp/$AGENT_UNIT.service"
    cp "$KIT_DIR/$AGENT_UNIT.timer" "$tmp/$AGENT_UNIT.timer"
    for file in "$AGENT_UNIT.service" "$AGENT_UNIT.timer"; do
      cmp -s "$tmp/$file" "$SYSTEMD_DIR/$file" && continue
      root_install "$tmp/$file" "$SYSTEMD_DIR/$file" || { rm -rf "$tmp"; warn "Could not write $SYSTEMD_DIR/$file without administrator privileges. To schedule the update agent, run $manual"; return 0; }
      changed=1
    done
    rm -rf "$tmp"
    if [ "$changed" = 1 ]; then root_systemctl daemon-reload || true; fi
    if [ "$changed" = 1 ] || ! systemctl is-enabled --quiet "$AGENT_UNIT.timer" 2>/dev/null; then
      root_systemctl enable --now "$AGENT_UNIT.timer" >/dev/null 2>&1 || { warn "Saved the update agent schedule but could not enable it. Run $manual once."; return 0; }
    fi
    ok "Update agent scheduled with systemd ($AGENT_UNIT.timer, once a minute as $user)"
  else
    {
      echo "# Generated by the Arcanex Voice installer. To change it, run bash install/agent.sh --install."
      echo "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
      echo "* * * * * $user bash $KIT_DIR/agent.sh --jitter >/dev/null 2>&1"
    } > "$tmp/$AGENT_UNIT.cron"
    if ! cmp -s "$tmp/$AGENT_UNIT.cron" "$CRON_DIR/$AGENT_UNIT"; then
      root_install "$tmp/$AGENT_UNIT.cron" "$CRON_DIR/$AGENT_UNIT" || { rm -rf "$tmp"; warn "Could not write $CRON_DIR/$AGENT_UNIT without administrator privileges. To schedule the update agent, run $manual"; return 0; }
    fi
    rm -rf "$tmp"
    ok "Update agent scheduled with cron ($CRON_DIR/$AGENT_UNIT, once a minute as $user)"
  fi
}
# After an update or rollback replaces a bind-mounted file, the running container may still read the
# old inode. Upgrades from 0.1.0, whose updater did not restart Caddy, could miss the rule blocking the
# agent route. Compare contents because a checkout resets file timestamps.
# mount_differs <service> <container path> <host file> returns 0 if they differ.
mount_differs() { ! dc exec -T "$1" cat "$2" 2>/dev/null | cmp -s - "$3"; }
# Restart Caddy only if its mounted Caddyfile differs from the file on disk. Repeated calls are safe.
converge_caddy() {
  [ -n "$(dc ps -q --status running caddy 2>/dev/null)" ] || return 0
  [ -f "$DEPLOY_DIR/Caddyfile" ] || return 0
  mount_differs caddy /etc/caddy/Caddyfile "$DEPLOY_DIR/Caddyfile" || return 0
  info "Restarting Caddy to read this version's Caddyfile. The dashboard will be briefly unavailable."
  dc restart caddy >/dev/null 2>&1 || warn "Could not restart Caddy. Run docker restart deskvoice-caddy-1"
}
# Compose mounts the seven Asterisk configuration files individually. Restarting Asterisk drops active
# calls, but module reloads preserve them.
# If a mount still reads an older inode, restart to pick up the new one. Otherwise, reload each changed
# module recorded by render_asterisk_config. `module reload` reports individual results and `core
# reload` does not. Restart with an explanation if a reload fails.
# modules.conf is read only at startup and has no asterisk_module_of entry. Any change requires a
# restart.
# Under Asterisk 20's default allow_reload=no (res/res_pjsip/config_transport.c), reloading PJSIP does
# not apply changes to protocol, bind, TLS, TCP, ToS, or CoS. The installer templates leave these
# alone, but a release that changes them needs a restart.
asterisk_module_of() {
  case "$1" in
    extensions.conf) echo pbx_config ;; http.conf) echo http ;; ari.conf) echo res_ari ;;
    rtp.conf) echo res_rtp_asterisk ;; pjsip.conf) echo res_pjsip ;; logger.conf) echo logger ;;
  esac
}
restart_asterisk() {  # restart_asterisk "<reason>"
  info "Restarting Asterisk: $1. This will disconnect active calls and briefly interrupt new calls."
  if dc restart asterisk >/dev/null 2>&1; then rm -f "$ASTERISK_PENDING"
  else warn "Could not restart Asterisk. Run docker restart deskvoice-asterisk-1"; fi
}
converge_asterisk() {
  local f stale="" modules="" out wanted reloaded
  # A stopped container will read the current files when it starts.
  if [ -z "$(dc ps -q --status running asterisk 2>/dev/null)" ]; then rm -f "$ASTERISK_PENDING"; return 0; fi
  for f in extensions http ari rtp pjsip modules logger; do
    [ -f "$GENERATED_DIR/$f.conf" ] || continue
    if mount_differs asterisk "/etc/asterisk/$f.conf" "$GENERATED_DIR/$f.conf"; then stale="$f.conf"; break; fi
  done
  if [ -n "$stale" ]; then restart_asterisk "the container still sees the old version of $stale and a reload cannot read the replacement"; return 0; fi
  [ -s "$ASTERISK_PENDING" ] || { rm -f "$ASTERISK_PENDING"; return 0; }
  if grep -qx modules.conf "$ASTERISK_PENDING"; then restart_asterisk "Asterisk reads the module list only at startup"; return 0; fi
  while read -r f; do modules="$modules $(asterisk_module_of "$f")"; done < <(sort -u "$ASTERISK_PENDING")
  out="$(dc exec -T asterisk asterisk -rx "module reload$modules" 2>&1 || true)"
  wanted="$(echo "$modules" | wc -w | tr -d ' ')"
  reloaded="$(printf '%s\n' "$out" | grep -c 'reloaded successfully' || true)"
  if [ "$reloaded" = "$wanted" ]; then
    ok "Reloaded Asterisk configuration ($(sort -u "$ASTERISK_PENDING" | tr '\n' ' ' | sed 's/ $//')) without dropping calls"
    rm -f "$ASTERISK_PENDING"
  else
    restart_asterisk "configuration reload failed ($(printf '%s' "$out" | tr '\n' ' ' | cut -c1-200))"
  fi
}
# Prepare an existing installation for updates from the panel by providing the agent secret, recreating
# the panel when needed, and scheduling the agent.
converge_agent() {
  if ensure_agent_token && [ -n "$(dc ps -q --status running panel 2>/dev/null)" ]; then
    info "Recreating the dashboard to load the update agent token. The dashboard will be briefly unavailable."
    dc up -d panel >/dev/null 2>&1 || warn "Could not recreate the dashboard. Run bash install/install.sh"
  fi
  converge_caddy
  install_agent_schedule
}

# Create both WAHA and WaCalls keys in .env on every installation so the operator can enable them
# without recreating services. An installation updated by an older updater may need the keys created
# here and the recipients recreated.
converge_whatsapp_keys() {
  local created=1
  if ensure_waha; then created=0; fi
  if ensure_wacalls; then created=0; fi
  if [ "$created" = 0 ] && [ -n "$(dc ps -q --status running panel 2>/dev/null)" ]; then
    info "Recreating the dashboard, voice, and routines to load WhatsApp service keys. They will be briefly unavailable."
    dc up -d >/dev/null 2>&1 || warn "Could not recreate the services. Run bash install/install.sh"
  fi
}

# Redact secrets from output and files
# Replace values from .env and strings resembling passwords, keys, or tokens with ***. Abbreviate
# callers' email addresses and phone numbers. Use a letters-only final domain label to avoid treating
# pnpm package versions such as `package@1.2.3` as email addresses.
SECRET_KEYS="POSTGRES_PASSWORD APP_DB_PASSWORD SYSTEM_DB_PASSWORD DESKVOICE_SECRET_KEY INTERNAL_TOKEN ARI_PASSWORD UPDATE_AGENT_TOKEN WAHA_API_KEY WACALLS_API_TOKEN WACALLS_ADMIN_PASSWORD"
mask_secrets() {  # ... | mask_secrets   (reads secrets from all three environment files)
  local f key list=""
  for f in "$ENV_FILE" "$APP_ENV_FILE" "$MIGRATE_ENV_FILE"; do
    for key in $SECRET_KEYS; do list="$list$(env_get "$f" "$key")"$'\n'; done
  done
  MASK_VALUES="$list" awk '
    BEGIN { n = split(ENVIRON["MASK_VALUES"], secrets, "\n") }
    { line = $0
      for (i = 1; i <= n; i++) {
        if (length(secrets[i]) < 6) continue
        out = ""
        while ((p = index(line, secrets[i])) > 0) { out = out substr(line, 1, p - 1) "***"; line = substr(line, p + length(secrets[i])) }
        line = out line
      }
      print line }' \
  | sed -E \
      -e 's#(://[^:/@[:space:]]+):[^@[:space:]]+@#\1:***@#g' \
      -e 's#(([Pp]assword|PASSWORD|[Ss]enha|SENHA|[Ss]ecret|SECRET|[Tt]oken|TOKEN|[Aa]pi[_-]?[Kk]ey|API_KEY|SECRET_KEY)[A-Za-z_]*"?[[:space:]]*[=:][[:space:]]*"?)[^[:space:]",}]+#\1***#g' \
      -e 's#(Bearer|Basic) [A-Za-z0-9._~+/=-]+#\1 ***#g' \
      -e 's#[A-Za-z0-9._%+-]+@(([A-Za-z0-9-]+\.)+[A-Za-z]{2,})#***@\1#g' \
      -e 's#(^|[^0-9.])(\+?[0-9]{4})[0-9]{4,9}([0-9]{2})([^0-9.]|$)#\1\2****\3\4#g'
}

# Read host information
udp_ports_in_use() { if have ss; then { ss -Hlun 2>/dev/null || true; } | ports_from_ss; fi; }
tcp_ports_in_use() { if have ss; then { ss -Hltn 2>/dev/null || true; } | ports_from_ss; fi; }
interface_ip() {
  local ip=""
  if have ip; then ip="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1 || true)"; fi
  if [ -z "$ip" ] && have hostname; then ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"; fi
  echo "$ip"
}
PUBLIC_IP_SOURCES="${DESKVOICE_IP_SOURCES:-https://api.ipify.org https://ifconfig.me/ip https://icanhazip.com}"
discover_public_ip() {  # Try each source and return an empty string if none yields a valid IP.
  local url ip
  have curl || return 0
  for url in $PUBLIC_IP_SOURCES; do
    ip="$(curl -4 -fsS --max-time 6 "$url" 2>/dev/null | tr -d '[:space:]' || true)"
    if valid_ipv4 "$ip" >/dev/null 2>&1; then echo "$ip"; return 0; fi
  done
}
