#!/usr/bin/env bash
# reset-password.sh reads the password on stdin. Each result explains what happened.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR

# Successful password change.
: > "$FAKE_DIR/calls.log"
out="$(DESKVOICE_RESET_PASSWORD='senha-nova-bem-longa' bash "$KIT/reset-password.sh" dono@empresa.com.br 2>&1)"
equal "successful password reset exits with status 0" 0 "$?"
contains "report that the password changed" "$out" "Password changed"
contains "invoke the command in the migrate service" "$(cat "$FAKE_DIR/calls.log")" "run --rm -T migrate pnpm --filter @deskvoice/routines run reset-password"
contains "passa o e-mail" "$(cat "$FAKE_DIR/calls.log")" "--email dono@empresa.com.br --password-stdin"
equal "read the password from stdin" "senha-nova-bem-longa" "$(cat "$FAKE_DIR/reset_stdin")"
lacks "keep the password out of command arguments" "$(cat "$FAKE_DIR/calls.log")" "senha-nova-bem-longa"
lacks "keep the password out of command output" "$out" "senha-nova-bem-longa"
# Report success only after signing in with the new password through the entry point.
contains "verify the new password by signing in" "$out" "Password changed and verified"
equal "read the email and password on stdin for the sign-in check" "dono@empresa.com.br|senha-nova-bem-longa" "$(tr '\n' '|' < "$FAKE_DIR/login_stdin")"
echo 'rejected|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_RESET_PASSWORD='senha-nova-bem-longa' bash "$KIT/reset-password.sh" dono@empresa.com.br 2>&1)"
equal "rejected new password exits with an error" 1 "$?"
lacks "rejected new password prevents a success message" "$out" "Password changed"
echo 'limited|429' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_RESET_PASSWORD='senha-nova-bem-longa' bash "$KIT/reset-password.sh" dono@empresa.com.br 2>&1)"
equal "rate-limited account finishes the command" 0 "$?"
contains "rate-limited sign-in explains why it remains unverified" "$out" "Sign-in could not be verified because the dashboard is rate-limiting"
echo 'unreachable|ECONNREFUSED' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_RESET_PASSWORD='senha-nova-bem-longa' bash "$KIT/reset-password.sh" dono@empresa.com.br 2>&1)"
contains "unreachable panel reports that sign-in was not verified" "$out" "The sign-in page did not respond"
rm "$FAKE_DIR/login_probe"

# An unknown email makes the reset command exit with 2.
echo 2 > "$FAKE_DIR/reset_exit"
out="$(DESKVOICE_RESET_PASSWORD='senha-nova-bem-longa' bash "$KIT/reset-password.sh" ninguem@empresa.com.br 2>&1)"
equal "unknown email exits with an error" 1 "$?"
contains "unknown email reports that no account exists" "$out" "No account with email ninguem@empresa.com.br exists"

# Different failure, such as a stopped database.
echo 1 > "$FAKE_DIR/reset_exit"
out="$(DESKVOICE_RESET_PASSWORD='senha-nova-bem-longa' bash "$KIT/reset-password.sh" dono@empresa.com.br 2>&1)"
equal "command failure exits with an error" 1 "$?"
contains "command failure points to the health check" "$out" "install/healthcheck.sh"
rm -f "$FAKE_DIR/reset_exit"

# Reject invalid input before invoking Docker.
: > "$FAKE_DIR/calls.log"
out="$(DESKVOICE_RESET_PASSWORD='curta' bash "$KIT/reset-password.sh" dono@empresa.com.br 2>&1)"
equal "short password exits with an error" 1 "$?"
contains "explain why a short password is refused" "$out" "at least 10 characters"
lacks "short password prevents invoking the command" "$(cat "$FAKE_DIR/calls.log")" "reset-password"

out="$(DESKVOICE_RESET_PASSWORD='senha-nova-bem-longa' bash "$KIT/reset-password.sh" isto-nao-e-email 2>&1)"
equal "invalid email exits with an error" 1 "$?"
lacks "invalid email prevents invoking the command" "$(cat "$FAKE_DIR/calls.log")" "reset-password"

out="$(DESKVOICE_RESET_PASSWORD='senha-nova-bem-longa' bash "$KIT/reset-password.sh" 2>&1)"
equal "missing email without a terminal exits with an error" 1 "$?"
contains "missing email explains how to pass one" "$out" "Pass the email address as an argument"

finish
