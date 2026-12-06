#!/usr/bin/env bash
# grant-installation-admin.sh invokes the migrate service command and rejects an invalid email
# before reaching Docker.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR

: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/grant-installation-admin.sh" dono@empresa.com.br 2>&1)"
equal "granting the role exits with status 0" 0 "$?"
contains "report that the account is now an administrator" "$out" "Granted installation administrator access"
contains "invoke the command in the migrate service" "$(cat "$FAKE_DIR/calls.log")" "run --rm -T migrate pnpm --filter @deskvoice/routines run grant-installation-admin"
contains "passa o e-mail" "$(cat "$FAKE_DIR/calls.log")" "--email dono@empresa.com.br"

: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/grant-installation-admin.sh" isto-nao-e-email 2>&1)"
equal "invalid email exits with an error" 1 "$?"
lacks "invalid email prevents invoking the command" "$(cat "$FAKE_DIR/calls.log")" "grant-installation-admin"

out="$(bash "$KIT/grant-installation-admin.sh" 2>&1)"
equal "missing email without a terminal exits with an error" 1 "$?"
contains "missing email explains how to pass one" "$out" "Pass the email address as an argument"

finish
