#!/usr/bin/env bash
# The preparatory script gives the same instructions from a checkout or via standard input.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

start_output="$(bash "$KIT/start.sh" 2>&1)"; status=$?
equal "The quick-start guide exits successfully" 0 "$status"
contains "Identifies the new project" "$start_output" "Before installing Arcanex Voice"
contains "Lists the supported VPS operating systems" "$start_output" "Ubuntu 22.04+, Debian 12+, AlmaLinux 9+, and Rocky Linux 9+"
contains "Describes the local access option" "$start_output" "SSH tunnel"
contains "Provides the independent installer" "$start_output" "https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/get.sh"
contains "Offers a simulated call without provider credentials" "$start_output" "A simulated call works without them."
equal "The quick-start guide makes no external calls" "" "$(cat "$FAKE_DIR/calls.log")"

piped_output="$(printf '%s\n' y | DESKVOICE_RAW=https://mirror.example/main/ bash -c 'bash -s < "$1"' _ "$KIT/start.sh" 2>&1)"
equal "The piped guide exits successfully" 0 "$?"
contains "A custom raw URL produces an install command under that base" "$piped_output" "https://mirror.example/main/install/get.sh"
lacks "The guide does not open a browser" "$piped_output" "[y/N]"
equal "Piping the guide also makes no external calls" "" "$(cat "$FAKE_DIR/calls.log")"

finish
