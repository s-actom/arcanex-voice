#!/bin/bash
# Install ARCANEX Voice on a Mac (Apple Silicon or Intel, macOS 13 or later). No domain, server or Docker needed.
#
#   bash install/mac.sh                install, or start it again
#   bash install/mac.sh --uninstall    remove it, including its data
#
# It creates a small Linux virtual machine with Lima (Apple's own virtualization) and runs the same
# installer a Linux server uses. Everything lives in ~/.arcanex. No administrator password is needed.
set -euo pipefail

# Bash reads all of main before running it. With `curl ... | bash`, limactl would otherwise consume the
# rest of this script from standard input.
main() {

name="ARCANEX Voice"; vm="arcanex-voice"; repo="${ARCANEX_REPO:-https://github.com/s-actom/arcanex-voice.git}"
installer="install/install.sh"; port=3080; host=localhost; memory=2; disk=20
lima_version=2.3.1
lima_sha_arm64=79d2b6c357cfd1c4a93ead440d7f545c5b5e159d1c2090c4a2b418cfa4198bc1
lima_sha_x86_64=56a2c9f6a78267d333ebd48da3e254898dc5dce81eb16757e8908404de909baf

home="$HOME/.arcanex"
export LIMA_HOME="$home/vm"
lima="$home/lima-$lima_version"
limactl="$lima/bin/limactl"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

# The real terminal device, also when this script is piped into bash. macOS cannot poll /dev/tty, so
# ssh would never see the answers typed there.
terminal="/dev/$(ps -o tty= -p $$ | tr -d ' ')"
[ -c "$terminal" ] || die "Open the Terminal app and run this command there. The installer asks a few questions."

[ "$(uname -s)" = Darwin ] || die "This installer is for macOS. On Linux, run: bash $installer"
[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 13 ] || die "$name needs macOS 13 (Ventura) or later."

if [ "${1:-}" = --uninstall ]; then
  [ -d "$LIMA_HOME/$vm" ] || die "$name is not installed on this Mac."
  printf 'This deletes %s and all its data from this Mac. Type DELETE to continue: ' "$name"
  read -r answer <"$terminal"; [ "$answer" = DELETE ] || die "Nothing was removed."
  "$limactl" start-at-login --enabled=false "$vm" >/dev/null 2>&1 || true
  # macOS keeps the login job in memory after its file is gone, and would keep trying to start the machine.
  launchctl bootout "gui/$(id -u)/io.lima-vm.autostart.$vm" >/dev/null 2>&1 || true
  "$limactl" delete --force "$vm"
  rm -rf "${LIMA_HOME:?}/$vm"
  rm -f "$HOME/Desktop/$name.webloc" "$home/$vm.port"
  say "$name was removed."
  exit 0
fi

# Apple Silicon also reports x86_64 when this shell runs under Rosetta.
arch=x86_64; sha="$lima_sha_x86_64"
if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; sha="$lima_sha_arm64"; fi
mac_gb=$(( $(sysctl -n hw.memsize) / 1073741824 ))
[ "$mac_gb" -ge $((memory + 4)) ] || die "$name needs a Mac with at least $((memory + 4)) GB of memory. This one has $mac_gb GB."

mkdir -p "$home"
if [ ! -d "$LIMA_HOME/$vm" ]; then
  free_gb="$(df -g "$home" | awk 'NR == 2 { print $4 }')"
  need=$((disk * 5 / 8))  # the disk grows with use; this covers the installation and room to work
  [ "$free_gb" -ge "$need" ] || die "$name needs $need GB of free disk space. This Mac has $free_gb GB free."
  while nc -z 127.0.0.1 "$port" 2>/dev/null; do port=$((port + 1)); done
  echo "$port" > "$home/$vm.port"
fi
port="$(cat "$home/$vm.port")"; url="http://$host:$port"
[ -z "${ARCANEX_REPO:-}" ] || say "Using the source code from $repo"

if [ ! -x "$limactl" ]; then
  say "1 of 3 · Downloading the virtual machine software"
  package="$(mktemp)"
  curl -fL --progress-bar -o "$package" "https://github.com/lima-vm/lima/releases/download/v$lima_version/lima-$lima_version-Darwin-$arch.tar.gz" \
    || die "The download failed. Check the internet connection and run this again."
  echo "$sha  $package" | shasum -a 256 -c - >/dev/null 2>&1 || { rm -f "$package"; die "The download does not match its expected checksum. Nothing was installed."; }
  rm -rf "$lima.new"; mkdir -p "$lima.new"; tar xzf "$package" -C "$lima.new"; rm -rf "$lima"; mv "$lima.new" "$lima"; rm -f "$package"
fi

if [ ! -d "$LIMA_HOME/$vm" ]; then
  say "2 of 3 · Creating the virtual machine (a few minutes)"
  config="$(mktemp -d)/$vm.yaml"
  # No shared folders, and only the dashboard port reaches this Mac, on 127.0.0.1.
  cat > "$config" <<YAML
base: template:ubuntu-24.04
vmType: vz
cpus: 2
memory: "${memory}GiB"
disk: "${disk}GiB"
mounts: []
containerd: {system: false, user: false}
ssh: {loadDotSSHPubKeys: false, forwardAgent: false}
portForwards:
- {guestIP: "127.0.0.1", guestPort: $port, hostIP: "127.0.0.1", hostPort: $port}
- {guestIP: "0.0.0.0", guestIPMustBeZero: false, guestPortRange: [1, 65535], proto: any, ignore: true}
YAML
  "$limactl" start --tty=false --name="$vm" "$config" || die "The virtual machine did not start. Run this again, or ask for help at ${repo%.git}/issues"
else
  "$limactl" start --tty=false "$vm" || die "The virtual machine did not start. Restart the Mac and run this again."
fi

# The marker is written only after the Linux installer succeeds, so running this again resumes there.
if ! "$limactl" shell --workdir / "$vm" test -f /etc/arcanex-installed; then
  say "3 of 3 · Installing $name"
  echo "When it asks for a dashboard domain, press Enter: you do not need one on your own computer."
  "$limactl" shell --workdir / "$vm" bash -c "
    set -e; cd ~
    [ -d $vm ] || git clone --quiet $repo $vm
    cd $vm && DESKVOICE_PANEL_LOCAL_ONLY=yes DESKVOICE_PANEL_PORT=$port bash $installer && sudo touch /etc/arcanex-installed" <"$terminal" \
    || die "The installation stopped. Read the message above and run the same command to continue."
fi
starts="It starts when you sign in to this Mac."
"$limactl" start-at-login "$vm" >/dev/null 2>&1 \
  || starts="macOS did not allow it to start by itself. After restarting the Mac, run the same command again."

for _ in $(seq 1 60); do curl -fsS -o /dev/null "$url" 2>/dev/null && break; sleep 2; done
curl -fsS -o /dev/null "$url" || die "$name is installed but did not answer at $url. Wait a minute and open that address."
printf '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>URL</key><string>%s</string></dict></plist>\n' "$url" > "$HOME/Desktop/$name.webloc" 2>/dev/null || true
say "$name is ready: $url"
echo "$starts There is a shortcut on the Desktop."
# curl resolves *.localhost by itself; Safari asks macOS, and older versions may not know the name.
[ -n "$(dscacheutil -q host -a name "$host")" ] || echo "If Safari does not open that address, use Chrome, Edge or Firefox."
[ -n "${ARCANEX_NO_OPEN:-}" ] || open "$url"
}

main "$@"
