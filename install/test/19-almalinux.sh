#!/usr/bin/env bash
# AlmaLinux and Rocky coverage for Docker installed but stopped (observed on an AlmaLinux VPS on
# November 12, 2026), firewalld, and SELinux. 01-validators.sh covers os_supported.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"; E="$D/.env"
export DESKVOICE_DOMAIN="" DESKVOICE_ORG_NAME="Clínica Exemplo" DESKVOICE_OWNER_NAME="Ana Exemplo" DESKVOICE_OWNER_EMAIL=ana@exemplo.com.br DESKVOICE_OWNER_PASSWORD="senha-de-teste-123"
export DESKVOICE_HEALTH_TIMEOUT=0 DESKVOICE_VERSION=0.3.0
echo 1 > "$FAKE_DIR/users_count"
printf 'asterisk|ok|PJSIP 20.20.1\n' > "$FAKE_DIR/voice_health"
printf '%s\n' 'panel|ok|respondendo' 'trunk|warn|sem linha' 'engine|warn|sem chave' > "$FAKE_DIR/panel_health"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
install() { : > "$FAKE_DIR/calls.log"; bash "$KIT/install.sh" --yes --force "$@" 2>&1; }
# The installer skips sudo when root. Run the tests as root or as a regular user.
SUDO_SHOWN="sudo "; if [ "$(id -u)" = 0 ]; then SUDO_SHOWN=""; fi
calls() { grep -c -- "$1" "$FAKE_DIR/calls.log"; }
fresh() { rm -f "$E" "$D/app.env" "$D/migrate.env" "$D/docker-compose.override.yml"; }

# When Docker is installed but stopped and systemd is available, start it and continue.
touch "$FAKE_DIR/docker_down"
out="$(install)"; equal "Docker parado: instala" 0 "$?"
equal "stopped Docker service is started once" 1 "$(calls '^systemctl enable --now docker')"
contains "report that the stopped Docker service was started" "$out" "Starting it with ${SUDO_SHOWN}systemctl enable --now docker"
lacks "do not give manual startup instructions after starting Docker" "$out" "This user cannot access Docker"
check "persist the installation after starting Docker" test -f "$E"
# When Docker is already running, leave systemd untouched.
out="$(install)"; equal "install while Docker is already running" 0 "$?"
equal "running Docker does not trigger systemctl" 0 "$(calls 'enable --now docker')"

# If Docker fails to start, report the expected message without writing anything.
fresh; touch "$FAKE_DIR/docker_down" "$FAKE_DIR/systemctl_fail"
out="$(install)"; equal "systemctl failure exits with an error" 1 "$?"
equal "systemctl failure still shows an attempt to start the service" 1 "$(calls '^systemctl enable --now docker')"
contains "report the current error message on systemctl failure" "$out" "This user cannot access Docker, or the Docker service is stopped."
contains "report the current recovery command on systemctl failure" "$out" "systemctl start docker"
refuse "systemctl failure writes nothing" test -e "$E"
rm -f "$FAKE_DIR/systemctl_fail"

# Without systemd, skip attempting to start Docker and print the expected message.
out="$(DESKVOICE_SYSTEMD_RUN_DIR="$SANDBOX/sem-systemd" install)"; equal "without systemd, exit with an error" 1 "$?"
equal "without systemd, do not call systemctl" 0 "$(calls '^systemctl ')"
contains "report the current error message when systemd is absent" "$out" "This user cannot access Docker"

# Dry run reports that it would start Docker without starting it.
out="$(install --dry-run)"; equal "dry run with Docker stopped exits with status 0" 0 "$?"
contains "dry run with Docker stopped reports the planned start" "$out" "start Docker"
equal "dry run with Docker stopped does not call systemctl" 0 "$(calls '^systemctl ')"
rm -f "$FAKE_DIR/docker_down"

# Warn that active firewalld does not filter Docker-published ports alone. Give no firewall-cmd
# recipe.
fresh; touch "$FAKE_DIR/firewalld_active"
out="$(install)"; equal "firewalld ativo: instala" 0 "$?"
contains "active firewalld produces a warning" "$out" "firewalld is active"
contains "active firewalld report explains it cannot filter Docker-published ports by itself" "$out" "Docker-published ports"
contains "active firewalld report names the ports and media range" "$out" "5060/udp and 10000-10200/udp still reach the containers"
contains "active firewalld report directs the operator to the provider firewall" "$out" "using the VPS provider firewall"
contains "active firewalld warning explains that DOCKER-USER rules disappear on restart and leave a brief gap on reload" "$out" "vanished on reboot and the port reopened briefly after firewall-cmd --reload"
contains "active firewalld report says the rule was measured on a TCP test port" "$out" "blocked a test TCP port"
contains "active firewalld report does not imply a telephony UDP test" "$out" "UDP with firewalld was not tested"
lacks "active firewalld report no longer calls the rule unproven" "$out" "unverified with firewalld"
lacks "active firewalld report does not blame a silent call on firewalld" "$out" "check firewalld first"
contains "active firewalld report points to an external verification" "$out" "test on the Phone line page"
lacks "active firewalld produces no setup recipe" "$out" "--add-port"
equal "active firewalld checks status without changing rules" "$(calls '^firewall-cmd ')" "$(calls '^firewall-cmd --state')"
rm "$FAKE_DIR/firewalld_active"
out="$(install)"; lacks "firewalld parado: nenhum aviso" "$out" "firewalld"

# Warn only when SELinux is Enforcing and Docker has SELinux support enabled.
echo Enforcing > "$FAKE_DIR/selinux_mode"; echo '[name=seccomp,profile=builtin name=selinux name=cgroupns]' > "$FAKE_DIR/docker_security"
out="$(install)"; equal "Docker with SELinux Enforcing still installs" 0 "$?"
contains "Docker with SELinux Enforcing produces a warning" "$out" "SELinux is enforcing and Docker is using it"
contains "Docker with SELinux Enforcing reports unverified support" "$out" "is unverified in this mode"
echo '[name=seccomp,profile=builtin name=cgroupns]' > "$FAKE_DIR/docker_security"
out="$(install)"; lacks "Docker without selinux-enabled gives no SELinux Enforcing warning" "$out" "SELinux"
echo Permissive > "$FAKE_DIR/selinux_mode"; echo '[name=seccomp,profile=builtin name=selinux]' > "$FAKE_DIR/docker_security"
out="$(install)"; lacks "SELinux Permissive produces no warning" "$out" "SELinux"
rm -f "$FAKE_DIR/selinux_mode" "$FAKE_DIR/docker_security"
finish
