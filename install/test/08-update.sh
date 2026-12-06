#!/usr/bin/env bash
# update.sh requires a backup and rolls back automatically if the new version is unhealthy.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR
E="$DESKVOICE_DEPLOY_DIR/.env"
export DESKVOICE_HEALTH_TIMEOUT=0
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"
cp "$FAKE_DIR/counts_backup" "$FAKE_DIR/counts_restore"
position() { grep -n -- "$1" "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1; }

# Behind the CRM Caddy (issue #221), the publishing settings record its proxy network. If the CRM
# removes it, `up` cannot start services. Stop the update before backup or any changes.
printf 'networks:\n  proxy:\n    name: "crm_caddy-sites"\n    external: true\n' >> "$DESKVOICE_DEPLOY_DIR/docker-compose.override.yml"
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.2.0 --yes 2>&1)"; equal "missing proxy network stops the update" 1 "$?"
contains "identify the missing proxy network and report that nothing changed" "$out" "The configured proxy network crm_caddy-sites is missing. Services could not start after the update without it. No changes were made."
equal "missing proxy network skips backup and migration" 0 "$(grep -cE ' pg_dump |run --rm migrate| up -d' "$FAKE_DIR/calls.log")"
equal "missing proxy network leaves the previous version running" 0.1.0 "$(env_get "$E" DESKVOICE_VERSION)"
# With the network available, update and retain the network declaration so connectivity survives.
echo crm_caddy-sites > "$FAKE_DIR/networks"

# Successful upgrade from a version that predates the update agent.
A="$DESKVOICE_DEPLOY_DIR/app.env"; env_unset "$E" UPDATE_AGENT_TOKEN
: > "$FAKE_DIR/calls.log"
published_before="$(cat "$DESKVOICE_DEPLOY_DIR/docker-compose.override.yml")"
out="$(bash "$KIT/update.sh" --to 0.2.0 --yes 2>&1)"; equal "healthy update exits with status 0" 0 "$?"
equal "update preserves published ports and addresses" "$published_before" "$(cat "$DESKVOICE_DEPLOY_DIR/docker-compose.override.yml")"
contains "show the current version" "$out" "Current: 0.1.0"
contains "show the target version" "$out" "Target:  0.2.0"
equal "save the new version" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
check "back up before applying migrations" test "$(position ' pg_dump ')" -lt "$(position 'run --rm migrate')"
check "apply migrations before starting services" test "$(position 'run --rm migrate')" -lt "$(position ' up -d')"
equal "fez exatamente um backup" 1 "$(ls "$DESKVOICE_BACKUP_DIR"/*/manifest.txt | wc -l | tr -d ' ')"
contains "report verification of the components" "$out" "All essential services are responding."
contains "probe the published port through the user entry point" "$out" "The dashboard responds through the published port (https://voz.exemplo.com.br)"
check "create the agent secret before starting the panel on older installations" test "$(grep -n 'UPDATE_AGENT_TOKEN' "$E" | wc -l | tr -d ' ')" = 1
lacks "keep the agent secret out of the environment file for voice and routines" "$(cat "$A")" "UPDATE_AGENT_TOKEN"
equal "healthy update restarts Caddy once to load the new Caddyfile" 1 "$(grep -c ' restart caddy$' "$FAKE_DIR/calls.log")"
equal "unchanged Asterisk files avoid a restart that would drop calls" 0 "$(grep -c ' restart asterisk$' "$FAKE_DIR/calls.log")"
equal "unchanged Asterisk files avoid a reload" 0 "$(grep -c 'asterisk -rx module reload' "$FAKE_DIR/calls.log")"
check "install the agent schedule on older installations" test -f "$DESKVOICE_SYSTEMD_DIR/deskvoice-agent.service"
contains "report that the update agent was scheduled" "$out" "Update agent scheduled"
secret_before="$(env_get "$E" POSTGRES_PASSWORD)"

out="$(bash "$KIT/update.sh" --to 0.2.0 --yes 2>&1)"; equal "same version with nothing to update exits with status 0" 0 "$?"
contains "report that the target version is already present" "$out" "already on version 0.2.0"
# An installation updated by an older updater without agent support can rerun update.sh. Even
# without a new release, it gives the secret to the panel and schedules the agent.
env_unset "$E" UPDATE_AGENT_TOKEN; rm -f "$DESKVOICE_SYSTEMD_DIR"/deskvoice-agent.*; rm -f "$FAKE_DIR/timer_enabled"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.2.0 --yes 2>&1)"; equal "same version without an agent exits with status 0" 0 "$?"
check "same version without an agent generates the secret" test -n "$(env_get "$E" UPDATE_AGENT_TOKEN)"
equal "same version without an agent recreates only the panel to load the secret" 1 "$(grep -c ' up -d panel$' "$FAKE_DIR/calls.log")"
check "same version without an agent installs the schedule" test -f "$DESKVOICE_SYSTEMD_DIR/deskvoice-agent.timer"
equal "same version without an agent skips backup and migration" 0 "$(grep -cE ' pg_dump |run --rm migrate' "$FAKE_DIR/calls.log")"
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.2.0 --yes 2>&1)"
equal "same version with an agent leaves the panel running" 0 "$(grep -c ' up -d panel$' "$FAKE_DIR/calls.log")"
equal "same version with an agent leaves systemd untouched" 0 "$(grep -cE '^systemctl (daemon-reload|enable)' "$FAKE_DIR/calls.log")"
equal "same version with matching Caddyfile keeps Caddy running" 0 "$(grep -c ' restart caddy$' "$FAKE_DIR/calls.log")"
# During upgrade from 0.1.0, the old updater replaced the Caddyfile on disk without restarting
# Caddy, which kept the old mount. The second run compares the contents and restarts Caddy.
grep -v 'system/agent' "$DESKVOICE_DEPLOY_DIR/Caddyfile" > "$FAKE_DIR/caddy_mounted"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.2.0 --yes 2>&1)"; equal "second run with a stale Caddyfile exits with status 0" 0 "$?"
check "second update compares the Caddyfile mounted in the container" grep -q 'exec -T caddy cat /etc/caddy/Caddyfile' "$FAKE_DIR/calls.log"
equal "second run restarts Caddy to replace its stale Caddyfile" 1 "$(grep -c ' restart caddy$' "$FAKE_DIR/calls.log")"
contains "second run reports that Caddy restarted" "$out" "Restarting Caddy"
rm "$FAKE_DIR/caddy_mounted"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.2.0 --yes 2>&1)"
equal "already refreshed Caddy does not restart again" 0 "$(grep -c ' restart caddy$' "$FAKE_DIR/calls.log")"

# A failed backup prevents updating.
touch "$FAKE_DIR/pg_dump_fail"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.3.0 --yes 2>&1)"; equal "failed backup prevents starting the update" 1 "$?"
equal "failed backup leaves the version intact" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
equal "backup failure prevents migrations" 0 "$(grep -c 'run --rm migrate' "$FAKE_DIR/calls.log")"
contains "backup failure reports that nothing changed" "$out" "The update did not start and no changes were made."
rm "$FAKE_DIR/pg_dump_fail"

# An unhealthy new version restores the prior version and database.
printf '%s\n' postgres asterisk voice routines caddy > "$FAKE_DIR/running"   # The panel does not start.
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.3.0 --yes 2>&1)"; equal "unhealthy version exits with an error" 1 "$?"
equal "unhealthy version rolls back to the prior version" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
equal "unhealthy version restores the database backup" 1 "$(grep -c 'alter database deskvoice_restore rename to deskvoice' "$FAKE_DIR/calls.log")"
# Rollback restarts Caddy so it loads the restored version’s Caddyfile.
equal "unhealthy version restarts Caddy once during update and again at rollback" 2 "$(grep -c ' restart caddy$' "$FAKE_DIR/calls.log")"
check "unhealthy version rollback restarts Caddy after restoring the database" test "$(grep -n ' restart caddy$' "$FAKE_DIR/calls.log" | tail -n 1 | cut -d: -f1)" -gt "$(position 'alter database deskvoice_restore rename to deskvoice')"
contains "unhealthy version identifies the failed component" "$out" "fail   Dashboard"
contains "report that the rollback also failed to respond" "$out" "rollback to 0.2.0 did not complete"
lacks "unhealthy version prevents a success message" "$out" "Updated to"
equal "keep all secrets unchanged" "$secret_before" "$(env_get "$E" POSTGRES_PASSWORD)"

# Failed migration rolls back and the previous version responds.
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
echo 1 > "$FAKE_DIR/migrate_exit"
out="$(bash "$KIT/update.sh" --to 0.3.0 --yes 2>&1)"; equal "migration failure exits with an error" 1 "$?"
equal "migration failure rolls back to the prior version" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
contains "migration failure reports what happened and where" "$out" "rolled back to version 0.2.0"
contains "migration failure identifies the backup used" "$out" "$DESKVOICE_BACKUP_DIR/"
echo 0 > "$FAKE_DIR/migrate_exit"

# If the single entry point worked before the update and failed afterward, roll back even when
# essential services are up. The Docker stub responds successfully until the new version starts,
# then returns 404.
cat > "$FAKE_DIR/entry_probe_after_up" <<'PROBE'
panel|404
voice|404
PROBE
out="$(bash "$KIT/update.sh" --to 0.3.0 --yes 2>&1)"; equal "entry point broken by update exits with an error" 1 "$?"
equal "broken entry point rolls back to the prior version" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
contains "broken entry point reports that the panel is unavailable" "$out" "the dashboard became unreachable at its previous address"
lacks "broken entry point prevents a success message" "$out" "Updated to"

# Repeat the regression test with a nonessential failure before and after the update. The carrier
# rejects the line, so the health check exits with 2. Rollback uses the entry-point result
# regardless of the overall exit code.
rm -f "$FAKE_DIR/entry_probe"
printf '%s\n' 'panel|ok|responding' 'trunk|fail|registration rejected by the carrier (401)' 'engine|ok|gemini-live' > "$FAKE_DIR/panel_health"
bash "$KIT/healthcheck.sh" >/dev/null 2>&1; equal "rejected line yields health check status 2 before update" 2 "$?"
out="$(bash "$KIT/update.sh" --to 0.3.0 --yes 2>&1)"; equal "rejected line with a broken entry point exits with an error" 1 "$?"
equal "rejected line with broken entry point rolls back to the prior version" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
contains "rejected line with broken entry point reports that the panel is unavailable" "$out" "the dashboard became unreachable at its previous address"
# The same nonessential failure, with the entry point responding both before and after. Health exits
# with 2 throughout without causing rollback.
rm -f "$FAKE_DIR/entry_probe_after_up" "$FAKE_DIR/entry_probe"
out="$(bash "$KIT/update.sh" --to 0.3.0 --yes 2>&1)"; equal "rejected line with healthy entry point allows the update to finish" 0 "$?"
equal "rejected line with healthy entry point keeps the new version" 0.3.0 "$(env_get "$E" DESKVOICE_VERSION)"
lacks "rejected line with healthy entry point reports no rollback" "$out" "Rolling back to version"
bash "$KIT/healthcheck.sh" >/dev/null 2>&1; equal "rejected line still yields health check status 2 after update" 2 "$?"
printf '%s\n' 'panel|ok|responding' 'trunk|warn|No phone line has been added' 'engine|warn|No voice engine key has been configured' > "$FAKE_DIR/panel_health"
rm -f "$FAKE_DIR/entry_probe_after_up" "$FAKE_DIR/entry_probe"

# Update automatically migrates publication settings from a two-port installation.
O="$DESKVOICE_DEPLOY_DIR/docker-compose.override.yml"; A="$DESKVOICE_DEPLOY_DIR/app.env"
printf 'services:\n  panel:\n    ports:\n      - "127.0.0.1:3080:3000"\n  voice:\n    ports:\n      - "127.0.0.1:3081:8091"\n' > "$O"
env_set "$A" VOICE_WEB_PUBLIC_PORT 3081; env_set "$E" PANEL_DOMAIN localhost
out="$(bash "$KIT/update.sh" --to 0.4.0 --yes 2>&1)"; equal "legacy two-port installation update exits with status 0" 0 "$?"
contains "update moves the panel port to Caddy" "$(cat "$O")" '"127.0.0.1:3080:80"'
lacks "update stops publishing a port directly from the panel" "$(cat "$O")" ":3000"
lacks "update stops publishing a port directly from the voice service" "$(cat "$O")" "8091"
lacks "update removes VOICE_WEB_PUBLIC_PORT" "$(cat "$A")" "VOICE_WEB_PUBLIC_PORT"
equal "update keeps one proxy hop for tunnel access" 1 "$(env_get "$A" TRUSTED_PROXY_HOPS)"

# Asterisk mounts six individual files. On update, ensure it picks up changed configuration without
# dropping calls. The stub target revision contains a changed Asterisk template.
ASTERISK_MODEL="$DESKVOICE_DEPLOY_DIR/asterisk/extensions.conf"; GEN="$DESKVOICE_DEPLOY_DIR/asterisk/generated"
model_of() { mkdir -p "$FAKE_DIR/git_checkout/$1/deploy/asterisk"; { cat "$ASTERISK_MODEL.original"; echo "; template from $1"; } > "$FAKE_DIR/git_checkout/$1/deploy/asterisk/extensions.conf"; }
restarts() { grep -c ' restart asterisk$' "$FAKE_DIR/calls.log"; }
reloads() { grep -c 'exec -T asterisk asterisk -rx module reload' "$FAKE_DIR/calls.log"; }
inode() { ls -i "$1" | awk '{ print $1 }'; }
cp "$ASTERISK_MODEL" "$ASTERISK_MODEL.original"
export FAKE_GIT_WORKTREE="$SANDBOX"
# Before each update, the current stub Git revision (main) contains the installed template.
mkdir -p "$FAKE_DIR/git_checkout/main/deploy/asterisk"; cp "$ASTERISK_MODEL" "$FAKE_DIR/git_checkout/main/deploy/asterisk/extensions.conf"
printf '%s\n' v0.9.0 v0.8.0 v0.7.0 v0.6.0 v0.5.0 v0.4.0 > "$FAKE_DIR/git_tags"; for v in v0.5.0 v0.6.0 v0.7.0 v0.8.0 v0.9.0; do model_of "$v"; done
installed() { cp "$FAKE_DIR/git_checkout/$1/deploy/asterisk/extensions.conf" "$FAKE_DIR/git_checkout/main/deploy/asterisk/extensions.conf"; }
inode_before="$(inode "$GEN/extensions.conf")"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.5.0 --yes 2>&1)"; equal "changed Asterisk template allows the update to finish" 0 "$?"
equal "rewrite a changed Asterisk file in place to keep the mounted inode" "$inode_before" "$(inode "$GEN/extensions.conf")"
contains "changed Asterisk template is in the file on disk" "$(cat "$GEN/extensions.conf")" "; template from v0.5.0"
equal "changed Asterisk template triggers one reload" 1 "$(reloads)"
equal "reload only the affected component, the dial plan" 1 "$(grep -c 'asterisk -rx module reload pbx_config$' "$FAKE_DIR/calls.log")"
equal "changed Asterisk template avoids restarting Asterisk so calls continue" 0 "$(restarts)"
check "changed Asterisk template reloads after the new version starts" test "$(grep -n 'module reload' "$FAKE_DIR/calls.log" | cut -d: -f1)" -gt "$(position ' up -d --remove-orphans')"
contains "changed Asterisk template reports reloading without dropping ongoing calls" "$out" "without dropping calls"
refuse "changed Asterisk template leaves nothing pending" test -e "$GEN/.reload-pending"
installed v0.5.0
# An unhealthy new version regenerates the prior configuration and reloads again during rollback.
printf '%s\n' postgres asterisk voice routines caddy > "$FAKE_DIR/running"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.6.0 --yes 2>&1)"; equal "changed template with unhealthy version exits with an error" 1 "$?"
equal "changed template reloads once during update and again on rollback" 2 "$(reloads)"
equal "changed template on rollback avoids restarting Asterisk" 0 "$(restarts)"
check "rollback reloads after restoring the database" test "$(grep -n 'module reload' "$FAKE_DIR/calls.log" | tail -n 1 | cut -d: -f1)" -gt "$(position 'alter database deskvoice_restore rename to deskvoice')"
lacks "rollback restores the old configuration on disk" "$(cat "$GEN/extensions.conf")" "; template from v0.6.0"
contains "generate the file from that version’s template" "$(cat "$GEN/extensions.conf")" "; template from v0.5.0"
equal "rollback preserves the inode mounted by the container" "$inode_before" "$(inode "$GEN/extensions.conf")"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
# If Asterisk cannot reload, restart it and explain why.
touch "$FAKE_DIR/asterisk_reload_fail"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.7.0 --yes 2>&1)"; equal "reload failure still lets the update finish" 0 "$?"
equal "try reloading first" 1 "$(reloads)"
equal "failed reload restarts Asterisk once" 1 "$(restarts)"
contains "failed reload explains why it restarts and shows the Asterisk reply" "$out" "configuration reload failed (The module 'pbx_config' reported a reload failure"
contains "reload failure warns the restart will drop ongoing calls" "$out" "This will disconnect active calls"
refuse "restarting after reload failure leaves nothing pending" test -e "$GEN/.reload-pending"
rm "$FAKE_DIR/asterisk_reload_fail"; installed v0.7.0
# An earlier installer replaced the file by rename, leaving the container mounted to the stale
# inode. Reload would read the old file. Restart once with the reason and skip the reload.
mkdir -p "$FAKE_DIR/asterisk_mounted"; cp "$GEN"/*.conf "$FAKE_DIR/asterisk_mounted/"; echo "; de antes" >> "$FAKE_DIR/asterisk_mounted/rtp.conf"
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.8.0 --yes 2>&1)"; equal "container using stale file still updates successfully" 0 "$?"
equal "container using stale file restarts Asterisk once" 1 "$(restarts)"
equal "skip reload when the container still points at the stale file" 0 "$(reloads)"
contains "report why the container still points at the stale file" "$out" "the container still sees the old version of"
contains "container using stale file reads the new file after restart" "$(cat "$FAKE_DIR/asterisk_mounted/extensions.conf")" "; template from v0.8.0"
installed v0.8.0
# If migration fails before the new services start, rollback regenerates the configuration Asterisk
# already uses. No restart is needed.
echo 1 > "$FAKE_DIR/migrate_exit"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.9.0 --yes 2>&1)"; equal "changed template with migration failure exits with an error" 1 "$?"
contains "changed template with migration failure rolls back" "$out" "rolled back to version 0.8.0"
equal "changed template with migration failure avoids restarting Asterisk" 0 "$(restarts)"
contains "changed template with migration failure restores the configuration Asterisk reads" "$(cat "$FAKE_DIR/asterisk_mounted/extensions.conf")" "; template from v0.8.0"
echo 0 > "$FAKE_DIR/migrate_exit"
# Unchanged configuration requires neither reload nor restart.
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.8.0 --yes 2>&1)"
equal "unchanged configuration avoids reloading" 0 "$(reloads)"
equal "unchanged configuration avoids restarting" 0 "$(restarts)"
# Asterisk reads modules.conf at startup only, so changing it requires restart instead of reload.
# This covers the pending-file path where the container’s mount is current.
rm -rf "$FAKE_DIR/asterisk_mounted"
MODULES_MODEL="$DESKVOICE_DEPLOY_DIR/asterisk/modules.conf"; cp "$MODULES_MODEL" "$FAKE_DIR/git_checkout/main/deploy/asterisk/modules.conf"
mkdir -p "$FAKE_DIR/git_checkout/v0.9.5/deploy/asterisk"
cp "$FAKE_DIR/git_checkout/v0.8.0/deploy/asterisk/extensions.conf" "$FAKE_DIR/git_checkout/v0.9.5/deploy/asterisk/"
{ cat "$MODULES_MODEL"; echo "; template from v0.9.5"; } > "$FAKE_DIR/git_checkout/v0.9.5/deploy/asterisk/modules.conf"
{ echo v0.9.5; cat "$FAKE_DIR/git_tags"; } > "$FAKE_DIR/git_tags.next"; mv "$FAKE_DIR/git_tags.next" "$FAKE_DIR/git_tags"
inode_before="$(inode "$GEN/modules.conf")"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.9.5 --yes 2>&1)"; equal "changed modules.conf allows the update to finish" 0 "$?"
contains "changed modules.conf is in the file on disk" "$(cat "$GEN/modules.conf")" "; template from v0.9.5"
equal "rewrite changed modules.conf in place" "$inode_before" "$(inode "$GEN/modules.conf")"
equal "changed modules.conf triggers one Asterisk restart" 1 "$(restarts)"
equal "changed modules.conf does not reload" 0 "$(reloads)"
contains "changed modules.conf explains why Asterisk restarts" "$out" "Restarting Asterisk: Asterisk reads the module list only at startup"
refuse "changed modules.conf leaves nothing pending" test -e "$GEN/.reload-pending"
cp "$FAKE_DIR/git_checkout/v0.9.5/deploy/asterisk/modules.conf" "$FAKE_DIR/git_checkout/main/deploy/asterisk/modules.conf"
# A container with a stale modules.conf mount also restarts without attempting reload. Back on 0.8.0
# with the same template, an update targeting the installed version does nothing.
mkdir -p "$FAKE_DIR/asterisk_mounted"; cp "$GEN"/*.conf "$FAKE_DIR/asterisk_mounted/"; echo "; de antes" >> "$FAKE_DIR/asterisk_mounted/modules.conf"
env_set "$E" DESKVOICE_VERSION 0.8.0; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.9.5 --yes 2>&1)"; equal "stale mounted modules.conf still updates successfully" 0 "$?"
equal "stale mounted modules.conf triggers one Asterisk restart" 1 "$(restarts)"
equal "stale mounted modules.conf does not reload" 0 "$(reloads)"
contains "report why mounted modules.conf is stale" "$out" "the container still sees the old version of modules.conf"
# An update that leaves modules.conf unchanged does not reload or restart Asterisk.
env_set "$E" DESKVOICE_VERSION 0.8.0; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.9.5 --yes 2>&1)"; equal "unchanged modules.conf allows the update to finish" 0 "$?"
contains "unchanged modules.conf reports a successful update" "$out" "0.9.5"
equal "unchanged modules.conf avoids restarting" 0 "$(restarts)"
equal "unchanged modules.conf avoids reloading" 0 "$(reloads)"
env_set "$E" DESKVOICE_VERSION 0.8.0
# Rollback to a published version predating modules.conf deletes its template during checkout while
# the new updater continues in memory. Allow rollback without the template so a failed migration
# does not become an incomplete rollback. Remove the generated file so the older container can use
# its image default without an unnecessary Asterisk restart.
rm -f "$FAKE_DIR/git_checkout/main/deploy/asterisk/modules.conf"
mkdir -p "$FAKE_DIR/git_checkout/v0.9.6"; cp -R "$FAKE_DIR/git_checkout/v0.9.5/." "$FAKE_DIR/git_checkout/v0.9.6/"
{ echo v0.9.6; cat "$FAKE_DIR/git_tags"; } > "$FAKE_DIR/git_tags.next"; mv "$FAKE_DIR/git_tags.next" "$FAKE_DIR/git_tags"
mkdir -p "$FAKE_DIR/asterisk_mounted"; cp "$GEN"/*.conf "$FAKE_DIR/asterisk_mounted/"; echo "; o da imagem" > "$FAKE_DIR/asterisk_mounted/modules.conf"
echo 1 > "$FAKE_DIR/migrate_exit"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.9.6 --yes 2>&1)"; equal "rollback to a version without modules.conf exits with a migration error" 1 "$?"
contains "rollback to a version without modules.conf reports the update reverted" "$out" "rolled back to version 0.8.0"
lacks "rollback to a version without modules.conf reports no rollback failure" "$out" "did not complete"
equal "rollback to a version without modules.conf restores the version" 0.8.0 "$(env_get "$E" DESKVOICE_VERSION)"
refuse "checkout removes the modules.conf template, as real Git does" test -e "$MODULES_MODEL"
refuse "rollback removes modules.conf generated by the newer version" test -e "$GEN/modules.conf"
equal "rollback without modules.conf avoids restarting Asterisk" 0 "$(restarts)"
echo 0 > "$FAKE_DIR/migrate_exit"; rm -rf "$FAKE_DIR/asterisk_mounted"; cp "$REPO/deploy/asterisk/modules.conf" "$MODULES_MODEL"
# When logger.conf changes (#603), reload the logger module without restarting and dropping calls.
# In the stub clone, main contains logger.conf and the target has a different template.
LOGGER_MODEL="$DESKVOICE_DEPLOY_DIR/asterisk/logger.conf"
# Capture commands sent to Asterisk, excluding read-only health probes (`core show uptime` and
# `module show like pjsip`).
asterisk_cmds() { grep ' exec -T asterisk asterisk -rx ' "$FAKE_DIR/calls.log" | sed 's/.* -rx //' | grep -Ev '^(core|module) show ' || true; }
cp "$LOGGER_MODEL" "$FAKE_DIR/git_checkout/main/deploy/asterisk/logger.conf"
for v in v0.9.7 v0.9.8; do
  mkdir -p "$FAKE_DIR/git_checkout/$v/deploy/asterisk"
  cp "$FAKE_DIR/git_checkout/v0.8.0/deploy/asterisk/extensions.conf" "$FAKE_DIR/git_checkout/$v/deploy/asterisk/"
  { cat "$LOGGER_MODEL"; echo "; template from $v"; } > "$FAKE_DIR/git_checkout/$v/deploy/asterisk/logger.conf"
done
{ echo v0.9.8; echo v0.9.7; cat "$FAKE_DIR/git_tags"; } > "$FAKE_DIR/git_tags.next"; mv "$FAKE_DIR/git_tags.next" "$FAKE_DIR/git_tags"
env_set "$E" DESKVOICE_VERSION 0.8.0; echo main > "$FAKE_DIR/git_at"
inode_before="$(inode "$GEN/logger.conf")"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.9.7 --yes 2>&1)"; equal "changed logger.conf allows the update to finish" 0 "$?"
contains "changed logger.conf is in the file on disk" "$(cat "$GEN/logger.conf")" "; template from v0.9.7"
equal "rewrite changed logger.conf in place" "$inode_before" "$(inode "$GEN/logger.conf")"
equal "changed logger.conf sends exactly 'module reload logger' to Asterisk" "module reload logger" "$(asterisk_cmds)"
equal "changed logger.conf avoids restarting Asterisk" 0 "$(restarts)"
equal "changed logger.conf avoids stopping, removing, or force-recreating Asterisk" 0 "$(grep -cE '(stop|kill|rm -sf|rm -f|up -d --force-recreate)( .*)? asterisk$|--force-recreate' "$FAKE_DIR/calls.log")"
contains "changed logger.conf reports reloading without dropping ongoing calls" "$out" "Reloaded Asterisk configuration (logger.conf) without dropping calls"
refuse "changed logger.conf leaves nothing pending" test -e "$GEN/.reload-pending"
# When the previous installer changed logger.conf by rename, reload would read the stale mount. The
# converge_asterisk loop detects this and restarts instead.
mkdir -p "$FAKE_DIR/asterisk_mounted"; cp "$GEN"/*.conf "$FAKE_DIR/asterisk_mounted/"; echo "; de antes" >> "$FAKE_DIR/asterisk_mounted/logger.conf"
: > "$FAKE_DIR/calls.log"; out="$(converge_asterisk 2>&1)"
equal "stale mounted logger.conf triggers one Asterisk restart" 1 "$(restarts)"
equal "stale mounted logger.conf does not reload" 0 "$(reloads)"
contains "report why mounted logger.conf is stale" "$out" "the container still sees the old version of logger.conf"
rm -rf "$FAKE_DIR/asterisk_mounted"
# Rollback to a version predating logger.conf. Its Compose file does not mount it, but the failed
# target migration wrote a new file and queued the reload. Rollback checkout removes the template,
# deletes the generated file, and clears the reload entry. The older Compose file mounts only files
# that exist.
rm -f "$FAKE_DIR/git_checkout/main/deploy/asterisk/logger.conf"
grep -v '/etc/asterisk/logger.conf' "$REPO/deploy/docker-compose.yml" > "$FAKE_DIR/git_checkout/main/deploy/docker-compose.yml"
cp "$REPO/deploy/docker-compose.yml" "$FAKE_DIR/git_checkout/v0.9.8/deploy/"
cp "$FAKE_DIR/git_checkout/main/deploy/docker-compose.yml" "$DESKVOICE_DEPLOY_DIR/docker-compose.yml"
env_set "$E" DESKVOICE_VERSION 0.8.0; echo main > "$FAKE_DIR/git_at"
echo 1 > "$FAKE_DIR/migrate_exit"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.9.8 --yes 2>&1)"; equal "rollback to a version without logger.conf exits with a migration error" 1 "$?"
contains "rollback to a version without logger.conf reports the update reverted" "$out" "rolled back to version 0.8.0"
lacks "rollback to a version without logger.conf reports no rollback failure" "$out" "did not complete"
refuse "checkout removes the logger.conf template, as real Git does" test -e "$LOGGER_MODEL"
refuse "rollback removes logger.conf generated by the newer version" test -e "$GEN/logger.conf"
refuse "rollback without logger.conf leaves nothing pending" test -e "$GEN/.reload-pending"
equal "rollback removes logger.conf from the reload list and sends nothing to Asterisk" "" "$(asterisk_cmds)"
equal "rollback without logger.conf avoids restarting Asterisk" 0 "$(restarts)"
lacks "previous Compose file does not mount logger.conf" "$(cat "$DESKVOICE_DEPLOY_DIR/docker-compose.yml")" "generated/logger.conf"
missing=""; for m in $(sed -nE 's#^[[:space:]]*- \./asterisk/generated/([^:]+):.*#\1#p' "$DESKVOICE_DEPLOY_DIR/docker-compose.yml"); do [ -e "$GEN/$m" ] || missing="$missing $m"; done
equal "every file mounted by the previous Compose file exists after rollback" "" "$missing"
echo 0 > "$FAKE_DIR/migrate_exit"; cp "$REPO/deploy/asterisk/logger.conf" "$LOGGER_MODEL"; cp "$REPO/deploy/docker-compose.yml" "$DESKVOICE_DEPLOY_DIR/docker-compose.yml"
env_set "$E" DESKVOICE_VERSION 0.8.0; echo main > "$FAKE_DIR/git_at"
# Remove only third-party image references pinned by digest in the old Compose file and absent from
# the new one (issue #163). Keep images from other systems and images that remain pinned.
pins() { sed -nE 's/^[[:space:]]*image:[[:space:]]*(\$\{[A-Z_]+:-)?([^}[:space:]]+@sha256:[0-9a-f]{64})\}?[[:space:]]*$/\2/p' "$DESKVOICE_DEPLOY_DIR/docker-compose.yml"; }
OLD_WACALLS="ghcr.io/jotadev66/wacalls@sha256:$(printf 'a%.0s' $(seq 64))"
OLD_CADDY="caddy:2.10.0-alpine@sha256:$(printf 'b%.0s' $(seq 64))"
KEPT="$(pins | grep waha)"
# Compose is tracked in every release. Checkout places the destination version’s file rather than
# deleting it.
mkdir -p "$FAKE_DIR/git_checkout/main/deploy" "$FAKE_DIR/git_checkout/v0.9.0/deploy"; cp "$DESKVOICE_DEPLOY_DIR/docker-compose.yml" "$FAKE_DIR/git_checkout/v0.9.0/deploy/"
{ echo "services:"; echo "  wacalls:"; echo "    image: $OLD_WACALLS"; echo "  waha:"; echo "    image: \${WAHA_IMAGE:-$KEPT}"; echo "  caddy:"; echo "    image: $OLD_CADDY"; } > "$FAKE_DIR/git_checkout/main/deploy/docker-compose.yml"
third() { grep '^rmi .*@sha256:' "$FAKE_DIR/calls.log" | sed 's/^rmi //'; }
{ echo "$OLD_WACALLS"; echo "$KEPT"; echo postgres:16; } > "$FAKE_DIR/images"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.9.0 --yes 2>&1)"; equal "third-party image cleanup exits with status 0" 0 "$?"
equal "check only third-party images no longer pinned in the new version" "$(printf '%s\n' "$OLD_CADDY" "$OLD_WACALLS")" "$(third)"
equal "third-party cleanup removes the old unpinned image and keeps the pinned and unrelated images" "$(printf '%s\n' "$KEPT" postgres:16)" "$(cat "$FAKE_DIR/images")"
contains "third-party image cleanup names the removed images" "$out" "Removed third-party images no longer used by version 0.9.0"
contains "third-party image cleanup explains that rollback requires internet access" "$out" "Rolling back to 0.8.0 requires an internet connection to download them again"
lacks "missing third-party image produces no warning" "$out" "unused image $OLD_CADDY could not be removed"
equal "avoid forcing third-party image removal" 0 "$(grep -cE '^rmi (.* )?(-f|--force)( |$)' "$FAKE_DIR/calls.log")"
# If a container uses the old image, warn and let the update finish.
{ echo "$OLD_WACALLS"; echo "$KEPT"; } > "$FAKE_DIR/images"; echo "$OLD_WACALLS" > "$FAKE_DIR/rmi_busy"; installed v0.8.0
env_set "$E" DESKVOICE_VERSION 0.8.0; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.9.0 --yes 2>&1)"; equal "in-use third-party image exits with status 0" 0 "$?"
contains "warn about the named third-party image still in use" "$out" "unused image $OLD_WACALLS could not be removed"
equal "preserve in-use third-party images" "$(printf '%s\n' "$OLD_WACALLS" "$KEPT")" "$(cat "$FAKE_DIR/images")"
rm -f "$FAKE_DIR/rmi_busy" "$FAKE_DIR/images"; env_set "$E" DESKVOICE_VERSION 0.8.0
rm -rf "$FAKE_DIR/git_tags" "$FAKE_DIR/git_checkout" "$FAKE_DIR/git_at" "$FAKE_DIR/asterisk_mounted"; unset FAKE_GIT_WORKTREE
cp "$ASTERISK_MODEL.original" "$ASTERISK_MODEL"; : > "$FAKE_DIR/calls.log"

# After health checks pass, remove only unused Arcanex Voice images by exact name with `rmi` without
# force. Keep the current and previous versions. Never run `prune`.
images_of() { local v s; for v in "$@"; do for s in $APP_SERVICES; do image_ref "$s" "$v"; done; done; }
removed() { grep '^rmi ' "$FAKE_DIR/calls.log" | grep -v ':rollback$' | sed 's/^rmi //'; }
forced() { grep -cE '^(rmi|image rm) (.* )?(-f|--force)( |$)' "$FAKE_DIR/calls.log"; }
# Update from A (installed 0.8.0) to B (0.10.0), with older Z (0.1.0) and a third-party image
# present.
{ images_of 0.1.0 0.8.0 0.10.0; echo postgres:17.11-alpine; } > "$FAKE_DIR/images"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.10.0 --yes 2>&1)"; equal "update with image cleanup exits with status 0" 0 "$?"
equal "remove only the three images from the oldest version" "$(images_of 0.1.0)" "$(removed)"
equal "keep the new and previous versions and the third-party image" "$(images_of 0.8.0 0.10.0; echo postgres:17.11-alpine)" "$(cat "$FAKE_DIR/images")"
equal "cleanup never runs prune" 0 "$(grep -c 'prune' "$FAKE_DIR/calls.log")"
equal "avoid forcing image cleanup" 0 "$(forced)"
equal "list only the three Arcanex Voice images by name" "$(for s in $APP_SERVICES; do echo "image ls --format {{.Tag}} $(image_repo "$s")"; done)" "$(grep '^image ls' "$FAKE_DIR/calls.log")"
check "perform cleanup after removing the rollback tag" test "$(grep -n ':rollback$' "$FAKE_DIR/calls.log" | grep ':rmi ' | tail -n 1 | cut -d: -f1)" -lt "$(position "^rmi $(image_ref panel 0.1.0)")"
contains "limpeza: nomeia cada imagem removida" "$out" "$(image_ref routines 0.1.0)"
contains "state that the prior version is kept" "$out" "The image for 0.8.0 stays on disk for an offline rollback"
# If `rmi` refuses an in-use image, warn and complete the update.
images_of 0.9.0 0.10.0 0.11.0 > "$FAKE_DIR/images"; image_ref panel 0.9.0 > "$FAKE_DIR/rmi_busy"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.11.0 --yes 2>&1)"; equal "refused rmi still exits with status 0" 0 "$?"
equal "refused rmi keeps the new version" 0.11.0 "$(env_get "$E" DESKVOICE_VERSION)"
contains "warn about the named image Docker refused to remove" "$out" "the old image $(image_ref panel 0.9.0) could not be removed"
contains "failed rmi still reports a completed update" "$out" "Updated to 0.11.0"
equal "refused rmi still lets other images be removed" "$(image_ref panel 0.9.0; images_of 0.10.0 0.11.0)" "$(cat "$FAKE_DIR/images")"
lacks "refused rmi does not retry with force" "$out" "--force"
equal "refused rmi never uses force" 0 "$(forced)"
rm "$FAKE_DIR/rmi_busy"
# Skip all image removal after rolling back an update.
images_of 0.1.0 0.11.0 0.12.0 > "$FAKE_DIR/images"; images_before="$(cat "$FAKE_DIR/images")"
printf '%s\n' postgres asterisk voice routines caddy > "$FAKE_DIR/running"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.12.0 --yes 2>&1)"; equal "unhealthy version exits with an error" 1 "$?"
equal "unhealthy version removes no images" "" "$(removed)"
equal "unhealthy version leaves all images intact" "$images_before" "$(cat "$FAKE_DIR/images")"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
# Switch from a `local` build to a published release. Remove the local image and explain how to
# recover it.
env_set "$E" DESKVOICE_VERSION local; images_of local 0.13.0 > "$FAKE_DIR/images"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.13.0 --yes 2>&1)"; equal "local para publicada: zero" 0 "$?"
equal "local para publicada: remove a local" "$(images_of local)" "$(removed)"
equal "updating from local keeps the published version" "$(images_of 0.13.0)" "$(cat "$FAKE_DIR/images")"
contains "explain that returning to local requires a rebuild" "$out" "To use a local build again, run bash install/install.sh --build"
lacks "do not promise that the local build is retained" "$out" "The image for local stays on disk"
# Keep all images if the installation stays on `local` because no published ARM image is available.
env_set "$E" DESKVOICE_VERSION local; images_of local > "$FAKE_DIR/images"; touch "$FAKE_DIR/pull_fail"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.14.0 --yes 2>&1)"; equal "staying on local skips the update" 1 "$?"
equal "staying on local leaves the recorded version unchanged" local "$(env_get "$E" DESKVOICE_VERSION)"
equal "staying on local removes no images" "" "$(removed)"
equal "staying on local preserves the local image on disk" "$(images_of local)" "$(cat "$FAKE_DIR/images")"
rm "$FAKE_DIR/pull_fail" "$FAKE_DIR/images"; : > "$FAKE_DIR/calls.log"

out="$(bash "$KIT/update.sh" --yes 2>&1)"; equal "reject an update without --to or a Git repository" 1 "$?"
contains "without --to, explain how to supply a version" "$out" "--to <version>"
refuse "reject a version containing an invalid character" bash "$KIT/update.sh" --yes --to 'v1;rm -rf x'
equal "no test invokes a Git command that changes state" 0 "$(grep -cE '^git .*(checkout|fetch|reset|commit|stash)' "$FAKE_DIR/calls.log")"
finish
