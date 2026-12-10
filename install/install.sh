#!/usr/bin/env bash
# Install Arcanex Voice. You can run the installer again to continue without replacing existing secrets.
#
#   bash install/install.sh                 prompt for settings
#   bash install/install.sh --dry-run       show what would change
#   bash install/install.sh --yes           read answers from DESKVOICE_* variables
#   bash install/install.sh --yes --answers answers.env
#                                            read answers from a KEY=value file
#   --force                                  continue on an unsupported operating system
#   --build                                  build the images from this local checkout
#
# The installer uses the latest published release and records its version in deploy/.env.
# If there is no release yet, it builds the images on this machine.
#
# Answers accepted as variables or lines in the answers file:
#   DESKVOICE_DOMAIN           dashboard domain for HTTPS. If empty, the dashboard is local to
#                              the VPS (127.0.0.1) by default. Access it through an SSH tunnel.
#   DESKVOICE_ORG_NAME         organization name
#   DESKVOICE_OWNER_NAME       your name
#   DESKVOICE_OWNER_EMAIL      your email address for signing in
#   DESKVOICE_OWNER_PASSWORD   dashboard password (at least 10 characters)
#   DESKVOICE_PUBLIC_IP        public IP address if automatic detection fails
#   DESKVOICE_PANEL_LOCAL_ONLY=yes    make the dashboard local to the VPS and use an SSH tunnel.
#                              This is the default for new installs without a domain. Use it to
#                              close public HTTP access on an existing installation.
#   DESKVOICE_PANEL_PUBLIC_HTTP=yes   publish over HTTP without a domain. Passwords are sent in
#                              plain text. Opt in only for testing.
#                              Both settings require exactly yes and an empty domain. Other values
#                              or a configured domain cause the installer to stop with an error.
#   DESKVOICE_PANEL_PORT       local dashboard port. Defaults to 3080 or the next available port.
#                              Use it without a domain or when another proxy occupies ports 80/443.
#   DESKVOICE_APPLY_UFW=yes    apply ufw rules without prompting. This has no effect if ufw is inactive.
#   DESKVOICE_DOCKER_USER_DROP Docker-published ports to block externally (for example
#                              "5060/udp" or "5060/udp 10000:10200/udp"). The installer writes rules
#                              in DOCKER-USER and restores them at boot and after Docker restarts.
#                              See docs/fundacao/ufw-e-docker.md. Blocking 5060/udp prevents inbound
#                              SIP calls. Make sure calls reach Asterisk another way before blocking it.
#   DESKVOICE_PROXY_NETWORK    Docker network of another system's proxy on this VPS (for example,
#                              deskcommcrm_caddy-sites). Arcanex Voice Caddy joins it as deskvoice and
#                              the connection survives updates. Leave empty to keep the saved network
#                              or use off to remove it. See docs/guides/na-mesma-vps-do-crm.md.
#   DESKVOICE_RTP_START / DESKVOICE_RTP_END   use a different audio port range
#   DESKVOICE_VERSION          use a specific published release, such as 0.3.0.
#                              Combining this variable with --build is an error.
#   DESKVOICE_ADOPT=yes (or --adopt)  take over an installation whose original directory is gone.
#                              First copy all three deploy/ environment files from the original
#                              installation. Adoption keeps the existing data volumes.
#
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

original_args=("$@")
# The website gives the same command for every system. Options mean an operator who knows the host.
if [ $# = 0 ] && [ -t 0 ]; then
  case "$(uname -s)" in
    Darwin) exec bash "$REPO_DIR/install/mac.sh" ;;
    MINGW*|MSYS*|CYGWIN*) die "On Windows, the installer runs from PowerShell." "Open PowerShell in this folder and run: powershell -ExecutionPolicy Bypass -File install\\windows.ps1" ;;
  esac
fi
ASSUME_YES=0; DRY_RUN=0; FORCE=0; BUILD=0; answers_file=""
while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y) ASSUME_YES=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --force) FORCE=1 ;;
    --build) BUILD=1 ;;
    --adopt) DESKVOICE_ADOPT=yes ;;
    --answers) answers_file="${2:-}"; shift ;;
    -h|--help) sed -n '2,47p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $1." "Run bash install/install.sh --help to see available options." ;;
  esac
  shift
done

if [ -n "$answers_file" ]; then
  [ -f "$answers_file" ] || die "Could not find the answers file $answers_file." "Check the path. Write each answer as DESKVOICE_OPTION=value on its own line."
  # Read the answers file line by line without executing it. Accept only DESKVOICE_* keys.
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in DESKVOICE_[A-Z_]*=*) export "${line%%=*}=${line#*=}" ;; esac
  done < "$answers_file"
fi

# Validate the values of the dashboard exposure options in every mode before writing files. Once the
# domain and port availability determine the mode, reject options that would have no effect.
for option in DESKVOICE_PANEL_LOCAL_ONLY DESKVOICE_PANEL_PUBLIC_HTTP DESKVOICE_APPLY_UFW DESKVOICE_ADOPT; do
  case "$(printenv "$option" || true)" in
    ""|yes) ;;
    *) die "Invalid value for $option ($(printenv "$option"))." "The only accepted value is lowercase yes: $option=yes. Leave the variable unset to use the default." ;;
  esac
done
if [ -n "${DESKVOICE_PANEL_LOCAL_ONLY:-}" ] && [ -n "${DESKVOICE_PANEL_PUBLIC_HTTP:-}" ]; then
  die "DESKVOICE_PANEL_LOCAL_ONLY=yes and DESKVOICE_PANEL_PUBLIC_HTTP=yes request conflicting dashboard access modes." "Choose one setting and run the installer again."
fi
# Validate the DOCKER-USER port before writing anything.
for spec in ${DESKVOICE_DOCKER_USER_DROP:-}; do
  docker_user_spec_valid "$spec" || die "Invalid port '$spec' in DESKVOICE_DOCKER_USER_DROP." "Use the ufw format, for example 5060/udp or 10000:10200/udp. Leave the variable unset to keep ports open."
done
if [ -n "${DESKVOICE_PANEL_PORT:-}" ]; then
  valid_port "$DESKVOICE_PANEL_PORT" >/dev/null || die "Invalid dashboard port in DESKVOICE_PANEL_PORT ($DESKVOICE_PANEL_PORT)." "Enter a port from 1 to 65535, or leave the variable unset."
fi
if [ -n "${DESKVOICE_PROXY_NETWORK:-}" ] && ! [[ "$DESKVOICE_PROXY_NETWORK" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; then
  die "Invalid network name in DESKVOICE_PROXY_NETWORK ($DESKVOICE_PROXY_NETWORK)." "Use a name from docker network ls (for example deskcommcrm_caddy-sites), set it to off to remove the saved network, or leave it unset."
fi
if [ "$BUILD" = 1 ] && [ -n "${DESKVOICE_VERSION:-}" ]; then
  die "DESKVOICE_VERSION=$DESKVOICE_VERSION and --build are mutually exclusive." "Unset DESKVOICE_VERSION to build from this checkout, or remove --build to install the published images for that version."
fi
# An existing installation must belong to this directory. Explicit adoption is available only if the
# original owning directory is gone.
adopt_from=""
if [ -z "${DESKVOICE_ADOPT:-}" ]; then refuse_foreign_install
else
  adopt_from="$(foreign_install_dir)"
  [ -n "$adopt_from" ] || die "DESKVOICE_ADOPT=yes requires an installation whose original directory is gone. No such installation was found." "Run without DESKVOICE_ADOPT: bash install/install.sh"
  # If the original directory still existed, both directories would control the same containers.
  [ ! -d "$adopt_from" ] || die "The existing installation is managed from $adopt_from, which still exists. Adopting it here would let both directories manage the same containers. No changes were made." "Run from the existing checkout: cd $(dirname "$adopt_from") && bash install/install.sh"
  # These files contain secrets and the Postgres volume already holds the database password. New
  # secrets would leave the panel and migrations unable to connect to the existing database.
  for f in "$ENV_FILE" "$APP_ENV_FILE" "$MIGRATE_ENV_FILE"; do
    [ -f "$f" ] || die "Missing $f. Adoption requires the original configuration from $adopt_from because the database rejects new secrets. No changes were made." "Copy deploy/.env, deploy/app.env and deploy/migrate.env from the old directory or its backup to $DEPLOY_DIR. Then run DESKVOICE_ADOPT=yes bash install/install.sh"
  done
  ok "Adoption: this directory now manages the installation originally created from $adopt_from"
fi

SUDO=""; if [ "$(id -u)" != 0 ] && have sudo; then SUDO="sudo"; fi
# Use the host's package manager to print recovery commands. AlmaLinux and Rocky use dnf.
pkg_install="${SUDO:+$SUDO }apt-get update && ${SUDO:+$SUDO }apt-get install -y"
if ! have apt-get && have dnf; then pkg_install="${SUDO:+$SUDO }dnf install -y"; fi
# Use the host's SSH user in the tunnel command.
ssh_user="${SUDO_USER:-$(id -un)}"
would() { info "[dry run] would: $*"; }
# Stop a real install on this condition. Warn and continue in a dry run so the operator gets the full
# report.
blocker() {
  if [ "$DRY_RUN" = 1 ]; then warn "$1 (this would stop a real install. Fix: $2)"; else die "$1" "$2"; fi
}
show_logs() {  # Show the service’s latest log lines with secrets redacted.
  printf '\n  Last log lines for %s:\n' "$1" >&2
  dc logs --no-color --tail 30 "$1" 2>&1 | mask_secrets | sed 's/^/    /' >&2 || true
}
# Usage: ask <destination variable> <answer variable> <prompt> <validator> [secret=1]
ask() {
  local dest="$1" source_var="$2" question="$3" validator="$4" secret="${5:-0}" value reason
  value="$(printenv "$source_var" || true)"
  if [ "$ASSUME_YES" = 1 ]; then
    reason="$("$validator" "$value")" || die "Invalid answer in $source_var: $reason." "Correct $source_var and run the installer again."
  else
    while :; do
      if [ "$secret" = 1 ]; then read -r -s -p "  $question: " value || die "Could not read the answer." "Use an interactive terminal or pass --yes and the DESKVOICE_* variables."; echo
      else read -r -p "  $question${value:+ [$value]}: " typed || die "Could not read the answer." "Use an interactive terminal or pass --yes and the DESKVOICE_* variables."; value="${typed:-$value}"; fi
      if reason="$("$validator" "$value")"; then break; fi
      warn "Invalid answer: $reason. Try again."
      [ "$secret" = 1 ] || value=""
    done
  fi
  printf -v "$dest" '%s' "$value"
}
owner_exists() {
  local n
  n="$(psql_db "$DB_NAME" 'select count(*) from users' 2>/dev/null || true)"
  [ -n "$n" ] && [ "$n" -gt 0 ] 2>/dev/null
}
ours_running() { [ -f "$ENV_FILE" ] && have docker && [ -n "$(dc ps -q --status running "$1" 2>/dev/null)" ]; }

[ "$DRY_RUN" = 1 ] && printf '%sDRY RUN: no changes will be made on this machine.%s\n' "$C_BLD" "$C_OFF"

# ═════════════════════════════════════════════════════════════════════════════
step "1 of 5 · Checking this machine"
os_id=""; os_version=""
if [ -r /etc/os-release ]; then
  os_id="$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"')"; os_version="$(sed -n 's/^VERSION_ID=//p' /etc/os-release | tr -d '"')"
fi
if os_supported "$os_id" "$os_version"; then ok "Operating system: $os_id $os_version"
elif [ "$FORCE" = 1 ]; then warn "Operating system ${os_id:-unknown} ${os_version} is untested. Continuing because --force was set."
else blocker "Operating system ${os_id:-$(uname -s)} ${os_version} is unsupported. Supported systems: $SUPPORTED_SYSTEMS." "Use a supported VPS, or run again with --force to continue anyway."; fi

arch="$(uname -m)"
if arch_supported "$arch"; then ok "Processor: $arch"
else blocker "There is no Arcanex Voice image for this processor ($arch)." "Use an x86_64 (amd64) or 64-bit ARM (arm64) VPS, or run with --build to build here."; fi

if [ -r /proc/meminfo ]; then
  ram_mb="$(awk '/^MemTotal:/ { print int($2 / 1024) }' /proc/meminfo)"
  if [ "$ram_mb" -lt 1900 ]; then warn "Memory: ${ram_mb} MB. Building images on this machine may require at least 2 GB. Installation was verified on an 8 GB VPS. Minimum installation memory has yet to be measured."
  else ok "Memory: ${ram_mb} MB"; fi
else warn "Could not read the available memory. Installation was verified on an 8 GB VPS. Minimum installation memory has yet to be measured."; fi
disk_mb="$(df -Pm "$REPO_DIR" | awk 'NR == 2 { print $4 }')"
if [ "$disk_mb" -lt 10240 ]; then warn "Disk: $((disk_mb / 1024)) GB free. Images and backups may need at least 10 GB."
else ok "Disk: $((disk_mb / 1024)) GB free"; fi

if ! have docker; then
  warn "Docker is not installed."
  if [ "$DRY_RUN" = 1 ]; then would "ask before installing Docker with the official script (https://get.docker.com)"
  elif confirm "Install Docker now with the official script (get.docker.com)?"; then
    # Ubuntu Desktop and minimal Debian come without curl.
    have curl || { info "Installing curl"; bash -c "$pkg_install curl ca-certificates" >/dev/null 2>&1 || true; }
    have curl || die "Downloading the Docker installer requires curl." "Run $pkg_install curl, then run the installer again."
    curl -fsSL https://get.docker.com | $SUDO sh || die "Docker installation failed." "Check the message above and see https://docs.docker.com/engine/install/ before trying again."
    have docker || die "The Docker installer finished but the docker command is unavailable." "Open a new terminal session and run the installer again."
    ok "Docker installed"
  else die "Installation requires Docker." "Install Docker using https://docs.docker.com/engine/install/ and run the installer again."; fi
fi
# A Docker package can be installed with its service stopped (observed with docker-ce on AlmaLinux on
# November 12, 2026). If systemd and administrator permissions are available, start it and check again.
docker_start_tried=""
start_docker_service() {
  [ -z "$docker_start_tried" ] || return 1
  docker_start_tried=1
  [ "$(agent_scheduler)" = systemd ] || return 1
  [ "$(id -u)" = 0 ] || [ -n "$SUDO" ] || return 1
  if [ "$DRY_RUN" = 1 ]; then would "start Docker (${SUDO:+$SUDO }systemctl enable --now docker) and check it again"; return 0; fi
  info "Docker did not respond. Starting it with ${SUDO:+$SUDO }systemctl enable --now docker"
  $SUDO systemctl enable --now docker >/dev/null 2>&1 && docker info >/dev/null 2>&1
}
# Docker's installer does not authorize a regular user. Add the user to the docker group and continue in
# this terminal through `sg`, so a first installation does not stop to ask for a new session.
if [ "$DRY_RUN" != 1 ] && [ -z "${DESKVOICE_DOCKER_GROUP:-}" ] && [ -n "$SUDO" ] && have docker && have sg \
  && ! docker info >/dev/null 2>&1; then
  start_docker_service || true
  if ! docker info >/dev/null 2>&1 && $SUDO docker info >/dev/null 2>&1 \
    && confirm "Allow the user $(id -un) to run Docker (adds it to the docker group)?"; then
    $SUDO usermod -aG docker "$(id -un)"
    export DESKVOICE_DOCKER_GROUP=1
    exec sg docker -c "$(printf '%q ' bash "$REPO_DIR/install/install.sh" ${original_args[@]+"${original_args[@]}"})"
  fi
fi
if have docker; then
  if ! docker compose version >/dev/null 2>&1; then
    blocker "Docker is installed, but the Compose plugin is missing." "Run $pkg_install docker-compose-plugin."
  elif ! docker info >/dev/null 2>&1 && ! start_docker_service; then
    blocker "This user cannot access Docker, or the Docker service is stopped." "Run $SUDO systemctl start docker ; $SUDO usermod -aG docker $(id -un) then open a new terminal session and run the installer again."
  else ok "Docker and Compose: $(docker compose version --short 2>/dev/null || echo ok)"; fi
fi
# SELinux can block container mounts when the host is enforcing and Docker enables selinux-enabled. The
# docker-ce package leaves this off. The kit does not label mounts and no installation has verified
# this combination, so warn and continue.
if have getenforce && [ "$(getenforce 2>/dev/null || true)" = Enforcing ] \
  && docker info --format '{{.SecurityOptions}}' 2>/dev/null | grep -q 'name=selinux'; then
  warn "SELinux is enforcing and Docker is using it. Arcanex Voice is unverified in this mode. If a service cannot start or read its mounted configuration, check SELinux first."
fi

# Record the published image version or `local` for a build made here. A moving tag cannot identify
# what the installation runs.
recorded="$(version_of_tag "$(env_get "$ENV_FILE" DESKVOICE_VERSION)")"
version=""
if [ "$BUILD" = 1 ]; then
  version="$LOCAL_VERSION"
  ok "Version: building images from this checkout (--build)"
elif [ -n "${DESKVOICE_VERSION:-}" ]; then
  version="$(version_of_tag "$DESKVOICE_VERSION")"
  is_version "$version" || die "Invalid DESKVOICE_VERSION ($DESKVOICE_VERSION)." "Use a published version number such as 0.3.0."
  ok "Version: $version (from DESKVOICE_VERSION)"
elif is_version "$recorded"; then
  # A reinstall preserves the current version. Use update.sh to change versions with a backup.
  version="$recorded"
  ok "Version: $version (already installed). To change it, run bash install/update.sh."
elif ! is_clone; then
  blocker "Could not find the latest release. This directory is not a Git checkout or Git is unavailable." "Run DESKVOICE_VERSION=<version> bash install/install.sh, or clone using the one-line command in the README."
else
  # The dry run uses the versions already known to the checkout and does not fetch.
  if [ "$DRY_RUN" != 1 ]; then
    fetch_versions || die "Git could not reach the repository to look up releases." "Check the VPS connection with git -C $REPO_DIR fetch --tags origin and run the installer again. If you know the version, run DESKVOICE_VERSION=<version> bash install/install.sh."
  fi
  version="$(latest_version)"
  if [ -n "$version" ]; then ok "Version: $version, the latest release"
  else
    version="$LOCAL_VERSION"
    warn "Arcanex Voice has no published release yet. Images will be built here. This takes a few minutes and uses CPU and memory."
  fi
fi
# Use Compose, the Caddyfile, and installer scripts from the same revision as the published image. The
# one-line installer checks out the matching tag. A manual clone may still be on main.
if is_version "$version" && is_clone && [ "$DRY_RUN" != 1 ]; then
  tag="$(tag_of_version "$version")"
  if [ "$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null)" != "$(git -C "$REPO_DIR" rev-parse "refs/tags/$tag^{commit}" 2>/dev/null)" ]; then
    # A fresh clone is on main, usually ahead of the release. Switch to the release and continue there.
    # Leave any checkout alone that has an installation, local changes, or commits of its own.
    if [ ! -f "$ENV_FILE" ] && [ -z "$(git -C "$REPO_DIR" status --porcelain 2>/dev/null)" ] \
      && git -C "$REPO_DIR" merge-base --is-ancestor HEAD refs/remotes/origin/main 2>/dev/null \
      && git -C "$REPO_DIR" checkout --quiet "$tag" 2>/dev/null; then
      ok "Using the files of release $version"
      exec bash "$REPO_DIR/install/install.sh" ${original_args[@]+"${original_args[@]}"}
    fi
    blocker "This checkout does not match release $version, which the installer would use." "Run git -C $REPO_DIR checkout $tag && bash install/install.sh. To build this checkout instead, run bash install/install.sh --build."
  fi
fi
# Since 0017, published indexes list amd64 and arm64. Older releases have only amd64. On ARM, check the
# tag before pulling so the installer can explain a missing image. `--build` instead builds this
# checkout and records `local`.
if is_version "$version"; then
  case "$arch" in aarch64|arm64)
    arm64_rc=0; published_arm64 "$version" || arm64_rc=$?
    case "$arm64_rc" in
      0) ok "ARM image: version $version is available for arm64" ;;
      1) blocker "$(no_arm64_image "$version" "$arch")" "Use an x86_64 VPS, or build here with bash install/install.sh --build." ;;
      *) warn "Could not check the registry for an ARM image for version $version. If the download fails, build here with bash install/install.sh --build." ;;
    esac ;;
  esac
fi
# Compose gives shell variables priority over the environment file, so keep both values consistent.
export DESKVOICE_VERSION="$version"

# ═════════════════════════════════════════════════════════════════════════════
step "2 of 5 · Checking the network"
rtp_start="${DESKVOICE_RTP_START:-$(env_get "$ENV_FILE" RTP_START)}"; rtp_start="${rtp_start:-10000}"
rtp_end="${DESKVOICE_RTP_END:-$(env_get "$ENV_FILE" RTP_END)}"; rtp_end="${rtp_end:-10200}"
{ valid_port "$rtp_start" && valid_port "$rtp_end"; } >/dev/null && [ "$rtp_start" -lt "$rtp_end" ] \
  || die "Invalid audio port range ($rtp_start to $rtp_end)." "Use two increasing port numbers. The default is 10000 to 10200."

public_ip="${DESKVOICE_PUBLIC_IP:-}"
if [ -n "$public_ip" ]; then
  reason="$(valid_ipv4 "$public_ip")" || die "Invalid DESKVOICE_PUBLIC_IP: $reason." "Correct the address and run the installer again."
else
  public_ip="$(discover_public_ip)"
  if [ -z "$public_ip" ]; then
    warn "Could not detect the public IP address. The external lookup did not respond."
    [ "$ASSUME_YES" = 1 ] && die "Call audio requires a public IP address." "Find it in your provider dashboard and run again with DESKVOICE_PUBLIC_IP=<public IP>."
    ask public_ip DESKVOICE_PUBLIC_IP "Public IP address of this VPS (see your provider dashboard)" valid_ipv4
  fi
fi
if is_private_ipv4 "$public_ip"; then
  warn "The carrier cannot reach private IP address $public_ip. Check your public IP in the provider dashboard."
fi
local_ip="$(interface_ip)"
case "$(nat_status "$public_ip" "$local_ip")" in
  direct) ok "Public IP $public_ip is assigned directly to this machine" ;;
  nat)
    warn "Public IP $public_ip differs from the network interface IP $local_ip."
    info "The VPS is behind the provider router (NAT)."
    info "Arcanex Voice advertises the public IP address to the carrier."
    info "Open these ports in the provider firewall or security group:"
    info "    5060/udp   and   ${rtp_start}-${rtp_end}/udp" ;;
  *) warn "Public IP $public_ip. Could not read the network interface IP to check for NAT. If your provider has a firewall, open 5060/udp and ${rtp_start}-${rtp_end}/udp." ;;
esac

if ours_running asterisk; then
  ok "The existing Arcanex Voice Asterisk container already uses the telephony ports"
elif ! have ss; then
  warn "Could not check which ports are free because ss is unavailable."
else
  udp_busy="$(udp_ports_in_use)"
  if printf '%s\n' "$udp_busy" | grep -qx 5060; then
    blocker "5060/udp is already in use by another process, likely Asterisk or another PBX." "Identify it with $SUDO ss -lunp | grep :5060, stop it, and run the installer again."
  fi
  rtp_busy="$(printf '%s\n' "$udp_busy" | busy_in_range "$rtp_start" "$rtp_end" | tr '\n' ' ')"
  if [ -n "$rtp_busy" ]; then
    blocker "Another process is using audio ports: $rtp_busy" "Stop it or choose another range: DESKVOICE_RTP_START=20000 DESKVOICE_RTP_END=20200 bash install/install.sh"
  fi
  ok "Ports 5060/udp and ${rtp_start}-${rtp_end}/udp are free on this machine"
fi

# When another proxy uses ports 80/443, publish our Caddy over HTTP on one local port for the panel and
# browser calls.
busy80=0; busy443=0; own_caddy=0; proxy_mode=caddy; panel_port=""; panel_bind=""; proxy_holder=""; tcp_busy=""
if ours_running caddy; then own_caddy="$(own_caddy_on_80 1)"; fi
previous_entry="$(published_entry)"
# Preserve the existing dashboard exposure on a reinstall.
previous_exposure="$(published_exposure)"
if have ss; then
  tcp_busy="$(tcp_ports_in_use)"
  printf '%s\n' "$tcp_busy" | grep -qx 80 && busy80=1
  printf '%s\n' "$tcp_busy" | grep -qx 443 && busy443=1
  proxy_mode="$(decide_proxy_mode "$busy80" "$busy443" "$own_caddy")"
fi
# Use one local dashboard port without a domain or when another proxy owns 80/443. A reinstall keeps
# the port the operator's proxy or tunnel already uses.
panel_port="${DESKVOICE_PANEL_PORT:-}"
if [ -z "$panel_port" ] && [ -n "$previous_entry" ]; then panel_port="${previous_entry#* }"; fi
if [ -z "$panel_port" ]; then panel_port="$(printf '%s\n' "$tcp_busy" | pick_free_port 3080)"; fi
valid_port "$panel_port" >/dev/null || die "Invalid dashboard port ($panel_port)." "Set DESKVOICE_PANEL_PORT to a number between 1 and 65535."
if [ "$proxy_mode" = external ]; then
  if have docker; then proxy_holder="$(docker ps --filter publish=80 --filter publish=443 --format '{{.Names}} ({{.Image}})' 2>/dev/null | grep -v '^deskvoice-' | head -n 1 || true)"; fi
  warn "Ports 80/443 are already in use${proxy_holder:+ by $proxy_holder}."
  info "The dashboard and browser audio will share local port $panel_port."
  info "The installer will print the proxy settings you need."
elif have ss; then
  ok "Ports 80 and 443 are available. The dashboard uses them for HTTPS when you configure a domain."
else
  warn "Could not check ports 80 and 443 because ss is unavailable. An existing proxy on these ports can prevent the dashboard from starting. Install iproute2 and run the installer again."
fi

dim "These checks are local. Only a call confirms that your provider passes audio over UDP."
dim "Use the test on the Phone line page to verify your first call."

# ═════════════════════════════════════════════════════════════════════════════
step "3 of 5 · Configuring the dashboard"
domain_or_empty() { [ -z "$1" ] || valid_domain "$1"; }
[ -n "${DESKVOICE_DOMAIN:-}" ] || DESKVOICE_DOMAIN="$(env_get "$ENV_FILE" PANEL_DOMAIN | grep -v '^:80$' | grep -v '^localhost$' || true)"
export DESKVOICE_DOMAIN
[ "$ASSUME_YES" = 1 ] || info "Dashboard domain (for example, voice.example.com). Press Enter to continue without a domain."
ask domain DESKVOICE_DOMAIN "Dashboard domain" domain_or_empty
if [ -n "$domain" ] && have getent; then
  resolved="$(getent ahostsv4 "$domain" 2>/dev/null | awk 'NR == 1 { print $1 }' || true)"
  if [ -z "$resolved" ]; then warn "The domain $domain has no DNS record yet. Add an A record for $public_ip at your DNS provider to enable HTTPS."
  elif [ "$resolved" != "$public_ip" ]; then warn "The domain $domain points to $resolved. This VPS uses $public_ip. Correct the A record to enable HTTPS unless you use a proxy such as Cloudflare."
  else ok "The domain $domain points to this VPS"; fi
fi

# Set login_strict to 1 only when creating the owner with this password. A failed login then indicates
# a defect. If the owner already existed, the password might differ, so warn on rejection.
create_owner=1; login_strict=0; org_name=""; owner_name=""; owner_email=""; owner_password=""
if ours_running postgres && owner_exists; then
  create_owner=0
  ok "This installation already has an owner account. Reusing it without asking for its password."
  # If the answers provide both email and password, try to sign in at the end without prompting. An
  # existing owner's password may have changed in the panel, so a rejection only warns.
  if [ "$ASSUME_YES" = 1 ] && [ -n "${DESKVOICE_OWNER_EMAIL:-}" ] && [ -n "${DESKVOICE_OWNER_PASSWORD:-}" ]; then
    owner_email="$DESKVOICE_OWNER_EMAIL"; owner_password="$DESKVOICE_OWNER_PASSWORD"
  fi
else
  ask org_name DESKVOICE_ORG_NAME "Organization name" valid_name
  ask owner_name DESKVOICE_OWNER_NAME "Your name" valid_name
  ask owner_email DESKVOICE_OWNER_EMAIL "Your email address (for signing in)" valid_email
  ask owner_password DESKVOICE_OWNER_PASSWORD "Create a dashboard password (at least 10 characters, hidden as you type)" valid_password 1
  if [ "$ASSUME_YES" != 1 ]; then
    read -r -s -p "  Re-enter the password: " again || again=""; echo
    [ "$again" = "$owner_password" ] || die "The passwords do not match." "Run the installer again. It will reuse the steps that already completed."
  fi
fi

# Keep the password in an unexported variable so child processes cannot inherit it.
unset DESKVOICE_OWNER_PASSWORD

# Use one dashboard exposure decision for the port override, stored address and completion message.
# domain: HTTPS on 80/443 or behind the operator's existing proxy.
# local: bind a single port to 127.0.0.1 and use an SSH tunnel. This is the default without a domain,
# where HTTPS is unavailable.
# public: open plain HTTP by IP, only by explicit request or to preserve an existing installation.
exposure=""; kept_public=0
if [ "$proxy_mode" = external ]; then mode_name="ports 80/443 used by another proxy"; else mode_name="ports 80/443 available"; fi
if [ -n "$domain" ]; then
  if [ "$proxy_mode" = external ]; then why="the dashboard already binds to 127.0.0.1 behind the existing HTTPS proxy"
  else why="the dashboard needs public access on ports 80/443 to obtain an HTTPS certificate"; fi
  [ -z "${DESKVOICE_PANEL_LOCAL_ONLY:-}" ] || die "DESKVOICE_PANEL_LOCAL_ONLY=yes has no effect in this installation mode (domain $domain, $mode_name): $why." "Unset the variable and run the installer again. Local-only access applies without a domain."
  [ -z "${DESKVOICE_PANEL_PUBLIC_HTTP:-}" ] || die "DESKVOICE_PANEL_PUBLIC_HTTP=yes has no effect in this installation mode (domain $domain, $mode_name). A configured domain uses HTTPS." "Unset the variable and run the installer again."
  exposure=domain
elif [ -n "${DESKVOICE_PANEL_LOCAL_ONLY:-}" ]; then exposure=local
elif [ -n "${DESKVOICE_PANEL_PUBLIC_HTTP:-}" ]; then exposure=public
elif [ -n "$previous_exposure" ]; then
  exposure="$previous_exposure"
  if [ "$exposure" = public ]; then kept_public=1; fi
elif [ "$ASSUME_YES" = 1 ]; then exposure=local
else
  info "Without a domain, the dashboard is only available on the VPS by default. The installer will print an SSH tunnel command."
  info "Publishing the dashboard over HTTP sends your password without encryption. Anyone on the network path can read it."
  if confirm "Publish the dashboard on the internet over HTTP anyway? (Enter = no)"; then exposure=public; else exposure=local; fi
fi
if [ "$proxy_mode" = caddy ] && [ "$exposure" != local ]; then
  # In direct mode, Caddy listens on 80/443. No separate local port is needed.
  entry_mode=caddy
  if [ -n "$domain" ]; then why="domain $domain"; else why="published over HTTP on port 80"; fi
  [ -z "${DESKVOICE_PANEL_PORT:-}" ] || die "DESKVOICE_PANEL_PORT=$DESKVOICE_PANEL_PORT has no effect in this installation mode ($mode_name, $why). The dashboard uses ports 80/443." "Unset the variable and run the installer again."
else
  # Publish one local port with Caddy serving plain HTTP behind it.
  entry_mode=external
fi
case "$exposure" in
  domain)
    panel_domain="$domain"; public_url="https://$domain"; panel_bind="127.0.0.1" ;;
  local)
    panel_domain="localhost"; public_url="http://localhost:$panel_port"; panel_bind="127.0.0.1"
    ok "Without a domain, the dashboard is local to this VPS (127.0.0.1:$panel_port). Connect securely through an SSH tunnel."
    info "To enable HTTPS, point a domain to $public_ip and run the installer again with that domain." ;;
  public)
    if [ "$entry_mode" = caddy ]; then panel_domain=":80"; public_url="http://$public_ip"
    else panel_domain="localhost"; public_url="http://$public_ip:$panel_port"; panel_bind="0.0.0.0"; fi
    if [ "$kept_public" = 1 ]; then
      warn "WARNING: This installation already published the dashboard over unencrypted HTTP ($public_url). Passwords are sent in plain text."
      warn "The installer preserves the current access mode. To switch to an SSH tunnel, run DESKVOICE_PANEL_LOCAL_ONLY=yes bash install/install.sh"
    else
      warn "The dashboard will be public over HTTP at $public_url, as requested. Passwords are sent in plain text. Use this mode for testing."
    fi
    info "For regular use, point a domain to $public_ip and run the installer again with that domain." ;;
esac

ufw_rules="5060/udp ${rtp_start}:${rtp_end}/udp"
[ "$entry_mode" = caddy ] && ufw_rules="$ufw_rules 80/tcp 443/tcp"
# Docker publishes ports outside ufw rules (see measurements in docs/fundacao/ufw-e-docker.md). Offer
# the following optional rules only for host listeners so the installer does not imply they block
# container ports.
if have ufw && $SUDO ufw status 2>/dev/null | grep -q '^Status: active'; then
  warn "The ufw firewall is active. It does not filter ports published by Docker. 5060/udp and ${rtp_start}-${rtp_end}/udp stay open even with a 'ufw deny' rule."
  info "These rules are optional for a non-Docker setup where the host listens on the ports:"
  for rule in $ufw_rules; do info "    $SUDO ufw allow $rule"; done
  if [ "$DRY_RUN" = 1 ]; then would "offer to apply these rules"
  elif [ "${DESKVOICE_APPLY_UFW:-}" = yes ] || { [ "$ASSUME_YES" != 1 ] && confirm "Apply these rules now?"; }; then
    for rule in $ufw_rules; do $SUDO ufw allow "$rule" >/dev/null || die "Could not apply ufw rule $rule." "Run $SUDO ufw allow $rule manually."; done
    ok "Applied ufw rules. Docker-published ports are unaffected."
  else warn "Skipped ufw rules. For Docker-published ports, use the VPS provider firewall or a DOCKER-USER rule on this machine. See docs/fundacao/ufw-e-docker.md."; fi
elif [ "${DESKVOICE_APPLY_UFW:-}" = yes ]; then
  info "DESKVOICE_APPLY_UFW=yes had no effect because ufw is inactive."
fi
# Warn when firewalld runs on AlmaLinux or Rocky. An external test on November 13, 2026 (AlmaLinux 9.8,
# Docker 29.9.3, firewalld 1.3.4, issue #52) found that Docker puts bridges in the docker zone. The
# Docker-published port stayed reachable despite a public-zone rich reject rule, while the host
# listener was blocked. firewall-cmd here would leave Docker's port unchanged.
if have firewall-cmd && [ "$($SUDO firewall-cmd --state 2>/dev/null || true)" = running ]; then
  warn "firewalld is active. Docker-published ports 5060/udp and ${rtp_start}-${rtp_end}/udp still reach the containers. Close them using the VPS provider firewall if available. On November 15, 2026, a DOCKER-USER rule blocked a test TCP port, but the rule vanished on reboot and the port reopened briefly after firewall-cmd --reload. UDP with firewalld was not tested. To reapply the rule at boot, use DESKVOICE_DOCKER_USER_DROP=5060/udp. See docs/fundacao/ufw-e-docker.md."
  info "Make a call from outside the VPS and use the test on the Phone line page to verify audio."
fi
# Use DOCKER-USER to block a Docker-published port (tested with ufw and firewalld,
# docs/fundacao/ufw-e-docker.md and issue #142). Add rules only for requested ports. Automatically
# closing 5060/udp would interrupt inbound calls.
docker_user_drop="${DESKVOICE_DOCKER_USER_DROP:-}"
# On adoption, rewrite the persisted service from this directory using the same ports. Otherwise the
# next boot would call docker-user.sh from the missing original directory and silently lose the rule.
if [ -z "$docker_user_drop" ] && [ -n "$adopt_from" ]; then docker_user_drop="$(docker_user_unit_specs)"; fi
if [ -n "$docker_user_drop" ]; then
  if [ "$DRY_RUN" = 1 ]; then
    would "block ${docker_user_drop} in DOCKER-USER and install the systemd service that restores the rules at boot"
  else
    info "Adding DOCKER-USER rules for: ${docker_user_drop}"
    # shellcheck disable=SC2086  # Split this space-delimited list. The installer validated it above or saved it previously.
    bash "$KIT_DIR/docker-user.sh" apply $docker_user_drop || die "Could not write the DOCKER-USER rule." "Run bash install/docker-user.sh apply $docker_user_drop manually."
  fi
fi

# ═════════════════════════════════════════════════════════════════════════════
step "4 of 5 · Installing"
if [ "$DRY_RUN" = 1 ]; then
  would "write deploy/.env, deploy/app.env and deploy/migrate.env with mode 600, and generate only missing secrets"
  would "generate deploy/asterisk/generated/{ari,rtp,pjsip}.conf for public IP $public_ip and audio ports ${rtp_start}-${rtp_end}"
  if [ "$entry_mode" = external ]; then would "start Arcanex Voice Caddy over HTTP only at ${panel_bind}:${panel_port}, the only published port for the dashboard and browser audio (deploy/docker-compose.override.yml)"
    if [ -n "$domain" ]; then would "ask you to route all requests for ${domain} to 127.0.0.1:${panel_port} through the existing proxy with WebSocket support"
    elif [ "$exposure" = local ]; then would "keep the dashboard local to the VPS. On your computer, use ssh -L ${panel_port}:127.0.0.1:${panel_port} ${ssh_user}@${public_ip}"
    else would "warn that browser microphone access requires HTTPS or an SSH tunnel for \"Talk to the agent\""; fi
  elif [ -n "$domain" ]; then would "start Arcanex Voice Caddy on ports 80/443 for ${panel_domain}. The dashboard and browser audio share the address."
  else would "start Arcanex Voice Caddy on port 80 over public HTTP. The dashboard and browser audio share the address."; fi
  if [ "$version" = "$LOCAL_VERSION" ]; then would "build Arcanex Voice images on this machine and save the version as \"$LOCAL_VERSION\""
  else would "download images for version ${version:-(pending)} and save the version to deploy/.env. If the download fails, stop with an error."; fi
  if [ -n "$adopt_from" ]; then would "replace the containers from $adopt_from with containers managed from this directory, keeping the data volumes"; fi
  if whatsapp_calls_enabled; then would "build the enabled WhatsApp calls service from vendored source"; fi
  would "start Postgres and apply database migrations"
  if [ "$create_owner" = 1 ]; then would "create organization \"$org_name\" and owner account $owner_email"; fi
  would "start the dashboard, voice worker, routines and Asterisk, then wait for them to respond"
  would "check the published address and, if the owner password is available, verify sign-in before reporting readiness"
  case "$(agent_scheduler)" in
    systemd) would "schedule the update agent to run once a minute (systemd timer $AGENT_UNIT.timer) so you can update from the dashboard" ;;
    cron) would "schedule the update agent to run once a minute (cron file $CRON_DIR/$AGENT_UNIT) so you can update from the dashboard" ;;
    *) would "warn that neither systemd nor cron is available. Updates will run only from the terminal." ;;
  esac
  printf '\n%sDry run complete. No changes were made.%s Dashboard address would be: %s\n' "$C_BLD" "$C_OFF" "$public_url"
  exit 0
fi

missing_network="$(missing_proxy_network)"
[ -z "$missing_network" ] || die "Missing network $missing_network. Arcanex Voice Caddy needs this network to connect to the existing proxy, so services cannot start. No changes were made." "Check the name with docker network ls (step 2 in docs/guides/na-mesma-vps-do-crm.md) and run again with DESKVOICE_PROXY_NETWORK=<network>. To remove the network mapping, run DESKVOICE_PROXY_NETWORK=off bash install/install.sh."
write_env_files "$public_url" "$public_ip" "$panel_domain" "$rtp_start" "$rtp_end"
# Caddy is the only published entry point. Fully rewrite the legacy two-port override, record the proxy
# hop count, and remove VOICE_WEB_PUBLIC_PORT from existing installations.
apply_entry "$entry_mode" "$domain" "$panel_bind" "$panel_port"
# Read the address from the override that Compose publishes and the health check probes. Behind the
# operator's proxy, the public domain depends on the operator's configuration. The installer can verify
# the local port.
entry_url="$(published_address "$public_ip")"
if [ "$exposure" = domain ] && [ "$entry_mode" = external ]; then announced_url="$public_url"
else
  announced_url="$entry_url"
  [ "$announced_url" = "$public_url" ] || die "The saved dashboard address is '${announced_url:-none}', but the installer selected '$public_url'." "Report this installer error in an issue. Services have not started."
fi
probe_url="$(published_probe_url "$public_ip")"
ok "Saved secrets and settings in deploy/ with owner-only access"
render_asterisk_config
ok "Generated Asterisk configuration"

info "Baixando as imagens de apoio (banco, telefonia)..."
# shellcheck disable=SC2086
dc pull -q postgres asterisk caddy \
  || die "Could not pull the Postgres, Asterisk, and Caddy images." "Check the VPS internet connection and Docker Hub status. Try docker pull hello-world before running the installer again."
# shellcheck disable=SC2086
if [ "$version" = "$LOCAL_VERSION" ]; then
  # Build locally only before the first published release or when the operator requests --build.
  info "Building the Arcanex Voice images on this machine..."
  dc build $APP_SERVICES || die "Image build failed." "Read the error above. Check free disk space with df -h and memory with free -m before trying again."
  ok "Built images on this machine"
elif pull_output="$(dc pull -q $APP_SERVICES 2>&1)"; then ok "Pulled the Arcanex Voice images for version $version"
else
  # A published release without an image is an error. A local build differs from the tested image, and
  # the updater would not replace it.
  printf '%s\n' "$pull_output" | tail -n 5 | sed 's/^/    /' >&2
  die "Could not pull the images for version $version. See the Docker error above. The existing installation was not changed." "Check the VPS connection and ghcr.io status. If the version just shipped, wait a few minutes for its images. Try docker pull $(image_ref panel "$version") before running the installer again. To build this checkout, run bash install/install.sh --build."
fi
# Write the version only after the images are available.
env_set "$ENV_FILE" DESKVOICE_VERSION "$version"

if whatsapp_calls_enabled && ! wacalls_build; then
  die "Could not build the WhatsApp calls image (WaCalls)." "Check Docker storage and the build output before rerunning bash install/install.sh."
fi

if [ -n "$adopt_from" ]; then
  # Containers retain their original creation directory and bind mounts. Recreate them from this
  # directory, taking them down first so Compose also recreates services whose configuration did not
  # change, such as the database. The volumes belong to the fixed Compose project name `deskvoice`, not
  # the directory. `down` without -v preserves them for the new containers.
  info "Replacing containers managed from the old directory and keeping their data volumes..."
  dc down --remove-orphans || die "Could not remove the containers from the old directory." "Read the error above and run DESKVOICE_ADOPT=yes bash install/install.sh again."
fi
info "Subindo o banco..."
dc up -d --wait postgres || { show_logs postgres; die "Postgres did not become ready." "Read the log above and check free space with df -h before running the installer again."; }
ok "Banco no ar"
info "Aplicando a estrutura do banco..."
dc run --rm migrate || { show_logs migrate; die "Database migrations failed." "Read the log above and run the installer again. If it fails again, run bash install/diagnose.sh and share the report when asking for help."; }
ok "Estrutura do banco aplicada"

if [ "$create_owner" = 1 ] && ! owner_exists; then
  # Pass the password through stdin so it cannot appear in the process list or logs.
  printf '%s' "$owner_password" | dc run --rm -T migrate pnpm --filter @deskvoice/routines run create-owner -- \
      --email "$owner_email" --name "$owner_name" --organization "$org_name" --password-stdin >/dev/null \
    || die "Could not create the owner account." "Run the installer again. If it fails again, run bash install/diagnose.sh."
  owner_exists || die "The account creation command finished, but the account is missing from the database." "Run bash install/diagnose.sh and share the report when asking for help."
  ok "Created the organization and owner account ($owner_email)"
  login_strict=1
elif [ "$create_owner" = 1 ]; then
  # The installation was stopped or missing environment files, and the database already had an owner.
  ok "The database already contains an owner account. Reused it with its existing password."
fi

info "Subindo painel, voz, rotinas e telefonia..."
dc up -d --remove-orphans || die "Docker could not start the services." "Read the error above, run bash install/healthcheck.sh, and then run the installer again."
# After reinstalling or running the installer after git pull on a local build, the existing Caddy and
# Asterisk may still read previous settings. Restart Caddy if the Caddyfile differs and reload changed
# Asterisk modules through converge_asterisk.
converge_caddy
converge_asterisk

timeout="${DESKVOICE_HEALTH_TIMEOUT:-240}"; waited=0
info "Waiting up to ${timeout}s for the services to respond..."
until NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" --essential >/dev/null 2>&1; do
  if [ "$waited" -ge "$timeout" ]; then
    report="$(NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" --essential 2>&1 || true)"
    printf '%s\n' "$report" >&2
    printf '%s\n' "$report" | awk '$1 == "fail" { print $2 }' | while read -r piece; do
      case "$piece" in Database) show_logs postgres ;; Asterisk) show_logs asterisk ;; Dashboard) show_logs panel ;; Voice) show_logs voice ;; Routines) show_logs routines ;; esac
    done
    die "Some services did not respond within ${timeout}s. See the list above." "Wait one minute and run bash install/healthcheck.sh. If the error persists, run bash install/diagnose.sh and share the report when asking for help."
  fi
  sleep 5; waited=$((waited + 5))
done
ok "Dashboard, database, Asterisk, voice worker, and routines are responding"
# The update agent runs every minute so the panel can offer upgrades.
install_agent_schedule
# Check the actual dashboard entry point before announcing its address.
entry_line="$(NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" 2>/dev/null | grep 'Web entry point' || true)"
if [ "$(printf '%s\n' "$entry_line" | awk '{ print $1 }')" = ok ]; then ok "Web entry point verified: the dashboard and browser audio share the same address"
else
  warn "The web entry point did not respond as expected:"
  info "${entry_line:-(the health check did not report the web entry point)}"
fi

# The final check requires a response through the published port and a valid dashboard sign-in before
# the installer reports completion.
outside_down=0   # 1 means the HTTPS domain failed to respond while the local port responded.
reach=""   # 200 means success. Empty means curl was unavailable. Other values indicate failure.
if have curl; then
  entry_wait="$timeout"; [ "$entry_wait" -le 90 ] || entry_wait=90; waited=0
  while :; do
    reach="$(probe_published "$probe_url")"
    if [ "$reach" = 200 ] || [ "$waited" -ge "$entry_wait" ]; then break; fi
    sleep 5; waited=$((waited + 5))
  done
  if [ "$reach" != 200 ] && [ "$exposure" = domain ] && [ "$entry_mode" = caddy ]; then
    # Failure at the public address may mean the domain's DNS has not propagated or the VPS cannot
    # reach its own public IP. Check for any response on the host's local port 80. Caddy redirects
    # domains to HTTPS. If the local port responds, continue without treating the public address as
    # validated. A failed local response is an installation defect.
    local_reach="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H "Host: $domain" "http://127.0.0.1/api/v1/system/health" 2>/dev/null || true)"
    case "$local_reach" in
      ""|000) unset owner_password
        die "Services are installed, but Arcanex Voice Caddy did not respond on local port 80. The public address $announced_url did not respond either (response: ${reach:-none}). Sign-in was not tested." "Read the Caddy logs with docker compose -f deploy/docker-compose.yml logs --tail 50 caddy. Run bash install/healthcheck.sh and retry the installer. Your data will be kept." ;;
    esac
    outside_down=1
    warn "The public address $announced_url did not respond (response: ${reach:-none}). Caddy responded on local port 80. Check the domain and HTTPS certificate."
  elif [ "$reach" != 200 ]; then
    unset owner_password
    die "Services are installed, but the published dashboard port ($probe_url) did not respond (response: ${reach:-none}). Sign-in was not tested." "Read the Caddy logs with docker compose -f deploy/docker-compose.yml logs --tail 50 caddy. Run bash install/healthcheck.sh and retry the installer. Your data will be kept."
  else
    ok "Address verified: $probe_url responded through the published port"
  fi
else
  warn "Could not check the published dashboard port because curl is unavailable. The sign-in check below runs through Caddy internally."
fi

login_state=skipped
if [ -n "$owner_password" ]; then
  # Try once because the panel rate-limits sign-ins per email. Pass both values through stdin and keep
  # them out of process arguments and output.
  login_result="$(try_login "$owner_email" "$owner_password")"
  login_state="${login_result%%|*}"; login_detail="${login_result#*|}"
fi
unset owner_password
# If the public address is not reachable, the certificate may still be pending. That can also stop the
# internal probe at the same entry point.
if [ "$outside_down" = 1 ] && [ "$login_state" != ok ] && [ "$login_state" != rejected ] && [ "$login_state" != session ] && [ "$login_state" != limited ] && [ "$login_state" != skipped ]; then
  warn "Sign-in not tested: without an HTTPS certificate the sign-in page does not respond internally either (${login_result:-no probe response}). Once the address is reachable, sign in through your browser."
  login_state=untested
fi
login_fix="Reset the password with bash install/reset-password.sh ${owner_email:-<email>} and sign in at $announced_url. If that fails, run bash install/diagnose.sh and share the report when asking for help."
case "$login_state" in
  ok) ok "Sign-in verified: the credentials for $owner_email worked, the session was valid, and sign-out completed" ;;
  skipped) warn "Sign-in not tested: the owner account already exists and no password was available. To reset it, run bash install/reset-password.sh." ;;
  limited) warn "Sign-in not tested: the dashboard is rate-limiting attempts for $owner_email. Recent incorrect passwords can block the source IP for up to 15 minutes. Repeated attempts from multiple sources can block the email address for up to an hour. Wait, then sign in through your browser." ;;
  rejected)
    if [ "$login_strict" = 1 ]; then
      die "The owner account was created, but the sign-in page rejected the new credentials (HTTP $login_detail). Services are running but sign-in failed." "$login_fix"
    fi
    warn "Sign-in not verified: the dashboard rejected the password for the existing account $owner_email. To reset it, run bash install/reset-password.sh $owner_email." ;;
  untested) ;;
  session) die "The dashboard accepted the credentials, but the session was rejected on the next request (HTTP $login_detail). Signing in sends the user back to the sign-in page." "Run bash install/diagnose.sh and attach the report to an issue. Mention that the credentials were accepted and the session was rejected." ;;
  *) die "Could not reach the sign-in page through Arcanex Voice Caddy (${login_result:-no probe response})." "Run bash install/healthcheck.sh and check the \"Web entry point\" line, then retry. If it happens again, run bash install/diagnose.sh." ;;
esac

# ═════════════════════════════════════════════════════════════════════════════
if [ "$outside_down" = 1 ]; then step "5 of 5 · Installed, but the public address is not reachable"
elif [ "$login_state" = ok ]; then step "5 of 5 · Ready to configure"
else step "5 of 5 · Installed, with sign-in pending verification"; fi
if [ "$outside_down" = 1 ]; then
  printf '\n  %sDashboard:%s %s  (unreachable, see below)\n  Sign in with the email and password you entered.\n' "$C_BLD" "$C_OFF" "$announced_url"
  printf '\n  %sHow to make the dashboard reachable%s\n' "$C_BLD" "$C_OFF"
  info "Services are running locally. The public address did not respond. You do not need to reinstall."
  info "The most likely cause is that $domain does not yet point to $public_ip. Check the A record with your DNS provider."
  info "HTTPS certificate issuance depends on that record. DNS changes can take minutes to several hours to propagate."
  info "Check that ports 80 and 443 are open in the VPS and provider firewalls."
  info "If this VPS cannot reach its own public address, the dashboard might still work from your computer. Try $announced_url in your browser."
  info "Caddy retries certificate issuance automatically. Check the \"Web entry point\" line in bash install/healthcheck.sh."
  info "Check the Caddy logs with docker compose -f deploy/docker-compose.yml logs --tail 50 caddy"
else
  printf '\n  %sDashboard:%s %s\n  Sign in with the email and password you entered.\n' "$C_BLD" "$C_OFF" "$announced_url"
fi
if [ "$exposure" = domain ] && [ "$entry_mode" = external ]; then
  info "The local port 127.0.0.1:${panel_port} responded. Configure your proxy below to use this address."
elif [ "$exposure" = public ]; then
  info "The dashboard responded from this machine. External access requires the port to be open in the VPS and provider firewalls."
fi
tunnel_port="$panel_port"; tunnel_local="$panel_port"
if [ "$entry_mode" = caddy ]; then tunnel_port=80; tunnel_local=8080; fi
if [ "$exposure" = domain ] && [ "$entry_mode" = external ]; then
  printf '\n  %sConfigure the existing proxy on this machine%s%s:\n' "$C_BLD" "${proxy_holder:+ ($proxy_holder)}" "$C_OFF"
  info "Forward all requests for $domain to 127.0.0.1:${panel_port}. The dashboard and browser audio share this port."
  info "Your proxy must forward WebSocket connections for \"Talk to the agent\" to work."
  info "• Nginx on the host:   location / { proxy_pass http://127.0.0.1:${panel_port}; proxy_http_version 1.1; proxy_set_header Upgrade \$http_upgrade; proxy_set_header Connection \"upgrade\"; proxy_set_header Host \$host; proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto \$scheme; proxy_buffering off; }"
  info "• Caddy on the host:   $domain { reverse_proxy 127.0.0.1:${panel_port} { flush_interval -1 } }   (Caddy forwards WebSocket and X-Forwarded-For)"
  info "• Proxy in a container (Traefik, Nginx Proxy Manager, Caddy): run docker network connect deskvoice_internal <proxy container> and forward $domain to http://deskvoice-caddy-1:80 with WebSocket enabled. The proxy already sends X-Forwarded-For. Repeat the command if you recreate the proxy container."
  info "Remove any separate proxy rule for /voice-ws. All requests now go to the same destination."
elif [ "$exposure" = local ]; then
  printf '\n  %sAccessing the dashboard%s\n' "$C_BLD" "$C_OFF"
  info "Without a domain, access the dashboard through an SSH tunnel."
  info "On your computer, run:"
  info "    ssh -L ${panel_port}:127.0.0.1:${panel_port} ${ssh_user}@${public_ip}"
  info "Open $announced_url while the tunnel is connected. \"Talk to the agent\" works through the tunnel."
  info "To use HTTPS from anywhere, point a domain (A record) to $public_ip and run:"
  info "    DESKVOICE_DOMAIN=<your domain> bash install/install.sh"
  info "To allow public HTTP on the IP address, opt in below. Passwords are sent in plain text."
  info "    DESKVOICE_PANEL_PUBLIC_HTTP=yes bash install/install.sh"
elif [ "$exposure" = public ]; then
  printf '\n  %sDashboard access%s\n' "$C_BLD" "$C_OFF"
  info "The dashboard is public over HTTP at $announced_url. Passwords are sent in plain text."
  if [ "$entry_mode" = external ]; then info "Open port ${panel_port}/tcp in the firewall."; fi
  info "To restrict dashboard access to an SSH tunnel, run DESKVOICE_PANEL_LOCAL_ONLY=yes bash install/install.sh"
  info "To enable HTTPS, point a domain to $public_ip and run DESKVOICE_DOMAIN=<your domain> bash install/install.sh"
  info "Browsers require a secure context for microphone access. To use \"Talk to the agent\", open the dashboard"
  info "over HTTPS or use an SSH tunnel (ssh -L ${tunnel_local}:127.0.0.1:${tunnel_port} ${ssh_user}@${public_ip}) and open http://localhost:${tunnel_local}."
fi
printf '\n  %sRunning:%s dashboard, database, Asterisk, voice worker, and routines.\n' "$C_BLD" "$C_OFF"
printf '  %sStill to configure:%s answering real calls.\n' "$C_BLD" "$C_OFF"
printf '\n  %sTry a demo without a provider key or carrier:%s open Calls and click "Simulate a call".\n' "$C_BLD" "$C_OFF"
printf '\n  %sFour dashboard steps to answer real calls%s\n' "$C_BLD" "$C_OFF"
info "1. In Settings → Artificial intelligence, enter a Gemini or OpenAI API key."
info "2. In Agents → Reception, change the voice engine from \"Simulated\" to the one you configured."
info "   The example agent uses the simulated engine by default for demos and does not speak to callers."
info "3. In Phone line, add your carrier's SIP trunk and phone number."
info "4. Call the number and follow the call on the Calls page to verify audio."
printf '\n  Check service health: bash install/healthcheck.sh\n  Request help:         bash install/diagnose.sh (creates a report without passwords)\n'
