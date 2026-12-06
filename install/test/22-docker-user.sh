#!/usr/bin/env bash
# DOCKER-USER rule (issue #142): restore rules after boot, which clears the chain, and after a
# Docker restart if Docker clears it (29.9.3 did not). Reloading firewalld keeps rules (measured
# November 15, 2026), so the reload case checks that a subsequent apply does not duplicate them. The
# iptables and systemctl stubs never touch the host firewall or systemd.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
source "$KIT/_common.sh"; set +e; trap - ERR
UNIT="$DESKVOICE_SYSTEMD_DIR/deskvoice-docker-user.service"
STATE="$FAKE_DIR/iptables_DOCKER-USER"
# Each port needs a rule for each Docker bridge family: docker0 and the Compose br-* networks.
rules() { if [ -f "$STATE" ]; then grep -c -- '--ctorigdstport' "$STATE" || true; else echo 0; fi; }
calls() { grep -c -- "$1" "$FAKE_DIR/calls.log"; }
tool() { bash "$KIT/docker-user.sh" "$@" 2>&1; }
# Evaluate how the chain handles a packet using the rules it contains. The iptables stub stores text
# only. Handle the subset written by the installer and reject other syntax. Usage: drops <input
# interface> <output interface> <bridged input: sim|nao> <protocol> <original destination port>.
iface_is() { case "$2" in "${1%+}"*) [ "${1%+}" != "$1" ] || [ "$1" = "$2" ] ;; *) return 1 ;; esac; }
drops() {
  local in="$1" out="$2" bridged="$3" proto="$4" port="$5" line neg hit t
  [ -f "$STATE" ] || return 1
  while IFS= read -r line; do
    # shellcheck disable=SC2086  # Split the rule into words. set -f prevents glob expansion.
    set -f; set -- $line; set +f
    neg=0; hit=1
    while [ $# -gt 0 ]; do
      t=1
      case "$1" in
        '!') neg=1; shift; continue ;;
        -i) iface_is "$2" "$in" || t=0; shift ;;
        -o) iface_is "$2" "$out" || t=0; shift ;;
        -p) [ "$2" = "$proto" ] || t=0; shift ;;
        --physdev-is-bridged) [ "$bridged" = sim ] || t=0 ;;
        --ctorigdstport) [ "$port" -ge "${2%:*}" ] && [ "$port" -le "${2#*:}" ] || t=0; shift ;;
        --ctdir) [ "$2" = ORIGINAL ] || t=0; shift ;;
        -m|-j) shift ;;
        *) echo "drops: unsupported argument '$1'" >&2; return 2 ;;
      esac
      if [ "$neg" = 1 ]; then t=$((1 - t)); neg=0; fi
      [ "$t" = 1 ] || hit=0
      shift
    done
    [ "$hit" = 0 ] || return 0
  done < "$STATE"
  return 1
}
boot() {  # Simulate systemd at boot by running the saved service’s ExecStart.
  local line; line="$(sed -n 's/^ExecStart=//p' "$UNIT")"
  [ -n "$line" ] || { echo "missing ExecStart in $UNIT"; return 1; }
  eval "$line" 2>&1
}

# Apply blocks the port. Reapplying does not duplicate the rule.
: > "$FAKE_DIR/calls.log"
out="$(tool apply 5060/udp)"; equal "apply exits with status 0" 0 "$?"
equal "apply adds two rules, one per bridge" 2 "$(rules)"
contains "apply reports that the port was blocked" "$out" "Port blocked: 5060/udp"
# Block traffic from outside on any interface, including a non-Docker host bridge named br-host.
# Allow containers’ outbound traffic and traffic between containers on the same network.
# br-0123456789ab is a Compose network bridge in the fixture.
check "block inbound traffic from eth0 to the container" drops eth0 br-0123456789ab nao udp 5060
check "block inbound traffic from the br-host host bridge to the container" drops br-host br-0123456789ab nao udp 5060
check "block inbound traffic to a docker0 container" drops eth0 docker0 nao udp 5060
refuse "allow the container to connect outbound on the same port" drops br-0123456789ab eth0 nao udp 5060
# Known fail-closed limit: if the host’s outbound interface is itself a bridge named br-*, the
# container’s outbound connection to the affected port is also blocked. It does not open inbound
# access.
check "known limitation: block container egress if its outbound bridge is br-host" drops br-0123456789ab br-host nao udp 5060
refuse "allow traffic between containers on the same network" drops br-0123456789ab br-0123456789ab sim udp 5060
refuse "allow inbound traffic on a different port" drops eth0 br-0123456789ab nao udp 5061
check "apply writes the boot service" test -f "$UNIT"
contains "service runs after Docker" "$(cat "$UNIT")" "After=docker.service"
contains "service runs again when Docker restarts" "$(cat "$UNIT")" "PartOf=docker.service"
contains "service restores the same port" "$(cat "$UNIT")" "apply 5060/udp"
# Count the nested systemctl command so the root and sudo paths assert the same behavior. The sudo
# stub logs its own “sudo -n systemctl ...” invocation too. --now enables the service immediately,
# and PartOf runs it again if Docker restarts before reboot. --no-block avoids a deadlock because
# the service calls this same apply.
equal "service enabled at boot and activated immediately without waiting for start" 1 "$(calls '^systemctl enable --now --no-block deskvoice-docker-user.service$')"

out="$(tool apply 5060/udp)"; equal "second apply exits with status 0" 0 "$?"
equal "second apply still has two rules" 2 "$(rules)"
contains "second apply reports that the rule is already present" "$out" "Already blocked: 5060/udp"

# Reboot clears the chain, then the boot service restores the rules.
rm -f "$STATE"; equal "reboot leaves an empty chain before restoration" 0 "$(rules)"
out="$(boot)"; equal "boot service restores the rule after reboot" 0 "$?"
equal "boot service restores both rules after reboot" 2 "$(rules)"

# The observed firewalld reload keeps the rules, and applying again creates no duplicate.
out="$(tool apply 5060/udp)"; equal "applying after reload exits with status 0" 0 "$?"
equal "reload keeps both rules" 2 "$(rules)"

# If Docker clears the chain on restart, the service runs again and restores the rules.
rm -f "$STATE"; out="$(boot)"; equal "service restores the rule when Docker restarts" 0 "$?"
equal "docker reiniciado: as duas" 2 "$(rules)"

# With two ports, each has its own rules. Removing one port from the list reopens it.
out="$(tool apply 5060/udp 10000:10200/udp)"; equal "two ports exits with status 0" 0 "$?"
equal "duas portas: quatro regras" 4 "$(rules)"
contains "pass the range to conntrack as min:max" "$(cat "$STATE")" "--ctorigdstport 10000:10200"
out="$(tool apply 5060/udp)"; equal "removing a port from the list exits with status 0" 0 "$?"
equal "removing a port from the list keeps both rules for 5060" 2 "$(rules)"
contains "removing a port from the list reports it reopened" "$out" "Port reopened: 10000:10200/udp"
contains "service restores only the rule that remains" "$(cat "$UNIT")" "apply 5060/udp"

# If manually duplicated rules already exist, apply detects them and does not add a third copy.
rm -f "$STATE"
for bridge in docker+ br-+ docker+ br-+; do
  iptables -w 5 -I DOCKER-USER 1 -o "$bridge" -p udp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5060 --ctdir ORIGINAL -j DROP >/dev/null 2>&1
done
equal "manually duplicated rules have two copies each" 4 "$(rules)"
out="$(tool apply 5060/udp)"; equal "manually duplicated rules exit with status 0" 0 "$?"
contains "manually duplicated rules are reported as already present" "$out" "Already blocked"
equal "installer adds no third copy of manually duplicated rules" 4 "$(rules)"

# show lists current rules and the ports the service restores.
out="$(tool show)"; equal "show exits with status 0" 0 "$?"
contains "show lists the port" "$out" "--ctorigdstport 5060"
contains "show reports the rules restored at boot" "$out" "At boot the service restores: 5060/udp"
lacks "show without a legacy rule gives no --dport warning" "$out" "legacy --dport rule"
# A legacy --dport rule from before #426 can coexist with the new rule and block return media. show
# lists and warns about it with or without an interface qualifier, without modifying rules.
saved="$(cat "$STATE")"
iptables -w 5 -I DOCKER-USER 1 -p udp -m udp --dport 10000:10200 -j DROP >/dev/null 2>&1
iptables -w 5 -I DOCKER-USER 1 -i eth0 -p udp -m udp --dport 5060 -j DROP >/dev/null 2>&1
iptables -w 5 -I DOCKER-USER 1 -s 203.0.113.7/32 -p udp -m udp --dport 5060 -j ACCEPT >/dev/null 2>&1
before="$(cat "$STATE")"
out="$(tool show)"; equal "show with --dport exits with status 0" 0 "$?"
contains "show with --dport lists the rule without interface qualifiers" "$out" "  -p udp -m udp --dport 10000:10200 -j DROP"
contains "show with --dport lists the rule with -i eth0" "$out" "  -i eth0 -p udp -m udp --dport 5060 -j DROP"
lacks "show with --dport does not warn about the provider allow rule" "$out" "-j ACCEPT"
contains "show with --dport warns that audio is blocked" "$out" "one-way audio or no audio"
contains "show with --dport explains that apply removes the rule without an interface qualifier" "$out" "bash install/docker-user.sh apply"
contains "show with --dport explains that an interface-qualified rule needs manual removal" "$out" "iptables -D DOCKER-USER"
contains "show with --dport still lists the new rule" "$out" "--ctorigdstport 5060"
equal "show with --dport changes and removes nothing" "$before" "$(cat "$STATE")"
printf '%s\n' "$saved" > "$STATE"

# Dry run reports planned changes without applying any.
before="$(cat "$STATE")"; : > "$FAKE_DIR/calls.log"
out="$(tool --dry-run apply 5060/udp 5061/tcp)"; equal "dry run exits with status 0" 0 "$?"
contains "dry run displays the rule it would write" "$out" "[dry run] would:"
contains "dry run reports the service would activate now and at boot" "$out" "enable it now and at boot"
equal "dry run leaves rules untouched" "$before" "$(cat "$STATE")"
equal "dry run never calls systemd" 0 "$(calls '^systemctl ')"
# Dry run only reports reopening a port removed from the list.
out="$(tool --dry-run apply 5061/tcp)"; equal "dry run removing a port exits with status 0" 0 "$?"
equal "dry run removing a port keeps the 5060/udp rule" "$before" "$(cat "$STATE")"
contains "dry run removing a port reports that it would reopen" "$out" "[dry run] would: reopen 5060/udp"
equal "dry run removing a port never calls -D" 0 "$(calls '^iptables .*-D ')"

# When installing without root, chain inspection and command discovery need the same sudo privileges
# as writes. Skip this case when already root.
if [ "$(id -u)" != 0 ]; then
  saved="$(cat "$STATE")"; touch "$FAKE_DIR/iptables_needs_root"
  out="$(tool apply 5060/udp)"; equal "non-root inspection exits with status 0" 0 "$?"
  lacks "non-root inspection does not report a missing chain" "$out" "The DOCKER-USER chain is missing"
  # On Debian, non-root PATH may omit iptables in /usr/sbin. Find it via sudo.
  SBIN="$SANDBOX/sbin"; NOSBIN="$SANDBOX/nosbin"; mkdir -p "$SBIN" "$NOSBIN"
  ln -s "$TEST_DIR/fake/iptables" "$SBIN/iptables"
  for f in "$TEST_DIR"/fake/*; do [ "${f##*/}" = iptables ] || ln -s "$f" "$NOSBIN/"; done
  echo "$SBIN" > "$FAKE_DIR/sudo_path"
  out="$(PATH="$NOSBIN:${PATH#"$TEST_DIR/fake:"}" tool apply 5060/udp)"; equal "without /usr/sbin in PATH, inspection exits with status 0" 0 "$?"
  lacks "without /usr/sbin in PATH, find iptables through sudo" "$out" "Could not find iptables on this machine"
  rm -f "$FAKE_DIR/iptables_needs_root" "$FAKE_DIR/sudo_path"
  printf '%s\n' "$saved" > "$STATE"
fi

# For an invalid port or missing chain, stop before changes and describe how to fix it.
for bad in 5060 5060/sctp 5060:10200 70000/tcp 10200:10000/udp; do
  out="$(tool apply "$bad")"; equal "reject port '$bad'" 1 "$?"
  contains "port '$bad' error shows the accepted format" "$out" "Use the ufw format, for example 5060/udp or 10000:10200/udp"
done
equal "invalid port writes nothing" 4 "$(rules)"
touch "$FAKE_DIR/no_docker_user"
out="$(tool apply 5060/udp)"; equal "missing DOCKER-USER chain exits with an error" 1 "$?"
contains "missing DOCKER-USER chain points to Docker" "$out" "Docker creates it at startup"
rm -f "$FAKE_DIR/no_docker_user"

# Replace the old rule format without interface selectors and report the replacement.
legacy() { grep -c -- '^-p udp -m conntrack --ctorigdstport' "$STATE" || true; }
LEGACY_RULE="-p udp -m conntrack --ctorigdstport 5060 --ctdir ORIGINAL -j DROP"
rm -f "$STATE"
# shellcheck disable=SC2086  # Expand the rule into separate arguments.
{ iptables -w 5 -I DOCKER-USER 1 $LEGACY_RULE; iptables -w 5 -I DOCKER-USER 1 $LEGACY_RULE; } >/dev/null 2>&1
equal "legacy format has two copies" 2 "$(legacy)"
before="$(cat "$STATE")"
out="$(tool --dry-run apply 5060/udp)"; equal "legacy format dry run exits with status 0" 0 "$?"
equal "legacy format dry run leaves rules untouched" "$before" "$(cat "$STATE")"
contains "legacy format dry run reports the planned replacement" "$out" "[dry run] would: replace the legacy rule for 5060/udp"
out="$(tool apply 5060/udp)"; equal "legacy format exits with status 0" 0 "$?"
equal "legacy format leaves no old copies after replacement" 0 "$(legacy)"
equal "formato antigo: ficam as duas novas" 2 "$(rules)"
contains "legacy format reports replacement" "$out" "Replaced the legacy rule for 5060/udp"

# Also replace the pre-#426 documentation rule using --dport without conntrack. On a real
# installation on November 28, 2026, a unit written on November 15 blocked all inbound UDP to the
# port. Alongside the new rule it defeated --ctdir ORIGINAL by dropping later packets, cutting
# return audio. The kit previously replaced only --ctorigdstport rules, leaving the old rule behind.
dport_count() { grep -c -- '--dport' "$STATE" || true; }
DPORT_RULE="-p udp -m udp --dport 5060 -j DROP"
DPORT_RANGE="-p udp -m udp --dport 10000:10200 -j DROP"
rm -f "$STATE"
# shellcheck disable=SC2086  # Expand the rule into separate arguments.
{ iptables -w 5 -I DOCKER-USER 1 $DPORT_RULE; iptables -w 5 -I DOCKER-USER 1 $DPORT_RULE; } >/dev/null 2>&1
equal "legacy --dport has two copies" 2 "$(dport_count)"
before="$(cat "$STATE")"
out="$(tool --dry-run apply 5060/udp)"; equal "legacy --dport dry run exits with status 0" 0 "$?"
equal "legacy --dport dry run leaves rules untouched" "$before" "$(cat "$STATE")"
contains "legacy --dport dry run reports the planned replacement" "$out" "[dry run] would: replace the legacy rule for 5060/udp"
out="$(tool apply 5060/udp)"; equal "legacy --dport exits with status 0" 0 "$?"
equal "legacy --dport leaves no old copies after replacement" 0 "$(dport_count)"
equal "--dport: ficam as duas novas" 2 "$(rules)"
contains "legacy --dport reports replacement" "$out" "Replaced the legacy rule for 5060/udp"
contains "legacy --dport replacement explains why return media failed" "$out" "causing one-way audio"
# The same applies to the range. That installation used `--dport 10000:10200` for audio.
rm -f "$STATE"
# shellcheck disable=SC2086
iptables -w 5 -I DOCKER-USER 1 $DPORT_RANGE >/dev/null 2>&1
equal "legacy --dport range has one copy" 1 "$(dport_count)"
out="$(tool apply 10000:10200/udp)"; equal "legacy --dport range exits with status 0" 0 "$?"
equal "legacy --dport range leaves no old copies after replacement" 0 "$(dport_count)"
equal "legacy --dport range leaves both replacement rules" 2 "$(rules)"
# When `apply` receives no ports, reopen the saved port from the unit and remove the old rule for
# that same port.
# shellcheck disable=SC2086
out="$(tool apply 5060/udp)"; equal "reapplying after legacy --dport exits with status 0" 0 "$?"
iptables -w 5 -I DOCKER-USER 1 $DPORT_RULE >/dev/null 2>&1
equal "legacy --dport with a saved unit has one old copy again" 1 "$(dport_count)"
out="$(tool apply)"; equal "legacy --dport with no ports exits with status 0" 0 "$?"
equal "legacy --dport with no ports removes all old copies" 0 "$(dport_count)"

# Removing all ports removes the current rules, legacy rules, and the boot service.
out="$(tool apply 5060/udp)"; equal "reapplying exits with status 0" 0 "$?"
# shellcheck disable=SC2086
iptables -w 5 -I DOCKER-USER 1 $LEGACY_RULE >/dev/null 2>&1
# Wrap the systemctl stub for this test to record whether the unit file still exists at disable.
# Stopping after rm would leave systemd with an in-memory unit whose file is gone.
SHIM="$SANDBOX/shim"; mkdir -p "$SHIM"
cat > "$SHIM/systemctl" <<SHIM_EOF
#!/usr/bin/env bash
case " \$* " in *" disable "*) if [ -f "$UNIT" ]; then echo "unidade com arquivo no disable" >> "\$FAKE_DIR/calls.log"; fi ;; esac
exec "$TEST_DIR/fake/systemctl" "\$@"
SHIM_EOF
chmod +x "$SHIM/systemctl"
: > "$FAKE_DIR/calls.log"
out="$(PATH="$SHIM:$PATH" tool apply)"; equal "no ports exits with status 0" 0 "$?"
equal "no ports leaves no installer rules" 0 "$(rules)"
refuse "no ports removes the boot service file" test -f "$UNIT"
equal "no ports disables and stops the service" 1 "$(calls '^systemctl disable --now deskvoice-docker-user.service$')"
equal "no ports calls disable while the unit file still exists" 1 "$(calls '^unidade com arquivo no disable$')"
# The log should show disable before the daemon-reload following rm.
disable_at="$(grep -n -m1 '^systemctl disable --now ' "$FAKE_DIR/calls.log" | cut -d: -f1)"
reload_at="$(grep -n '^systemctl daemon-reload' "$FAKE_DIR/calls.log" | tail -n 1 | cut -d: -f1)"
check "no ports disables the service before daemon-reload" test "${disable_at:-999999}" -lt "${reload_at:-0}"

# --help prints the entire help header and stops before the script body.
for help in --help ""; do
  # shellcheck disable=SC2086  # Pass no arguments in the second case.
  out="$(tool $help)"; equal "help '${help:-no command}' exits with status 0" 0 "$?"
  contains "help '${help:-no command}' starts at the heading" "$out" "Manage DOCKER-USER rules for ports published by Docker"
  contains "help '${help:-no command}' includes the last help line" "$out" "these rules do not cover IPv6"
  lacks "help '${help:-no command}' stops before the script body" "$out" "source"
  lacks "help '${help:-no command}' omits the shebang" "$out" "#!/usr/bin/env"
done

# install.sh blocks ports configured via the variable. Dry run blocks nothing.
export DESKVOICE_DOMAIN="" DESKVOICE_ORG_NAME="Clínica Exemplo" DESKVOICE_OWNER_NAME="Ana Exemplo"
export DESKVOICE_OWNER_EMAIL=ana@exemplo.com.br DESKVOICE_OWNER_PASSWORD="senha-de-teste-123"
export DESKVOICE_HEALTH_TIMEOUT=0
echo 1 > "$FAKE_DIR/users_count"
printf 'asterisk|ok|PJSIP 20.20.1\n' > "$FAKE_DIR/voice_health"
printf '%s\n' 'panel|ok|respondendo' 'trunk|warn|sem linha' 'engine|warn|sem chave' > "$FAKE_DIR/panel_health"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
printf 'UNCONN 0 0 0.0.0.0:5060 0.0.0.0:*\n' > "$FAKE_DIR/ss_udp"
rm -rf "$STATE" "$UNIT"
out="$(DESKVOICE_DOCKER_USER_DROP="5060/tcp" bash "$KIT/install.sh" --dry-run --yes 2>&1)"
equal "install.sh dry run exits with status 0" 0 "$?"
contains "install.sh dry run reports the planned changes" "$out" "block 5060/tcp in DOCKER-USER"
equal "install.sh dry run blocks no ports" 0 "$(rules 2>/dev/null || echo 0)"
out="$(DESKVOICE_DOCKER_USER_DROP="5060/tcp 5061" bash "$KIT/install.sh" --dry-run --yes 2>&1)"
equal "install.sh rejects an invalid port in the list" 1 "$?"
contains "install.sh identifies the invalid port" "$out" "Invalid port '5061' in DESKVOICE_DOCKER_USER_DROP"
finish
