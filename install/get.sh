#!/usr/bin/env bash
# Downloads Arcanex Voice and starts the installer. This is the one-line command in the README.
#
#   curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/get.sh | bash
#
# To run the same steps by hand:
#   git clone https://github.com/s-actom/arcanex-voice.git && cd arcanex-voice && bash install/install.sh
# (If a release already exists, the installer prints the required `git checkout` command.)
#
# Optional variables:
#   DESKVOICE_DIR   destination directory (default: ~/arcanex-voice)
#   DESKVOICE_REPO  repository URL (defaults to the official repository)
#   DESKVOICE_REF   branch or version to download (defaults to the latest release, or main if there is none)
set -euo pipefail

repo="${DESKVOICE_REPO:-https://github.com/s-actom/arcanex-voice.git}"
dir="${DESKVOICE_DIR:-$HOME/arcanex-voice}"
ref="${DESKVOICE_REF:-main}"

say() { printf '%s\n' "$*"; }
die() { printf 'Cannot continue: %s\n  Next step: %s\n' "$1" "$2" >&2; exit 1; }

if ! command -v git >/dev/null 2>&1; then
  say "Installing Git, the only prerequisite for the installer."
  # Use apt-get on Ubuntu and Debian, or dnf on AlmaLinux and Rocky Linux.
  if command -v apt-get >/dev/null 2>&1; then manager=apt-get
  elif command -v dnf >/dev/null 2>&1; then manager=dnf
  else die "Git installation is unavailable on this system." "Install Git with your package manager and run this command again."; fi
  as_root=""
  if [ "$(id -u)" != 0 ]; then
    command -v sudo >/dev/null 2>&1 || die "Installing Git requires administrator privileges." "Run as root, or install Git and run this command again."
    as_root="sudo"
  fi
  if [ "$manager" = apt-get ]; then $as_root apt-get update -qq && $as_root apt-get install -y -qq git
  else $as_root dnf install -y -q git; fi
  command -v git >/dev/null 2>&1 || die "Git is still unavailable after installation." "Install Git manually and run this command again."
fi

if [ -d "$dir/.git" ]; then
  if [ -z "${DESKVOICE_REPO:-}" ]; then
    origin="$(git -C "$dir" remote get-url origin 2>/dev/null || true)"
    case "${origin%.git}" in
      https://github.com/s-actom/arcanex-voice|git@github.com:s-actom/arcanex-voice|ssh://git@github.com/s-actom/arcanex-voice) ;;
      *) die "$dir is a Git checkout with a different origin." "Choose a new directory with DESKVOICE_DIR=/another/path and run the command again." ;;
    esac
  fi
  say "Using the existing Arcanex Voice checkout in $dir."
elif [ -e "$dir" ]; then
  die "$dir already exists and is not an Arcanex Voice checkout." "Set DESKVOICE_DIR=/another/path and run this command again."
else
  say "Downloading Arcanex Voice to $dir..."
  git clone --quiet --branch "$ref" "$repo" "$dir" || die "Could not download the repository." "Check the VPS internet connection and run this command again."
  # Use the latest release by default so the code matches the images the installer downloads.
  if [ -z "${DESKVOICE_REF:-}" ]; then
    latest="$(git -C "$dir" tag --list 'v[0-9]*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1 || true)"
    if [ -n "$latest" ]; then
      git -C "$dir" checkout --quiet "$latest" || die "Could not check out release $latest." "Remove $dir and run this command again."
      say "Downloaded version: ${latest#v}"
    fi
  fi
fi

[ -f "$dir/install/install.sh" ] || die "The installer is missing from $dir/install/install.sh." "Remove $dir and run this command again."
cd "$dir"

# When piped into bash, stdin is the download. Read interactive answers from the terminal.
unattended=0
for arg in "$@"; do [ "$arg" = "--yes" ] && unattended=1; done

if [ -t 0 ]; then
  exec bash install/install.sh "$@"
elif [ "$unattended" = 1 ]; then
  # Keep the download out of the unattended installer's stdin.
  exec bash install/install.sh "$@" </dev/null
elif [ -r /dev/tty ] && : </dev/tty 2>/dev/null; then
  exec bash install/install.sh "$@" </dev/tty
else
  say "The installer cannot read answers without a terminal."
  say "Use an interactive terminal or run unattended:  cd $dir && bash install/install.sh --yes"
  say "(Set answers through the DESKVOICE_* variables listed at the top of install/install.sh.)"
  exit 1
fi
