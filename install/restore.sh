#!/usr/bin/env bash
# Restore a backup made by backup.sh. This replaces the existing database.
#
#   bash install/restore.sh latest                    use the latest backup
#   bash install/restore.sh backups/20261110-030000   use a specific backup
#   --with-config  also restore the environment and Asterisk configuration. Use this on
#                  a new VPS so the encryption key can decrypt the restored secrets.
#   --yes          skip the typed confirmation for automation and the updater
#
# The script restores into a temporary database and compares row counts with the manifest.
# It replaces the current database only if those checks pass.
#
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

source_arg=""; ASSUME_YES=0; with_config=0
for arg in "$@"; do
  case "$arg" in
    --yes) ASSUME_YES=1 ;;
    --with-config) with_config=1 ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "Unknown option: $arg." "Run bash install/restore.sh --help to see available options." ;;
    *) source_arg="$arg" ;;
  esac
done
require_install

if [ -z "$source_arg" ] || [ "$source_arg" = latest ]; then
  latest="$(cd "$BACKUP_DIR" 2>/dev/null && ls -1d [0-9]*-[0-9]* 2>/dev/null | sort | tail -n 1 || true)"
  [ -n "$latest" ] || die "No backups found in $BACKUP_DIR." "Create one with bash install/backup.sh."
  src="$BACKUP_DIR/$latest"
else
  src="$source_arg"
fi
manifest="$src/manifest.txt"; dump="$src/db.dump"
[ -f "$manifest" ] && [ -f "$dump" ] || die "Incomplete backup in $src. Missing manifest.txt or db.dump." "List available backups with ls $BACKUP_DIR."

step "Verifying the backup"
expected_sha="$(env_get "$manifest" dump_sha256)"
actual_sha="$(sha256_of "$dump")"
[ "$expected_sha" = "$actual_sha" ] || die "db.dump does not match the manifest. The file may have changed or become corrupted." "Use another backup from $BACKUP_DIR."
ok "Backup file matches its SHA-256 checksum"

if [ "$with_config" = 0 ] && [ -f "$src/app.env" ] && [ "$(env_get "$src/app.env" DESKVOICE_SECRET_KEY)" != "$(env_get "$APP_ENV_FILE" DESKVOICE_SECRET_KEY)" ]; then
  die "This backup uses a different encryption key. Restoring only the database would leave the line password and AI key unreadable." "Run again with --with-config to restore the saved configuration and key."
fi

# Sem a rede do proxy do outro sistema gravada na publicação, o `up` do fim não sobe nada, e a
# restauração terminaria com o banco trocado e o Arcanex Voice inteiro parado (issue #221).
missing_network="$(missing_proxy_network)"
[ -z "$missing_network" ] || die "The configured proxy network $missing_network is missing. Services could not restart after a restore without it. No changes were made." "Start the other system to recreate the network, then try again. To remove the network mapping, run DESKVOICE_PROXY_NETWORK=off bash install/install.sh."

if [ "$ASSUME_YES" != 1 ]; then
  printf '\n%sThis will replace the Arcanex Voice database on this machine with the backup from %s.%s\n' "$C_BLD" "$(env_get "$manifest" created_at)" "$C_OFF"
  printf '  You will lose calls, agents, and settings created or changed after that backup.\n'
  printf '  To confirm, type RESTORE: '
  read -r typed || typed=""
  [ "$typed" = RESTORE ] || [ "$typed" = RESTAURAR ] || die "Restore canceled. No changes were made." "Run again and type RESTORE in uppercase to proceed."
fi

# Check the configuration that will be active after restoring, before changing the database.
if { [ "$with_config" = 1 ] && [ "$(env_get "$src/env" DESKVOICE_WHATSAPP_CALLS)" = on ]; } ||
   { [ "$with_config" = 0 ] && whatsapp_calls_enabled; }; then
  wacalls_build || die "Could not build the WhatsApp calls image (WaCalls). The database has not changed." "Check Docker storage and the build output, then run the restore again."
fi

scratch="deskvoice_restore"; old="deskvoice_before_restore"
admin() { dc exec -T postgres psql -U "$DB_USER" -d postgres -v ON_ERROR_STOP=1 -q -c "set client_min_messages = warning" -c "$1"; }
restart_apps() { dc up -d >/dev/null 2>&1 || warn "Could not restart the services. Run: docker compose -f deploy/docker-compose.yml up -d"; }

step "Stopping the dashboard, voice, and routines"
# shellcheck disable=SC2086
dc stop $APP_SERVICES >/dev/null || die "Could not stop the services." "Check Docker with docker ps and try again. No changes were made."

step "Restoring into a temporary database"
admin "drop database if exists $scratch with (force)" && admin "create database $scratch owner $DB_USER" \
  || { restart_apps; die "Could not create the temporary database." "Check free disk space with df -h. The existing database has not changed."; }
if ! dc exec -T postgres pg_restore -U "$DB_USER" -d "$scratch" --no-owner --exit-on-error < "$dump" >/dev/null; then
  admin "drop database if exists $scratch with (force)" || true
  restart_apps
  die "The backup did not restore completely." "The existing database has not changed. Try another backup from $BACKUP_DIR."
fi

step "Comparing row counts with the manifest"
actual="$(mktemp)"
table_counts "$scratch" > "$actual"
if ! differences="$(compare_counts "$manifest" "$actual")"; then
  rm -f "$actual"
  admin "drop database if exists $scratch with (force)" || true
  restart_apps
  fail "The restored database does not match the backup:"
  printf '%s\n' "$differences" | sed 's/^/    /' >&2
  die "Restore refused. The existing database has not changed." "Use another backup, or run bash install/diagnose.sh and include the discrepancies above when asking for help."
fi
rm -f "$actual"
ok "Row counts match for all $(grep -c '^table:' "$manifest") tables in the backup"

step "Trocando o banco"
admin "drop database if exists $old with (force)" \
  && admin "select pg_terminate_backend(pid) from pg_stat_activity where datname in ('$DB_NAME', '$scratch') and pid <> pg_backend_pid()" >/dev/null \
  && admin "alter database $DB_NAME rename to $old" \
  || { restart_apps; die "Could not move the existing database aside." "The existing database is still in place. Try again in one minute."; }
if ! admin "alter database $scratch rename to $DB_NAME"; then
  admin "alter database $old rename to $DB_NAME" || true
  restart_apps
  die "Could not replace the database. The previous database is back in place." "Try again. If it fails again, run bash install/diagnose.sh."
fi

if [ "$with_config" = 1 ]; then
  step "Restoring configuration"
  for pair in "env|$ENV_FILE" "app.env|$APP_ENV_FILE" "migrate.env|$MIGRATE_ENV_FILE"; do
    from="$src/${pair%%|*}"; to="${pair#*|}"
    [ -f "$from" ] || die "The backup is missing ${pair%%|*}, so its configuration could not be restored." "The database has already been restored. Run bash install/install.sh to regenerate the configuration."
    cp -p "$to" "$to.before-restore"
    cp "$from" "$to"; chmod 600 "$to"
  done
  render_asterisk_config
  ok "Restored the backup configuration. The previous files are in deploy/ with a .before-restore suffix."
  # A senha do dono do banco mora no volume do Postgres: iguala à do arquivo que entrou.
  # As dos papéis da aplicação são redefinidas pelo migrate, logo abaixo.
  printf "alter role %s with password '%s';\n" "$DB_USER" "$(env_get "$ENV_FILE" POSTGRES_PASSWORD)" \
    | dc exec -T postgres psql -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -q >/dev/null \
    && dc run --rm migrate >/dev/null \
    || die "The backup configuration is in place, but the database passwords could not be synchronized." "Run bash install/install.sh to repeat this step and keep the data."
fi

# Última conferência, já no banco que está valendo.
final="$(mktemp)"
table_counts "$DB_NAME" > "$final"
if ! differences="$(compare_counts "$manifest" "$final")"; then
  rm -f "$final"
  fail "After the switch, the database does not match the backup:"
  printf '%s\n' "$differences" | sed 's/^/    /' >&2
  die "The previous database is saved as $old." "Run bash install/diagnose.sh and share the report when asking for help before making other changes."
fi
rm -f "$final"
admin "drop database if exists $old with (force)" || warn "A copy of the previous database ($old) still takes up disk space. You can remove it later."

step "Restarting services"
dc up -d >/dev/null || die "The database was restored and verified, but the services did not start." "Run bash install/healthcheck.sh."
# A configuração do backup regravou os arquivos do Asterisk: o que mudou é recarregado.
if [ "$with_config" = 1 ]; then converge_asterisk; fi
ok "Restored the backup from $(env_get "$manifest" created_at) and verified its row counts."
info "Check the system with bash install/healthcheck.sh."
