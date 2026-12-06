#!/usr/bin/env bash
# Compose has a fixed project name, so a second clone shares the same containers. Installation
# scripts that modify state must check directory ownership and stop if another directory owns the
# installation.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"
export DESKVOICE_HEALTH_TIMEOUT=0 DESKVOICE_DOMAIN="" DESKVOICE_ORG_NAME="Clínica Exemplo" DESKVOICE_OWNER_NAME="Ana Exemplo"
export DESKVOICE_OWNER_EMAIL=ana@exemplo.com.br DESKVOICE_OWNER_PASSWORD="senha-de-teste-123"
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"; cp "$FAKE_DIR/counts_backup" "$FAKE_DIR/counts_restore"
snapshot() { (cd "$SANDBOX" && find deploy backups -type f 2>/dev/null | sort | while read -r f; do echo "$f $(cksum < "$f")"; done); }
# Collect every Docker call except the installation ownership query.
other_calls() { grep -vc 'ps -a --filter label=com.docker.compose.project=deskvoice' "$FAKE_DIR/calls.log"; }

# Create a backup from the owning directory so the restore path has a valid backup to use.
bash "$KIT/backup.sh" >/dev/null 2>&1; equal "backup runs from the owner directory" 0 "$?"

# Another existing directory owns this installation.
OUTRA="$SANDBOX/outra/pasta"; mkdir -p "$OUTRA/deploy"
echo "$OUTRA/deploy" > "$FAKE_DIR/project_dir"
before="$(snapshot)"
for cmd in "install.sh --yes --force" "install.sh --dry-run --yes --force" "update.sh --to 0.9.0 --yes" "restore.sh --yes latest" "backup.sh" "healthcheck.sh"; do
  script="${cmd%% *}"; : > "$FAKE_DIR/calls.log"
  # shellcheck disable=SC2086  # Expand the command and its options as separate words.
  out="$(bash "$KIT"/$cmd 2>&1)"; equal "$cmd from another directory exits with an error" 1 "$?"
  contains "$cmd from another directory identifies the owner directory" "$out" "managed from another directory ($OUTRA/deploy)"
  contains "$cmd from another directory gives the command to run from the owner directory" "$out" "cd $OUTRA && bash install/$script"
  equal "$cmd from another directory makes no other Docker requests" 0 "$(other_calls)"
  equal "$cmd from another directory writes or removes no files" "$before" "$(snapshot)"
done
equal "commands in another directory preserve the recorded version" 0.1.0 "$(env_get "$D/.env" DESKVOICE_VERSION)"

# A stopped container still carries the ownership label.
: > "$FAKE_DIR/running"
out="$(bash "$KIT/install.sh" --yes --force 2>&1)"; equal "installer also stops when another directory owns a stopped installation" 1 "$?"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"

# A second clone without environment files directs the operator to the owner directory rather than
# installing.
mkdir -p "$SANDBOX/segundo/deploy"; cp "$D/docker-compose.yml" "$D/images.env" "$SANDBOX/segundo/deploy/"
out="$(DESKVOICE_DEPLOY_DIR="$SANDBOX/segundo/deploy" bash "$KIT/update.sh" --to 0.9.0 --yes 2>&1)"; equal "second clone without an installation stops" 1 "$?"
contains "second clone without an installation points to the owner directory" "$out" "cd $OUTRA && bash install/update.sh"
lacks "second clone without an installation does not suggest installing here" "$out" "is not installed here, or the installation did not finish"

# Reject adoption while the owner directory still exists. This tests the command-line option, while
# later cases use the environment variable.
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/install.sh" --adopt --yes --force 2>&1)"; equal "reject adoption while the owner directory still exists" 1 "$?"
contains "adoption reports that the owner directory exists" "$out" "is managed from $OUTRA/deploy, which still exists"
contains "adoption with an existing owner directory directs the operator there" "$out" "cd $OUTRA && bash install/install.sh"
equal "adoption with an existing owner directory removes no containers" 0 "$(grep -c ' down ' "$FAKE_DIR/calls.log")"
equal "adoption with an existing owner directory writes or removes no files" "$before" "$(snapshot)"

# The owner directory no longer exists because it moved or belonged to another user.
GONE="$SANDBOX/apagada/deploy"; echo "$GONE" > "$FAKE_DIR/project_dir"
for cmd in "backup.sh" "healthcheck.sh" "install.sh --yes --force"; do
  # shellcheck disable=SC2086  # Expand the command and its options as separate words.
  out="$(bash "$KIT"/$cmd 2>&1)"; equal "$cmd with a missing owner directory and no adoption option stops" 1 "$?"
  contains "$cmd reports that the owner directory no longer exists" "$out" "$GONE, which no longer exists"
  contains "$cmd explains how to adopt when the owner directory is missing" "$out" "DESKVOICE_ADOPT=yes bash $KIT/install.sh"
  lacks "$cmd does not direct the operator to a missing owner directory" "$out" "cd $SANDBOX/apagada"
done

# Simulate moving the checkout without its environment files. Specify the version and stop the old
# installation so port 5060 is free. Otherwise, a later version or port error could conceal a missed
# ownership check. A stopped installation could let an unchecked installer generate new secrets and
# start the old database volume.
N="$SANDBOX/novo/deploy"; mkdir -p "$N"
cp -R "$D/asterisk" "$N/"; rm -rf "$N/asterisk/generated"; cp "$D/docker-compose.yml" "$D/images.env" "$D/Caddyfile" "$N/"
adopt() { DESKVOICE_DEPLOY_DIR="$N" DESKVOICE_ADOPT=yes DESKVOICE_VERSION=0.1.0 bash "$KIT/install.sh" --yes --force 2>&1; }
: > "$FAKE_DIR/calls.log"; cp "$FAKE_DIR/ss_udp" "$FAKE_DIR/ss_udp.antes"; : > "$FAKE_DIR/ss_udp"
out="$(adopt)"; equal "adoption without environment files stops" 1 "$?"
contains "adoption without environment files points to the old directory" "$out" "requires the original configuration from $GONE"
equal "adoption without environment files writes no new secrets" "" "$(ls -A "$N"/.env "$N"/app.env "$N"/migrate.env 2>/dev/null)"
equal "adoption without environment files removes no containers" 0 "$(grep -c ' down ' "$FAKE_DIR/calls.log")"
mv "$FAKE_DIR/ss_udp.antes" "$FAKE_DIR/ss_udp"

# Copy all three environment files from the original directory before adoption.
cp -p "$D/.env" "$D/app.env" "$D/migrate.env" "$N/"
secrets_before="$(cat "$N/.env" "$N/app.env" "$N/migrate.env" | grep -E 'PASSWORD|SECRET|TOKEN' | cksum)"
echo 1 > "$FAKE_DIR/users_count"; : > "$FAKE_DIR/calls.log"
# The old directory installed a DOCKER-USER service whose ExecStart points at a missing script.
# Adoption without DESKVOICE_DOCKER_USER_DROP rewrites the service for this directory and keeps its
# ports.
DU_UNIT="$DESKVOICE_SYSTEMD_DIR/deskvoice-docker-user.service"
printf 'ExecStart=/usr/bin/env bash %s/install/docker-user.sh apply 5060/udp\n' "$(dirname "$GONE")" > "$DU_UNIT"
out="$(unset DESKVOICE_DOCKER_USER_DROP; adopt)"; equal "adoption with environment files finishes successfully" 0 "$?"
equal "adoption points the DOCKER-USER service here and preserves its ports" \
  "ExecStart=/usr/bin/env bash $KIT/docker-user.sh apply 5060/udp" "$(grep '^ExecStart=' "$DU_UNIT")"
contains "adoption names the previous directory" "$out" "originally created from $GONE"
equal "adoption keeps the secrets from the old directory" "$secrets_before" "$(cat "$N/.env" "$N/app.env" "$N/migrate.env" | grep -E 'PASSWORD|SECRET|TOKEN' | cksum)"
equal "adoption removes the old containers once" 1 "$(grep -c ' down --remove-orphans' "$FAKE_DIR/calls.log")"
equal "adoption deletes no volumes" 0 "$(grep -cE ' volume rm| down .*(-v|--volumes)' "$FAKE_DIR/calls.log")"
# Volumes use the fixed Compose project name, not the directory name. Do not change the project
# name.
equal "adoption keeps the fixed project name" 1 "$(grep -cx 'name: deskvoice' "$N/docker-compose.yml")"
# Filter the Docker calls. Ignore iptables -p, which specifies the DOCKER-USER rule’s protocol.
equal "adoption never changes the Compose project name" 0 "$(grep -vE '^(iptables|sudo) ' "$FAKE_DIR/calls.log" | grep -cE ' -p | --project-name')"
first_down="$(grep -n ' down ' "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1)"
first_up="$(grep -n ' up -d' "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1)"
check "adoption removes the old containers before starting new ones here" test "${first_down:-0}" -gt 0 -a "${first_down:-0}" -lt "${first_up:-0}"
check "adoption starts Compose from the new directory" grep -q -- "-f $N/docker-compose.yml .*up -d" "$FAKE_DIR/calls.log"
equal "adoption does not create another owner" 0 "$(grep -c 'create-owner' "$FAKE_DIR/calls.log")"
# After adoption, the new directory owns the installation and the other kit commands run from it.
DESKVOICE_DEPLOY_DIR="$N" bash "$KIT/healthcheck.sh" >/dev/null 2>&1; equal "after adoption, the health check runs from the new directory" 0 "$?"
out="$(DESKVOICE_DEPLOY_DIR="$N" DESKVOICE_ADOPT=yes bash "$KIT/install.sh" --yes --force 2>&1)"; equal "refuse another adoption when this directory already owns the installation" 1 "$?"
contains "repeated adoption explains how to rerun without the option" "$out" "Run without DESKVOICE_ADOPT"

# A symlink to the owning directory resolves to the same installation, so commands proceed.
ln -s "$D" "$SANDBOX/atalho"; echo "$SANDBOX/atalho" > "$FAKE_DIR/project_dir"
bash "$KIT/backup.sh" >/dev/null 2>&1; equal "backup works through a symlink to the same directory" 0 "$?"
bash "$KIT/healthcheck.sh" >/dev/null 2>&1; equal "health check works through a symlink to the same directory" 0 "$?"

# With no Arcanex Voice container on the host, proceed with a fresh installation.
rm -f "$FAKE_DIR/project_dir"; : > "$FAKE_DIR/running"; rm -f "$D/.env" "$D/app.env" "$D/migrate.env"
out="$(bash "$KIT/install.sh" --dry-run --yes --force 2>&1)"; equal "fresh installation dry run reaches completion" 0 "$?"
lacks "fresh installation has no ownership rejection" "$out" "managed from another directory"
finish
