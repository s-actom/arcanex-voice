#!/usr/bin/env bash
# Reset a dashboard password and end the account's existing sessions.
#
#   bash install/reset-password.sh                 prompt for the email and new password
#   bash install/reset-password.sh you@example.com  pass the email address explicitly
#
# Run from the VPS. The new password travels through stdin and stays out of
# command arguments and logs.
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

email="${1:-}"
case "$email" in
  -h|--help) sed -n '2,8p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac
require_install

# Com DESKVOICE_RESET_PASSWORD definida, não pergunta nada (uso por script).
interactive=1; [ -n "${DESKVOICE_RESET_PASSWORD:-}" ] && interactive=0
cannot_read() { die "Could not read the answer." "Use an interactive terminal, or set DESKVOICE_RESET_PASSWORD and pass the email address."; }

if [ -z "$email" ]; then
  [ "$interactive" = 1 ] || die "Missing email address." "Pass the email address as an argument: bash install/reset-password.sh you@example.com"
  read -r -p "  Account email address: " email || cannot_read
fi
reason="$(valid_email "$email")" || die "Invalid email address: $reason." "Check the address and try again. No changes were made."

new_password="${DESKVOICE_RESET_PASSWORD:-}"
if [ "$interactive" = 1 ]; then
  read -r -s -p "  New password (at least 10 characters, hidden as you type): " new_password || cannot_read; echo
  read -r -s -p "  Re-enter the new password: " again || cannot_read; echo
  [ "$again" = "$new_password" ] || die "The passwords do not match." "Try again. No changes were made."
  unset again
fi
reason="$(valid_password "$new_password")" || die "Invalid password: $reason." "Choose another password and try again. No changes were made."

# Roda no serviço `migrate`, o mesmo que cria o primeiro usuário: é o que tem a conexão certa.
status=0
printf '%s' "$new_password" | dc run --rm -T migrate pnpm --filter @deskvoice/routines run reset-password -- \
    --email "$email" --password-stdin || status=$?
# Só diz que trocou depois de entrar com a senha nova, pela tela de entrada (uma tentativa; a
# senha segue pela entrada padrão). Se o painel ainda segura tentativas para o e-mail (até 15
# minutos naquele endereço, até uma hora no e-mail inteiro), não há como testar, e a mensagem diz isso.
login=""
if [ "$status" = 0 ]; then login="$(try_login "$email" "$new_password")"; fi
unset new_password DESKVOICE_RESET_PASSWORD

case "$status" in
  0)
    case "${login%%|*}" in
      ok) ok "Password changed and verified through the sign-in page. Existing sessions for this account must sign in again." ;;
      rejected|session) die "The password reset command completed, but sign-in failed for $email ($login)." "Try again. If it fails again, run bash install/diagnose.sh and share the report when asking for help." ;;
      limited) warn "Password changed. Sign-in could not be verified because the dashboard is rate-limiting $email. Wrong passwords can block the source IP for up to 15 minutes. Repeated attempts from multiple sources can block the email address for up to an hour. Wait, then sign in with the new password." ;;
      *) warn "Password changed. The sign-in page did not respond through Arcanex Voice Caddy (${login:-no response}). Check with bash install/healthcheck.sh." ;;
    esac ;;
  2) die "No account with email $email exists in this installation." "Check the email address. No changes were made." ;;
  *) die "Could not change the password." "Check the database with bash install/healthcheck.sh and try again." ;;
esac
