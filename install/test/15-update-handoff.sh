#!/usr/bin/env bash
# The installed updater selects a target, backs up the database, and checks out the new code. The
# target release’s update.sh takes over. The test starts from a copy of the previous kit, which the
# Git stub replaces with the new release.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR
E="$DESKVOICE_DEPLOY_DIR/.env"
export DESKVOICE_HEALTH_TIMEOUT=0
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"; cp "$FAKE_DIR/counts_backup" "$FAKE_DIR/counts_restore"
calls() { grep -c -- "$1" "$FAKE_DIR/calls.log"; }

# The installation contains a marked copy of the previous kit so tests can identify which updater
# ran.
WORK="$SANDBOX/repo"; mkdir -p "$WORK/install"
cp "$KIT"/*.sh "$KIT"/deskvoice-agent.* "$WORK/install/"
mark() { sed "s/^ok \"Updated to /echo \"$1\"; ok \"Updated to /" "$KIT/update.sh"; }   # mark <marker> prints update.sh with the marker inserted.
mark UPDATER-FROM-0.1.0 > "$WORK/install/update.sh"
check "add the marker to the updater" grep -q UPDATER-FROM-0.1.0 "$WORK/install/update.sh"
export FAKE_GIT_WORKTREE="$WORK"
# The Git stub checks out only the files that change between the two releases.
version_tree() { mkdir -p "$FAKE_DIR/git_checkout/$1/install"; }
version_tree main
# Before each update, what the Git stub calls main is the installed release.
update() { cp "$WORK/install/update.sh" "$FAKE_DIR/git_checkout/main/install/update.sh"; : > "$FAKE_DIR/calls.log"; bash "$WORK/install/update.sh" --yes "$@" 2>&1; }

# Case 1: the target has a new step, and its own updater runs it.
printf '%s\n' v0.2.0 v0.1.0 > "$FAKE_DIR/git_tags"
version_tree v0.2.0
# shellcheck disable=SC2016  # Leave $DEPLOY_DIR for the generated script to expand.
mark UPDATER-FROM-0.2.0 | sed 's/^install_agent_schedule$/install_agent_schedule; touch "$DEPLOY_DIR\/step-added-in-0.2.0"/' > "$FAKE_DIR/git_checkout/v0.2.0/install/update.sh"
out="$(update)"; equal "update that hands off to a new updater exits with status 0" 0 "$?"
equal "save the new version" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
contains "the target version’s updater finishes the update" "$out" "UPDATER-FROM-0.2.0"
lacks "previous updater stops after switching the code" "$out" "UPDATER-FROM-0.1.0"
check "the target-only step runs" test -e "$DESKVOICE_DEPLOY_DIR/step-added-in-0.2.0"
equal "create one backup before the handoff" 1 "$(calls ' pg_dump ')"
check "backup precedes the code switch" test "$(grep -n ' pg_dump ' "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1)" -lt "$(grep -n '^git .* checkout ' "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1)"
equal "run migrations once" 1 "$(calls 'run --rm migrate')"
contains "both updater stages produce a single output stream" "$out" "Current: 0.1.0"
contains "report that the target updater took over" "$out" "The updater from version 0.2.0 took over the update from 0.1.0."

# Case 2: if the target updater cannot load, leave the installation untouched and restore the
# checkout.
printf '%s\n' v0.3.0 v0.2.0 v0.1.0 > "$FAKE_DIR/git_tags"
version_tree v0.3.0; printf '# DESKVOICE_UPDATE_FROM\nmain() {\nif then\n' > "$FAKE_DIR/git_checkout/v0.3.0/install/update.sh"
out="$(update)"; equal "broken target updater exits with an error" 1 "$?"
equal "broken updater preserves the installed version" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
contains "broken updater reports that nothing changed" "$out" "No changes were made. The installation remains on version 0.2.0"
equal "atualizador quebrado: nenhuma imagem baixada" 0 "$(calls ' pull -q panel')"
equal "atualizador quebrado: nenhuma migration" 0 "$(calls 'run --rm migrate')"
equal "broken updater stops no services" 0 "$(calls ' stop panel')"
check "broken updater restores the prior checkout" grep -q UPDATER-FROM-0.2.0 "$WORK/install/update.sh"

# Case 3: if the new version is unhealthy, the target updater rolls it back using the supplied
# state.
mark UPDATER-FROM-0.3.0 > "$FAKE_DIR/git_checkout/v0.3.0/install/update.sh"
echo 1 > "$FAKE_DIR/migrate_exit"
out="$(update)"; equal "target version migration failure exits with an error" 1 "$?"
equal "migration failure rolls back to the prior version" 0.2.0 "$(env_get "$E" DESKVOICE_VERSION)"
contains "migration failure reports that the update was reverted" "$out" "rolled back to version 0.2.0"
equal "migration failure restores the database backup made by the prior version" 1 "$(calls 'alter database deskvoice_restore rename to deskvoice')"
check "migration failure restores the prior checkout" test "$(grep -c '^git .* checkout --quiet main' "$FAKE_DIR/calls.log")" -ge 1
check "migration failure restores the previous updater on disk" grep -q UPDATER-FROM-0.2.0 "$WORK/install/update.sh"
echo 0 > "$FAKE_DIR/migrate_exit"

# Case 4: a target predating handoff continues with the already loaded updater as before.
version_tree v0.1.0; printf '#!/usr/bin/env bash\necho SHOULD-NOT-RUN\nexit 1\n' > "$FAKE_DIR/git_checkout/v0.1.0/install/update.sh"
out="$(update --to 0.1.0)"; equal "target without handoff support exits with status 0" 0 "$?"
lacks "target without handoff support never runs its updater" "$out" "SHOULD-NOT-RUN"
contains "previous updater finishes when the target has no handoff support" "$out" "UPDATER-FROM-0.2.0"
equal "target without handoff support still saves the version" 0.1.0 "$(env_get "$E" DESKVOICE_VERSION)"

# Case 5: --resume is internal and rejects invocations without the previous updater’s handoff state.
cp "$KIT/update.sh" "$WORK/install/update.sh"
out="$(bash "$WORK/install/update.sh" --resume --to 0.9.0 --yes 2>&1)"; equal "reject standalone --resume" 1 "$?"
contains "standalone --resume explains that it is for internal updater use" "$out" "internal updater use"
equal "standalone --resume leaves the version untouched" 0.1.0 "$(env_get "$E" DESKVOICE_VERSION)"

# Case 6: the target updater loads but requires something the previous updater did not supply. The
# code stays on the new version and the old images keep running. Nothing else changes. The agent
# reports that the update was not applied and gives the reason. The next run uses the new updater
# and converges.
S="$DESKVOICE_DEPLOY_DIR/agent"
said() { sed -n "${2}p" "$FAKE_DIR/agent_call.$1" 2>/dev/null; }
agent_pass() { rm -f "$FAKE_DIR"/agent_call.*; echo 'update=true' > "$FAKE_DIR/agent_replies"; cp "$WORK/install/update.sh" "$FAKE_DIR/git_checkout/main/install/update.sh"; : > "$FAKE_DIR/calls.log"; bash "$WORK/install/agent.sh" 2>&1; }
printf '%s\n' v0.5.0 v0.3.0 v0.2.0 v0.1.0 > "$FAKE_DIR/git_tags"
version_tree v0.5.0
# shellcheck disable=SC2016  # Leave variables for the generated script to expand.
sed -e 's/^  { \[ -n "\$current" \] \&\& /  { [ -n "${DESKVOICE_UPDATE_EXTRA:-}" ] \&\& [ -n "$current" ] \&\& /' \
    -e 's/^      export DESKVOICE_UPDATE_FROM=/      export DESKVOICE_UPDATE_EXTRA=1 DESKVOICE_UPDATE_FROM=/' "$KIT/update.sh" > "$FAKE_DIR/git_checkout/v0.5.0/install/update.sh"
check "future updater requires a new continuation input" grep -q 'DESKVOICE_UPDATE_EXTRA:-' "$FAKE_DIR/git_checkout/v0.5.0/install/update.sh"
check "future updater supplies the new input when it hands off" grep -q 'export DESKVOICE_UPDATE_EXTRA=1' "$FAKE_DIR/git_checkout/v0.5.0/install/update.sh"
out="$(agent_pass)"; equal "rejected continuation ends the agent run" 0 "$?"
equal "rejected continuation preserves the recorded version" 0.1.0 "$(env_get "$E" DESKVOICE_VERSION)"
equal "rejected continuation pulls no images" 0 "$(calls ' pull -q panel')"
equal "rejected continuation applies no migrations" 0 "$(calls 'run --rm migrate')"
equal "rejected continuation stops no services" 0 "$(calls ' stop panel')"
check "rejected continuation leaves the new checkout but keeps running old images" grep -q 'DESKVOICE_UPDATE_EXTRA' "$WORK/install/update.sh"
check "the agent reports a rejected continuation" test -e "$FAKE_DIR/agent_call.2"
equal "rejected continuation reports no update while the system stays up" rolled_back "$(said 2 4)"
contains "rejected continuation report includes the reason" "$(sed 1,7d "$FAKE_DIR/agent_call.2")" "internal updater use"
contains "rejected continuation is logged by the agent" "$(cat "$S/agent.log")" "Update finished: rolled_back (from 0.1.0 to 0.1.0"
refuse "rejected continuation leaves no pending result or lock" test -e "$S/pending-result" -o -e "$S/lock"
# On the next run, the updater on disk is the new one and can provide its own required input.
out="$(agent_pass)"; equal "rodada seguinte: a passada termina" 0 "$?"
equal "next run converges to the new version" 0.5.0 "$(env_get "$E" DESKVOICE_VERSION)"
equal "next run reports success" succeeded "$(said 2 4)"
equal "next run performs one backup and one migration" "1 1" "$(calls ' pg_dump ') $(calls 'run --rm migrate')"

# Case 7: the target updater handles old image cleanup the first time that release is installed,
# even when upgrading from a version that did not implement cleanup.
images_of() { local v s; for v in "$@"; do for s in $APP_SERVICES; do image_ref "$s" "$v"; done; done; }
grep -v '^remove_old_images ' "$KIT/update.sh" > "$WORK/install/update.sh"
refuse "installed updater does not implement image cleanup" grep -q '^remove_old_images ' "$WORK/install/update.sh"
printf '%s\n' v0.6.0 v0.5.0 v0.3.0 v0.2.0 v0.1.0 > "$FAKE_DIR/git_tags"
version_tree v0.6.0; cp "$KIT/update.sh" "$FAKE_DIR/git_checkout/v0.6.0/install/update.sh"
images_of 0.1.0 0.5.0 0.6.0 > "$FAKE_DIR/images"
out="$(update)"; equal "cleanup after updater handoff exits with status 0" 0 "$?"
equal "update handoff reaches the target version with cleanup" 0.6.0 "$(env_get "$E" DESKVOICE_VERSION)"
equal "the target updater removes the oldest version after handoff" "$(images_of 0.5.0 0.6.0)" "$(cat "$FAKE_DIR/images")"
finish
