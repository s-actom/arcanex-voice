#!/usr/bin/env bash
# Run this on your computer to prepare for installing Arcanex Voice on a VPS.
# It prints instructions and does not change the machine.
set -euo pipefail

main() {
  local raw="${DESKVOICE_RAW:-https://raw.githubusercontent.com/s-actom/arcanex-voice/main}"
  cat <<TEXT
Before installing Arcanex Voice

1. Set up a VPS with SSH access and at least 10 GB of free disk space.
   The install kit supports Ubuntu 22.04+, Debian 12+, AlmaLinux 9+, and Rocky Linux 9+.
   See install/README.md for the environments tested so far.
2. To use the dashboard over HTTPS, point a domain to the VPS.
   Without a domain, the installer prints a command to connect over an SSH tunnel.
3. For live calls, have a SIP trunk and phone number, plus a Gemini or OpenAI API key.
   A simulated call works without them.

Connect to the VPS over SSH and run:

  curl -fsSL ${raw%/}/install/get.sh | bash

For a walkthrough from installation to the first call, see docs/guides/primeira-ligacao.md.
TEXT
}

main "$@"
