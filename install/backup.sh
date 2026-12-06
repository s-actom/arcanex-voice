#!/usr/bin/env bash
# Back up the database, the three environment files, and generated Asterisk configuration.
#
#   bash install/backup.sh            create a backup and keep the latest 14
#   bash install/backup.sh --keep 30  change retention (or use DESKVOICE_BACKUP_KEEP=30)
#
# The backup restores the dump into a temporary database and saves the row counts of each
# table in the manifest. The restore script checks the new counts against the manifest.
#
# The waha-sessions and wacalls-data volumes are not backed up. They contain live WhatsApp
# pairing credentials. After restoring to a new server, pair again by scanning a QR code
# in the dashboard.
#
# To schedule a daily backup at 03:00, run crontab -e and add:
#   0 3 * * * cd /path/to/arcanex-voice && bash install/backup.sh
#
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

keep="${DESKVOICE_BACKUP_KEEP:-14}"
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) keep="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $1." "Use --keep <count> or run without options." ;;
  esac
done
case "$keep" in ''|*[!0-9]*|0) die "The retention count must be at least 1 (received '$keep')." "Example: bash install/backup.sh --keep 14" ;; esac
require_install

# The backup contains the entire database and environment files. Only the owner can read it.
umask 077
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || warn "Could not restrict access to $BACKUP_DIR. The backup files themselves still have restricted permissions."

# Lock the backup so two runs cannot contend for the scratch database.
lock="$BACKUP_DIR/.lock"
if ! mkdir "$lock" 2>/dev/null; then
  other="$(cat "$lock/pid" 2>/dev/null || true)"
  if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
    die "A backup is already running (process $other)." "Wait for it to finish and try again."
  fi
  warn "Found a stale backup lock (process ${other:-unknown} has exited). Taking over the lock."
fi
echo $$ > "$lock/pid"

stamp="$(date +%Y%m%d-%H%M%S)"
# Wait until the next second to avoid two backups sharing the same name.
while [ -e "$BACKUP_DIR/$stamp" ]; do sleep 1; stamp="$(date +%Y%m%d-%H%M%S)"; done
dest="$BACKUP_DIR/$stamp"
partial="$BACKUP_DIR/.partial-$stamp"
scratch="deskvoice_verify_$$"
finished=0
cleanup() {
  dc exec -T postgres dropdb -U "$DB_USER" --if-exists "$scratch" >/dev/null 2>&1 || true
  # These paths come from BACKUP_DIR, which was checked above.
  if [ "$finished" = 0 ] && [ -n "$partial" ] && [ -d "$partial" ]; then rm -rf "$partial"; fi
  rm -f "$lock/pid"; rmdir "$lock" 2>/dev/null || true
}
trap cleanup EXIT

mkdir "$partial"

step "Copying the database"
if ! dc exec -T postgres pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc --no-owner > "$partial/db.dump"; then
  die "The database dump failed. Removed the partial file." "Check the database with bash install/healthcheck.sh and free disk space with df -h."
fi
[ -s "$partial/db.dump" ] || die "The database dump was empty and has been removed." "Check the database with bash install/healthcheck.sh."
ok "Database dump saved ($(du -h "$partial/db.dump" | awk '{print $1}'))"

step "Verifying the backup restores"
dc exec -T postgres createdb -U "$DB_USER" "$scratch" \
  || die "Could not create the temporary database to verify the backup." "Check free space with df -h and try again."
if ! dc exec -T postgres pg_restore -U "$DB_USER" -d "$scratch" --no-owner --exit-on-error < "$partial/db.dump" >/dev/null; then
  die "The database dump could not be restored. Removed the unusable backup." "Run the backup again. If it fails again, run bash install/diagnose.sh and share the report when asking for help."
fi
counts="$(table_counts "$scratch")" || die "Could not count the rows in the restored backup." "Run the backup again."
[ -n "$counts" ] || die "The restored backup had no tables. The source database is empty or the dump is invalid." "Run bash install/healthcheck.sh to verify the installation before backing it up."
ok "restaurado num banco de rascunho: $(printf '%s\n' "$counts" | wc -l | tr -d ' ') tabelas contadas"

step "Saving configuration"
cp "$ENV_FILE" "$partial/env"
cp "$APP_ENV_FILE" "$partial/app.env"
cp "$MIGRATE_ENV_FILE" "$partial/migrate.env"
if [ -d "$GENERATED_DIR" ]; then mkdir "$partial/asterisk" && cp "$GENERATED_DIR"/*.conf "$partial/asterisk/" 2>/dev/null || true; fi
if [ -f "$PROXY_OVERRIDE" ]; then cp "$PROXY_OVERRIDE" "$partial/"; fi

{
  echo "deskvoice_backup=1"
  echo "created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "version=$(env_get "$ENV_FILE" DESKVOICE_VERSION)"
  echo "dump_sha256=$(sha256_of "$partial/db.dump")"
  echo "dump_bytes=$(wc -c < "$partial/db.dump" | tr -d ' ')"
  printf '%s\n' "$counts" | sed 's/^/table:/'
} > "$partial/manifest.txt"

mv "$partial" "$dest"
finished=1

# Rotate only directories with the expected backup names under BACKUP_DIR.
removed=0
for old in $(cd "$BACKUP_DIR" && ls -1d [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9] 2>/dev/null | sort -r | tail -n +"$((keep + 1))"); do
  if [ -n "$old" ] && [ -f "$BACKUP_DIR/$old/manifest.txt" ]; then rm -rf "${BACKUP_DIR:?}/$old"; removed=$((removed + 1)); fi
done
[ "$removed" -gt 0 ] && info "Removed $removed older backup(s) and kept the latest $keep."

ok "Backup completed and verified: $dest"
# The updater reads the backup path from the last line.
echo "$dest"
