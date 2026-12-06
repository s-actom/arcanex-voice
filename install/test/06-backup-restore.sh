#!/usr/bin/env bash
# Backup writes row counts to a manifest. Restore reports success only once the restored database
# matches them.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR
B="$DESKVOICE_BACKUP_DIR"
calls() { grep -c -- "$1" "$FAKE_DIR/calls.log"; }

# Exercise the pure comparison in compare_counts.
printf 'deskvoice_backup=1\ntable:agents=3\ntable:calls=120\ntable:users=1\n' > "$SANDBOX/m.txt"
printf 'agents=3\ncalls=120\nusers=1\n' > "$SANDBOX/same.txt"
check "contagens iguais: aprova" compare_counts "$SANDBOX/m.txt" "$SANDBOX/same.txt"
printf 'agents=3\ncalls=119\nusers=1\n' > "$SANDBOX/diff.txt"
out="$(compare_counts "$SANDBOX/m.txt" "$SANDBOX/diff.txt")"; equal "fail if a table count differs" 1 "$?"
equal "show the differing table and both counts" "table calls: the backup had 120 rows and the restored database has 119" "$out"
printf 'agents=3\nusers=1\n' > "$SANDBOX/missing.txt"
out="$(compare_counts "$SANDBOX/m.txt" "$SANDBOX/missing.txt")"; equal "fail if a table is missing" 1 "$?"
contains "identify the missing table" "$out" "table calls: the backup had 120 rows but the restored database has no such table"
printf 'agents=3\ncalls=120\nusers=1\nintrusa=9\n' > "$SANDBOX/extra.txt"
refuse "fail if a table is unexpected" compare_counts "$SANDBOX/m.txt" "$SANDBOX/extra.txt"
printf 'deskvoice_backup=1\n' > "$SANDBOX/empty.txt"
refuse "fail if the manifest lists no tables" compare_counts "$SANDBOX/empty.txt" "$SANDBOX/same.txt"

# ── backup ──
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"
out="$(bash "$KIT/backup.sh" 2>&1)"; equal "backup exits with status 0" 0 "$?"
dir="$(printf '%s\n' "$out" | tail -n 1)"
check "print the backup directory on the last line" test -d "$dir"
manifest="$(cat "$dir/manifest.txt")"
contains "manifest reports a count per table" "$manifest" "table:calls=120"
equal "manifest lists three tables" 3 "$(grep -c '^table:' "$dir/manifest.txt")"
equal "manifest stores the correct SHA-256 for the dump" "$(sha256_of "$dir/db.dump")" "$(env_get "$dir/manifest.txt" dump_sha256)"
for f in env app.env migrate.env asterisk/ari.conf asterisk/rtp.conf asterisk/pjsip.conf; do check "backup inclui $f" test -s "$dir/$f"; done
equal "only the owner can read the backup directory" 700 "$(mode_of "$B")"
equal "only the owner can read the dump" 600 "$(mode_of "$dir/db.dump")"
equal "restore the dump to a scratch database before reporting completion" 1 "$(calls 'pg_restore -U deskvoice -d deskvoice_verify_')"
check "remove the scratch database" grep -q "dropdb -U deskvoice --if-exists deskvoice_verify_" "$FAKE_DIR/calls.log"
refuse "release the lock" test -e "$B/.lock"

# Reject a dump that cannot be restored.
echo 1 > "$FAKE_DIR/pg_restore_exit"
out="$(bash "$KIT/backup.sh" 2>&1)"; equal "fail the backup if the dump is corrupt" 1 "$?"
lacks "do not report completion for a corrupt dump" "$out" "Backup completed and verified"
equal "leave no backup directory or temporary output for a corrupt dump" 1 "$(ls -A "$B" | wc -l | tr -d ' ')"
echo 0 > "$FAKE_DIR/pg_restore_exit"
touch "$FAKE_DIR/pg_dump_fail"
refuse "fail the backup if pg_dump fails" bash "$KIT/backup.sh"
rm "$FAKE_DIR/pg_dump_fail"
: > "$FAKE_DIR/counts_backup"
refuse "fail the backup if the database has no tables" bash "$KIT/backup.sh"
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"

# A live process keeps its backup lock. Recover a lock held by a dead process.
mkdir "$B/.lock"; echo $$ > "$B/.lock/pid"
out="$(bash "$KIT/backup.sh" 2>&1)"; equal "reject a second concurrent backup" 1 "$?"
contains "report that another backup is running" "$out" "A backup is already running"
check "leave the other process lock intact" test -f "$B/.lock/pid"
echo 999999 > "$B/.lock/pid"
check "recover the lock of a stopped process" bash "$KIT/backup.sh"

# Backup rotation.
for stamp in 20200101-000001 20200101-000002 20200101-000003; do mkdir "$B/$stamp"; echo x > "$B/$stamp/manifest.txt"; done
mkdir "$B/20200101-000000"   # A backup-looking directory without a manifest must survive.
mkdir "$B/minhas-coisas"
dir="$(bash "$KIT/backup.sh" --keep 2 2>/dev/null | tail -n 1)"
check "rotation keeps the newest backup" test -f "$dir/manifest.txt"
equal "rotation keeps exactly two backups with manifests" 2 "$(ls "$B"/*/manifest.txt | wc -l | tr -d ' ')"
refuse "rotation removes older backups" test -e "$B/20200101-000003"
check "rotation leaves directories without manifests intact" test -d "$B/20200101-000000"
check "rotation leaves unrelated directories intact" test -d "$B/minhas-coisas"
refuse "reject invalid rotation settings" bash "$KIT/backup.sh" --keep 0
rmdir "$B/20200101-000000" "$B/minhas-coisas"

# With the other system’s proxy network missing (issue #221), the final `up` would start nothing.
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_restore"
O="$DESKVOICE_DEPLOY_DIR/docker-compose.override.yml"; had_override=0; if [ -f "$O" ]; then had_override=1; cp "$O" "$SANDBOX/override.antes"; fi
printf 'networks:\n  proxy:\n    name: "crm_caddy-sites"\n    external: true\n' >> "$O"
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/restore.sh" --yes "$dir" 2>&1)"; equal "missing proxy network stops restoration" 1 "$?"
contains "identify the missing proxy network and report that nothing changed" "$out" "The configured proxy network crm_caddy-sites is missing"
equal "missing proxy network leaves services and the database untouched" 0 "$(grep -cE ' stop | pg_restore |alter database' "$FAKE_DIR/calls.log")"
if [ "$had_override" = 1 ]; then cp "$SANDBOX/override.antes" "$O"; else rm "$O"; fi

# Restore with matching counts.
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/restore.sh" --yes "$dir" 2>&1)"; equal "restore with matching row counts exits with status 0" 0 "$?"
contains "report a successful restore" "$out" "Restored the backup from"
contains "report verification of the three tables" "$out" "Row counts match for all 3 tables in the backup"
equal "swap in the restored database" 1 "$(calls 'alter database deskvoice_restore rename to deskvoice')"
check "stop services before restoring" grep -q "stop panel voice routines" "$FAKE_DIR/calls.log"

# Restore with mismatched counts.
printf 'agents=3\ncalls=97\nusers=1\n' > "$FAKE_DIR/counts_restore"
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/restore.sh" --yes "$dir" 2>&1)"; equal "restore with mismatched counts exits with an error" 1 "$?"
lacks "mismatched counts prevent a success message" "$out" "Restored the backup from"
contains "identify the table with the mismatched count" "$out" "table calls: the backup had 120 rows and the restored database has 97"
equal "mismatched counts prevent replacing the current database" 0 "$(calls 'rename to')"
check "restart services on a count mismatch" grep -q " up -d" "$FAKE_DIR/calls.log"

# Mismatch found only after switching to the restored database.
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_restore"
printf 'agents=3\ncalls=120\nusers=0\n' > "$FAKE_DIR/counts_live"
out="$(bash "$KIT/restore.sh" --yes "$dir" 2>&1)"; equal "a mismatch after switching databases exits with an error" 1 "$?"
contains "identify the mismatched table after switching databases" "$out" "table users: the backup had 1 rows and the restored database has 0"
lacks "omit the success message for a mismatch after switching databases" "$out" "Restored the backup from"
rm "$FAKE_DIR/counts_live"

# ── guardas ──
: > "$FAKE_DIR/calls.log"
out="$(echo "sim" | bash "$KIT/restore.sh" "$dir" 2>&1)"; equal "cancel when confirmation is incorrect" 1 "$?"
contains "The prompt requests the English confirmation word" "$out" "To confirm, type RESTORE:"
contains "incorrect confirmation reports that nothing changed" "$out" "No changes were made"
equal "incorrect confirmation performs only the Docker ownership query" 0 "$(grep -vc 'ps -a --filter label=com.docker.compose.project=deskvoice' "$FAKE_DIR/calls.log")"
check "The English confirmation runs the restore" bash -c "echo RESTORE | bash '$KIT/restore.sh' '$dir'"
check "The previous confirmation still runs the restore" bash -c "echo RESTAURAR | bash '$KIT/restore.sh' '$dir'"
check "latest finds the newest backup" bash "$KIT/restore.sh" --yes latest

cp -R "$dir" "$SANDBOX/tampered"; echo "lixo" >> "$SANDBOX/tampered/db.dump"
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/restore.sh" --yes "$SANDBOX/tampered" 2>&1)"; equal "reject a dump changed since backup" 1 "$?"
contains "explain why the altered dump is rejected" "$out" "does not match the manifest"
equal "altered dump performs only the Docker ownership query" 0 "$(grep -vc 'ps -a --filter label=com.docker.compose.project=deskvoice' "$FAKE_DIR/calls.log")"

cp -R "$dir" "$SANDBOX/otherkey"; env_set "$SANDBOX/otherkey/app.env" DESKVOICE_SECRET_KEY "outra-chave-de-outra-vps"
out="$(bash "$KIT/restore.sh" --yes "$SANDBOX/otherkey" 2>&1)"; equal "reject a backup with a different key unless --with-config is set" 1 "$?"
contains "different backup key suggests --with-config" "$out" "--with-config"
check "--with-config restores a backup with a different key" bash "$KIT/restore.sh" --yes --with-config "$SANDBOX/otherkey"
equal "--with-config restores the backup key" "outra-chave-de-outra-vps" "$(env_get "$DESKVOICE_DEPLOY_DIR/app.env" DESKVOICE_SECRET_KEY)"
check "--with-config saves the previous configuration" test -f "$DESKVOICE_DEPLOY_DIR/app.env.before-restore"
refuse "reject a directory without a backup" bash "$KIT/restore.sh" --yes "$SANDBOX"
finish
