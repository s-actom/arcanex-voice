#!/usr/bin/env bash
# agent.sh advertises the version, reads a yes/no response, runs the updater on approval, and
# returns the result. It checks installation ownership, prevents overlapping runs, and reports
# interruptions.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"; E="$D/.env"; A="$D/app.env"; S="$D/agent"
export DESKVOICE_HEALTH_TIMEOUT=0
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"; cp "$FAKE_DIR/counts_backup" "$FAKE_DIR/counts_restore"
token="$(env_get "$E" UPDATE_AGENT_TOKEN)"
agent() { bash "$KIT/agent.sh" "$@" 2>&1; }
fresh() { rm -f "$FAKE_DIR"/agent_call.* "$FAKE_DIR/agent_replies"; : > "$FAKE_DIR/calls.log"; }
said() { sed -n "${2}p" "$FAKE_DIR/agent_call.$1" 2>/dev/null; }   # said <call> <line>
calls_made() { n=0; while [ -e "$FAKE_DIR/agent_call.$((n + 1))" ]; do n=$((n + 1)); done; echo "$n"; }
updates_run() { grep -c ' pg_dump ' "$FAKE_DIR/calls.log"; }
with_versions() { printf '%s\n' "$@" > "$FAKE_DIR/git_tags"; }

# The installer generates the agent secret.
check "installer creates the agent secret" test "${#token}" = 64
( source "$KIT/_common.sh"; write_env_files "https://voz.exemplo.com.br" 203.0.113.10 voz.exemplo.com.br 10000 10200 )
equal "rerunning the installer preserves the agent secret" "$token" "$(env_get "$E" UPDATE_AGENT_TOKEN)"
lacks "keep the agent secret out of app.env used by voice and routines" "$(cat "$A")" "UPDATE_AGENT_TOKEN"
check "Compose passes the agent secret only to the panel service" test "$(grep -c 'UPDATE_AGENT_TOKEN: ' "$REPO/deploy/docker-compose.yml")" = 1
# A development installation stored the agent secret in app.env. Move it without changing its value.
env_unset "$E" UPDATE_AGENT_TOKEN; env_set "$A" UPDATE_AGENT_TOKEN "$token"
( source "$KIT/_common.sh"; ensure_agent_token ) >/dev/null
equal "move the existing agent secret from app.env to .env unchanged" "$token" "$(env_get "$E" UPDATE_AGENT_TOKEN)"
lacks "remove the migrated agent secret from app.env" "$(cat "$A")" "UPDATE_AGENT_TOKEN"
check "redact the agent secret from output" test "$(printf 'x %s y\n' "$token" | mask_secrets)" = "x *** y"

# Without an update request, advertise the version and run no updater.
fresh
out="$(agent)"; equal "no update request exits with status 0" 0 "$?"
equal "no update request contacts the panel once" 1 "$(calls_made)"
equal "send the agent secret over stdin" "$token" "$(said 1 1)"
equal "advertise the installed version" 0.1.0 "$(said 1 2)"
equal "no newer version means no target to advertise" "" "$(said 1 3)"
equal "no result is pending" "" "$(said 1 4)"
check "record the last contact time with the panel" test -s "$S/last-ok"
equal "no update request skips the updater" 0 "$(updates_run)"
lacks "keep the agent secret out of the command line" "$(cat "$FAKE_DIR/calls.log")" "$token"
check "contact the panel from inside its container outside the public entry point" grep -q 'exec -T panel node -e .*' "$FAKE_DIR/calls.log"
contains "contact the panel on its direct port" "$(cat "$FAKE_DIR/calls.log")" "http://127.0.0.1:3000/api/v1/system/agent"
refuse "no request and no failure leaves no lock" test -e "$S/lock"

# Only an affirmative response runs the updater. Treat unexpected responses as failures.
for reply in 'update=maybe' 'run=rm -rf /' 'update=true; reboot' ''; do
  fresh; echo "$reply" > "$FAKE_DIR/agent_replies"; [ -n "$reply" ] || echo ' ' > "$FAKE_DIR/agent_replies"
  out="$(agent)"; equal "reply '$reply' exits with an error" 1 "$?"
  equal "reply '$reply' does not start the updater" 0 "$(updates_run)"
done
contains "log an unexpected reply" "$(cat "$S/agent.log")" "The dashboard returned an invalid answer"

# If the directory does not own the installation, skip even the version announcement.
fresh; rm -f "$S/last-failure"; echo /other/directory/deploy > "$FAKE_DIR/project_dir"
out="$(agent)"; equal "installation owned by another directory exits with an error" 1 "$?"
equal "installation owned by another directory skips contacting the panel" 0 "$(calls_made)"
contains "explain that another directory owns the installation" "$out" "The running installation was set up from /other/directory/deploy"
contains "persist the ownership error in the log" "$(cat "$S/agent.log")" "FAIL: The running installation was set up from /other/directory/deploy"
rm "$FAKE_DIR/project_dir"
fresh; printf '%s\n' postgres asterisk voice routines caddy > "$FAKE_DIR/running"
out="$(agent)"; equal "stopped panel exits with an error" 1 "$?"
equal "stopped panel is never contacted" 0 "$(calls_made)"
contains "explain that the panel is stopped" "$out" "The dashboard is stopped"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
fresh; mv "$D/migrate.env" "$D/migrate.env.away"
out="$(agent)"; equal "directory without an installation exits with an error" 1 "$?"
equal "directory without an installation skips contacting the panel" 0 "$(calls_made)"
mv "$D/migrate.env.away" "$D/migrate.env"

# Report a communication failure on the next successful contact with the panel.
fresh; echo '!error=the dashboard returned HTTP 401 unauthenticated' > "$FAKE_DIR/agent_replies"
out="$(agent)"; equal "panel rejection exits with an error" 1 "$?"
contains "log why the panel rejected the request" "$(cat "$S/agent.log")" "Could not reach the dashboard (the dashboard returned HTTP 401 unauthenticated)"
fresh
out="$(agent)"; equal "passada seguinte: zero" 0 "$?"
check "next run reports the previous failure time" test -n "$(said 1 6)"
contains "next run reports the previous failure detail" "$(said 1 7)" "HTTP 401 unauthenticated"
fresh; agent >/dev/null
equal "delivered failure is never sent again" "" "$(said 1 6)"

# On approval, run the updater and return the result.
with_versions v0.2.0 v0.1.0
fresh; echo 'update=true' > "$FAKE_DIR/agent_replies"
out="$(agent)"; equal "healthy update after an accepted request exits with status 0" 0 "$?"
equal "update to the latest published version found by the agent" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
equal "invoke the updater once" 1 "$(updates_run)"
equal "contact the panel twice, once for the announcement and once for the result" 2 "$(calls_made)"
equal "without another version from the panel, advertise only the installed version" 0.1.0 "$(said 1 2)"
equal "advertise the target version found by the agent" 0.2.0 "$(said 1 3)"
equal "no target remains to advertise after updating" "" "$(said 2 3)"
equal "resultado: funcionou" succeeded "$(said 2 4)"
equal "result includes the version installed" 0.2.0 "$(said 2 5)"
contains "result includes updater output" "$(sed 1,7d "$FAKE_DIR/agent_call.2")" "Updated to 0.2.0"
refuse "result no longer pending after delivery" test -e "$S/pending-result"
contains "keep the complete updater output on the server" "$(cat "$S/last-update.log")" "Updated to 0.2.0"
equal "only the owner can read saved output" 600 "$(mode_of "$S/last-update.log")"
equal "result reports that complete output is available" 1 "$(said 2 18)"
refuse "remove the saved-output marker after delivery" test -e "$S/pending-result.kept"
refuse "release the lock at the end" test -e "$S/lock"
contains "log the update" "$(cat "$S/agent.log")" "Update finished: succeeded (from 0.1.0 to 0.2.0"

fresh; echo 'update=true' > "$FAKE_DIR/agent_replies"
out="$(agent)"; equal "already on the latest version exits with status 0" 0 "$?"
equal "already on the latest version reports no work needed" nothing_to_do "$(said 2 4)"
equal "already on the latest version skips backup" 0 "$(updates_run)"

# Keep the advertised target if another version is published in the meantime. The agent advertises
# 0.3.0 and uses that lookup for 10 minutes. Release 0.4.0 appears before the request, but the
# operator approved 0.3.0.
with_versions v0.3.0 v0.2.0 v0.1.0
fresh; agent >/dev/null
equal "anuncia a 0.3.0" 0.3.0 "$(said 1 3)"
printf '%s\n' v0.4.0 v0.3.0 v0.2.0 v0.1.0 > "$FAKE_DIR/git_tags_after_fetch"
fresh; echo 'update=true' > "$FAKE_DIR/agent_replies"
out="$(agent)"; equal "finish the agent run when a new version appears mid-update" 0 "$?"
equal "advertise the same version the panel displayed" 0.3.0 "$(said 1 3)"
equal "apply the advertised version instead of switching to the newest one" 0.3.0 "$(env_get "$E" DESKVOICE_VERSION)"
equal "result names the target version" 0.3.0 "$(said 2 5)"
rm -f "$S/last-fetch"; fresh; agent >/dev/null
equal "next check advertises the newly published version" 0.4.0 "$(said 1 3)"
env_set "$E" DESKVOICE_VERSION 0.2.0; with_versions v0.3.0 v0.2.0 v0.1.0; rm -f "$S/last-fetch"
touch "$FAKE_DIR/git_fetch_fail"; fresh; agent >/dev/null
equal "offline release check uses tags already in the clone" 0.3.0 "$(said 1 3)"
contains "log the offline release check" "$(cat "$S/agent.log")" "Could not fetch releases with git fetch"
rm "$FAKE_DIR/git_fetch_fail"

# A panel that does not respond cannot hold the agent run indefinitely.
touch "$FAKE_DIR/agent_hang"; fresh; started=$SECONDS
out="$(DESKVOICE_AGENT_DEADLINE=2 bash "$KIT/agent.sh" 2>&1)"; equal "hanging panel exits with an error" 1 "$?"
check "stop waiting after the deadline if the panel hangs" test "$((SECONDS - started))" -lt 30
contains "log a hanging panel as a communication failure" "$(cat "$S/agent.log")" "the dashboard did not respond within 2s"
contains "report a hanging panel on the next successful contact" "$(sed -n 2p "$S/last-failure")" "did not respond within 2s"
refuse "release the lock after a hanging panel" test -e "$S/lock"
equal "a hanging panel prevents running the updater" 0 "$(updates_run)"
rm "$FAKE_DIR/agent_hang"; fresh; agent >/dev/null

# Report rollback and its reason while redacting the secret.
with_versions v0.3.0 v0.2.0 v0.1.0
echo "denied: token=$token e a senha $(env_get "$E" POSTGRES_PASSWORD)" > "$FAKE_DIR/pull_fail"
fresh; echo 'update=true' > "$FAKE_DIR/agent_replies"
out="$(agent)"; equal "failed image pull still ends the agent run" 0 "$?"
equal "failed image pull preserves the installed version" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
equal "failed image pull reports no update applied while the system stayed up" rolled_back "$(said 2 4)"
detail="$(sed 1,7d "$FAKE_DIR/agent_call.2")"
contains "failed image pull explains why" "$detail" "Could not pull the images for version 0.3.0"
lacks "keep the agent secret out of the result" "$detail" "$token"
lacks "keep the database password out of the result" "$detail" "$(env_get "$E" POSTGRES_PASSWORD)"
kept="$(cat "$S/last-update.log")"
contains "saved output explains why the update failed" "$kept" "Could not pull the images for version 0.3.0"
lacks "keep the agent secret out of saved output" "$kept" "$token"
lacks "keep the database password out of saved output" "$kept" "$(env_get "$E" POSTGRES_PASSWORD)"
# After four updates, keep only the latest three. The most recent has no suffix.
contains "a anterior vai para .1" "$(cat "$S/last-update.log.1")" "Updated to 0.3.0"
contains "rotate the previous output to .2" "$(cat "$S/last-update.log.2")" "No release newer than 0.2.0 is available for this server"
refuse "keep no more than three outputs" test -e "$S/last-update.log.3"
equal "only the owner can read .1" 600 "$(mode_of "$S/last-update.log.1")"
equal "only the owner can read .2" 600 "$(mode_of "$S/last-update.log.2")"
rm "$FAKE_DIR/pull_fail"

echo 1 > "$FAKE_DIR/migrate_exit"
fresh; echo 'update=true' > "$FAKE_DIR/agent_replies"
out="$(agent)"
equal "roll back after a migration failure when the previous version responds" rolled_back "$(said 2 4)"
contains "migration failure reports the rollback version" "$(sed 1,7d "$FAKE_DIR/agent_call.2")" "rolled back to version"
echo 0 > "$FAKE_DIR/migrate_exit"

# An unresponsive rollback is a failure and must not be reported as successful.
echo 1 > "$FAKE_DIR/pg_isready_exit"
fresh; echo 'update=true' > "$FAKE_DIR/agent_replies"
out="$(agent)"
equal "unresponsive rollback is a failure" failed "$(said 2 4)"
contains "unresponsive rollback reports where the data remains" "$(sed 1,7d "$FAKE_DIR/agent_call.2")" "Your data is in the backup"
echo 0 > "$FAKE_DIR/pg_isready_exit"

# Save an undelivered result for the next run.
echo 1 > "$FAKE_DIR/migrate_exit"
fresh; printf '%s\n' 'update=true' '!error=o painel respondeu HTTP 502 ' > "$FAKE_DIR/agent_replies"
out="$(agent)"; equal "panel down at result delivery exits with an error" 1 "$?"
check "keep the result while the panel is down" test -f "$S/pending-result"
equal "save the output with the result when the panel is down" rolled_back "$(sed -n 1p "$S/pending-result")"
fresh
out="$(agent)"; equal "passada seguinte: entrega" 0 "$?"
equal "next run sends the saved result" rolled_back "$(said 1 4)"
refuse "remove a pending result after delivery" test -e "$S/pending-result"
echo 0 > "$FAKE_DIR/migrate_exit"

# Report an update interrupted midway. This fixture uses a copy of the kit with an updater that
# terminates the agent during the update.
K="$SANDBOX/kit"; mkdir -p "$K"; cp "$KIT"/*.sh "$KIT"/deskvoice-agent.* "$K/"
# shellcheck disable=SC2016  # Leave $(cat ...) for the generated script to expand.
killer() { printf '#!/usr/bin/env bash\necho "Starting the update"\nkill -%s "$(cat "%s/lock/pid")"\nsleep 1\n' "$1" "$S" > "$K/update.sh"; }
killer TERM
fresh; echo 'update=true' > "$FAKE_DIR/agent_replies"
out="$(bash "$K/agent.sh" 2>&1)"; equal "TERM exits with the signal status" 143 "$?"
equal "TERM still triggers a second contact with the panel" 2 "$(calls_made)"
equal "TERM reports failure" failed "$(said 2 4)"
contains "TERM reports an interruption during the update" "$(sed 1,7d "$FAKE_DIR/agent_call.2")" "The agent stopped before the update completed"
equal "TERM does not claim nonexistent output was saved" "" "$(said 2 18)"
refuse "TERM releases the lock" test -e "$S/lock"

# If the agent is killed before it can react or the host reboots, the next run reports the failure.
killer KILL
fresh; echo 'update=true' > "$FAKE_DIR/agent_replies"
bash -c 'bash "$1" >/dev/null 2>&1' _ "$K/agent.sh" 2>/dev/null   # Keep Bash’s "Killed" diagnostic out of the captured output.
equal "KILL leaves only the initial announcement sent" 1 "$(calls_made)"
check "KILL leaves the lock behind" test -d "$S/lock"
fresh
out="$(agent)"; equal "next run after KILL recovers the stale lock and finishes" 0 "$?"
equal "next run after KILL reports failure" failed "$(said 1 4)"
contains "next run after KILL reports an interrupted update" "$(sed 1,7d "$FAKE_DIR/agent_call.1")" "The agent stopped before the update completed"
equal "next run after KILL does not claim nonexistent output was saved" "" "$(said 1 18)"

# Agent runs do not overlap.
fresh; mkdir -p "$S/lock"; echo $$ > "$S/lock/pid"   # The test process is alive, so the lock is valid.
out="$(agent)"; equal "concurrent run exits without work" 0 "$?"
equal "concurrent run skips contacting the panel" 0 "$(calls_made)"
check "concurrent run keeps the other process’s lock" test -d "$S/lock"
rm -rf "$S/lock"

# Bound the size of the agent log.
head -c 600000 /dev/zero | tr '\0' 'x' > "$S/agent.log"
fresh; echo '!error=fora' > "$FAKE_DIR/agent_replies"; agent >/dev/null
check "registro grande vira agent.log.1" test -f "$S/agent.log.1"
check "new log starts below the size cap" test "$(wc -c < "$S/agent.log")" -lt 1000
fresh; agent >/dev/null

# ── O agendamento ──
units="$DESKVOICE_SYSTEMD_DIR"
rm -f "$units"/deskvoice-agent.* "$FAKE_DIR/timer_enabled"; : > "$FAKE_DIR/calls.log"
out="$(agent --install --dry-run)"; equal "schedule dry run exits with status 0" 0 "$?"
contains "schedule dry run explains the planned action" "$out" "would: write $units/deskvoice-agent.service"
refuse "schedule dry run writes nothing" test -e "$units/deskvoice-agent.service"
equal "schedule dry run skips systemd" 0 "$(grep -c '^systemctl ' "$FAKE_DIR/calls.log")"

out="$(agent --install)"; equal "agendar: zero" 0 "$?"
unit="$(cat "$units/deskvoice-agent.service")"
contains "unit runs the agent from this directory" "$unit" "ExecStart=/usr/bin/env bash $REPO/install/agent.sh"
contains "unit runs as the directory owner" "$unit" "User=$(owner_of "$REPO")"
# shellcheck disable=SC2016  # Match the literal text.
lacks "replace all template variables" "$unit" '${'
contains "o timer passa a cada minuto" "$(cat "$units/deskvoice-agent.timer")" "OnUnitActiveSec=1min"
contains "timer first runs one minute after activation" "$(cat "$units/deskvoice-agent.timer")" "OnActiveSec=1min"
# Wall-clock time can jump at boot on a system with hardware clock set to local time. Elapsed time
# is unaffected.
lacks "timer is independent of wall-clock time" "$(cat "$units/deskvoice-agent.timer")" "OnCalendar="
contains "timer adds a small randomized delay" "$(cat "$units/deskvoice-agent.timer")" "RandomizedDelaySec=15s"
equal "liga o timer" 1 "$(grep -c '^systemctl enable --now deskvoice-agent.timer' "$FAKE_DIR/calls.log")"
equal "reload systemd once" 1 "$(grep -c '^systemctl daemon-reload' "$FAKE_DIR/calls.log")"
out="$(agent --install)"; equal "rescheduling exits with status 0" 0 "$?"
equal "unchanged schedule skips reloading on rerun" 1 "$(grep -c '^systemctl daemon-reload' "$FAKE_DIR/calls.log")"
equal "rescheduling does not restart an enabled timer" 1 "$(grep -c '^systemctl enable' "$FAKE_DIR/calls.log")"

# If neither direct permission nor non-interactive sudo is available, show the command and continue.
rm -f "$units"/deskvoice-agent.*; chmod 555 "$units"; touch "$FAKE_DIR/sudo_fail"
out="$(agent --install)"; equal "permission error does not fail the caller" 0 "$?"
contains "permission error gives a command to try" "$out" "sudo bash $KIT/agent.sh --install"
check "permission error tries non-interactive sudo" grep -q '^sudo -n install ' "$FAKE_DIR/calls.log"
chmod 755 "$units"; rm "$FAKE_DIR/sudo_fail"

# The health check reports whether the agent is scheduled and when it last contacted the panel.
health() { NO_COLOR=1 bash "$KIT/healthcheck.sh" 2>&1 | grep 'Update agent'; }
agent --install >/dev/null; fresh; agent >/dev/null
line="$(health)"
contains "health reports that the agent is scheduled and communicating" "$line" "ok     Update agent"
contains "health reports the last contact time" "$line" "Last dashboard contact: $(cat "$S/last-ok")"
touch -t 202001010000 "$S/last-ok"
contains "health warns that a scheduled agent is silent and reports since when" "$(health | tr -s ' ')" "warn Update agent Scheduled (systemd timer), but it has not reached the dashboard since"
rm -f "$units"/deskvoice-agent.*
contains "health warns when the agent is not scheduled and gives the command" "$(health)" "sudo bash install/agent.sh --install"
NO_COLOR=1 bash "$KIT/healthcheck.sh" >/dev/null 2>&1; equal "agent down produces no health failure" 0 "$?"
check "health excludes the update agent from essential checks" test -z "$(NO_COLOR=1 bash "$KIT/healthcheck.sh" --essential 2>&1 | grep 'Update agent')"

# Without systemd, install a cron entry. Warn if neither scheduler exists.
rmdir "$DESKVOICE_SYSTEMD_RUN_DIR"; mkdir -p "$DESKVOICE_CRON_DIR"
out="$(agent --install)"; equal "without systemd, exit with status 0" 0 "$?"
cron="$(cat "$DESKVOICE_CRON_DIR/deskvoice-agent")"
contains "without systemd, cron runs the agent every minute" "$cron" "* * * * * $(owner_of "$REPO") bash $KIT/agent.sh --jitter"
refuse "without systemd, write no service unit" test -e "$units/deskvoice-agent.service"
rm -rf "$DESKVOICE_CRON_DIR"
out="$(agent --install)"; equal "without systemd or cron, exit with status 0" 0 "$?"
contains "without systemd or cron, report that the panel will show the agent as not installed" "$out" "update agent as not installed"
refuse "reject an unknown option" bash "$KIT/agent.sh" --run 'rm -rf /'
finish
