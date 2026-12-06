#!/usr/bin/env bash
# Grant an account access to update the installation and administer all its organizations.
# Use this command if nobody has installation administrator access.
#
#   bash install/grant-installation-admin.sh                 prompt for the email address
#   bash install/grant-installation-admin.sh you@example.com pass the email address explicitly
#
# Run from the VPS that hosts the installation.
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

email="${1:-}"
case "$email" in
  -h|--help) sed -n '2,8p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac
require_install

if [ -z "$email" ]; then
  [ -t 0 ] || die "Missing email address." "Pass the email address as an argument: bash install/grant-installation-admin.sh you@example.com"
  read -r -p "  Email address of the new installation administrator: " email || die "Could not read the answer." "Pass the email address as an argument: bash install/grant-installation-admin.sh you@example.com"
fi
reason="$(valid_email "$email")" || die "Invalid email address: $reason." "Check the address and try again. No changes were made."

# Roda no serviço `migrate`, o mesmo de `reset-password.sh`: é o que tem a conexão certa.
status=0
dc run --rm -T migrate pnpm --filter @deskvoice/routines run grant-installation-admin -- --email "$email" </dev/null || status=$?

case "$status" in
  0) ok "Granted installation administrator access to $email and recorded it in the installation audit log." ;;
  3) ok "$email already has installation administrator access. No changes were made." ;;
  2) die "No account with email $email exists in this installation." "Check the email address. No changes were made." ;;
  *) die "Could not grant installation administrator access." "Check the database with bash install/healthcheck.sh and try again." ;;
esac
