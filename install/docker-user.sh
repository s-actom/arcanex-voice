#!/usr/bin/env bash
# Manage DOCKER-USER rules for ports published by Docker. See docs/fundacao/ufw-e-docker.md
# for the external checks of ufw and firewalld behavior.
#
#   bash install/docker-user.sh apply 5060/udp        block 5060/udp and persist the rule
#   bash install/docker-user.sh apply 5060/udp 10000:10200/udp
#   bash install/docker-user.sh apply                 remove this kit's rules and persistence
#   bash install/docker-user.sh show                  list the rules and report legacy --dport rules
#   --dry-run                                         show what would change
#
# Specify a port or min:max followed by /tcp or /udp, as in ufw.
#
# Verified on November 15, 2026 in issue #142:
#   - DOCKER-USER starts empty at boot. deskvoice-docker-user.service restores missing
#     rules after Docker starts and each time it restarts (PartOf). Docker version
#     29.9.3 retained the rules after a restart on November 18, 2026.
#   - Rerunning the command checks for existing rules before adding them.
#
# Blocking 5060/udp can prevent inbound SIP calls. Check how your SIP provider delivers calls.
# The installer only applies rules when DESKVOICE_DOCKER_USER_DROP is set.
#
# The project has not tested external IPv6 traffic, so these rules do not cover IPv6.
#
#
#
#
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

DRY_RUN_RULE=0
VERB=""; SPECS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN_RULE=1 ;;
    -h|--help) sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    apply|show) [ -z "$VERB" ] || die "Use one command at a time. Found '$1' after '$VERB'." "Run bash install/docker-user.sh --help."
                VERB="$1" ;;
    -*) die "Unknown option: $1." "Run bash install/docker-user.sh --help to see available options." ;;
    *) [ -n "$VERB" ] || die "A command must come before the ports ('$1')." "Run bash install/docker-user.sh apply $1."
       SPECS="$SPECS $1" ;;
  esac
  shift
done
[ -n "$VERB" ] || { sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0; }

SUDO=""; if [ "$(id -u)" != 0 ] && have sudo; then SUDO="sudo"; fi
UNIT_NAME="deskvoice-docker-user"
UNIT_FILE="$DOCKER_USER_UNIT_FILE"

for spec in $SPECS; do
  docker_user_spec_valid "$spec" || die "Invalid port '$spec'." "Use the ufw format, for example 5060/udp or 10000:10200/udp."
done

ipt() { $SUDO iptables -w 5 "$@"; }
# Use the same privileges to check and write rules. iptables refuses even read access without root. On
# Debian, sudo also makes it available under /usr/sbin.
$SUDO sh -c 'command -v iptables' >/dev/null 2>&1 || die "Could not find iptables on this machine." "Install iptables (on AlmaLinux, run $SUDO dnf install -y iptables) and try again."
ipt -S DOCKER-USER >/dev/null 2>&1 || die "The DOCKER-USER chain is missing. Docker creates it at startup." "Start Docker with $SUDO systemctl start docker, then try again."

# RULE uses one rule per Docker bridge family (docker0 and the Compose br-* networks), matching packets
# routed into the bridge via -o. Traffic to a container leaves through its bridge after DNAT or when
# routed directly to its IP. Matching the outgoing bridge avoids relying on the ingress interface name.
# A host bridge named br-algo does not exempt traffic.
# Container-originated connections leave via the external interface and replies have direction REPLY.
# Neither matches, so blocking 5061/tcp does not interrupt Asterisk's SIP-TLS connection to a carrier.
# Intra-bridge container traffic is switched between ports and excluded by ! --physdev-is-bridged.
# Manually named Docker bridges outside docker* and br-* are outside coverage. Arcanex Voice Compose
# uses the default names. With userland-proxy disabled, hairpin access via the public IP to a blocked
# port is expected to fail closed. That case was not measured.
# -m physdev loads br_netfilter via xt_physdev, including with iptables-nft, if it is not already
# loaded. With bridge-nf-call-iptables=1, apply with an empty port list does not unload it (measured
# November 18, 2026). Bridge traffic passes through FORWARD and conntrack until reboot, when the
# service loads the module again. On a VPS running only Arcanex Voice, the health check was unchanged.
# Other bridges, such as libvirt or LXD, might lose traffic under Docker's FORWARD DROP policy. That
# case was not measured. A TCP test confirmed that physdev preserved traffic between containers on the
# same bridge.
# To unload manually, use rmmod br_netfilter or reboot. Avoid modprobe -r br_netfilter, which also
# removed bridge and disrupted Docker networking until systemctl restart docker in the test. See
# docs/fundacao/ufw-e-docker.md for test coverage.
# --ctorigdstport sees the host port because Docker applied DNAT before DOCKER-USER. LEGACY holds the
# earlier form without bridge interfaces so the installer can replace it.
BRIDGES="docker+ br-+"
rule_args() {  # rule_args <spec> <ponte>
  local proto="${1#*/}" port="${1%/*}"
  RULE=(-o "$2" -p "$proto" -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport "$port" --ctdir ORIGINAL -j DROP)
  LEGACY=(-p "$proto" -m conntrack --ctorigdstport "$port" --ctdir ORIGINAL -j DROP)
  # The rule documented before #426 used --dport without conntrack. It was observed on November 28,
  # 2026 in an installation with the handwritten November 15 unit. It blocks all inbound UDP on that
  # port, including return media for connections initiated by the container. When both forms exist, the
  # new rule catches the first packet and the old one drops later packets despite --ctdir ORIGINAL.
  # Remove the old rule through swap_legacy.
  LEGACY_DPORT=(-p "$proto" -m "$proto" --dport "$port" -j DROP)
}
current_rules() {  # List this host’s DOCKER-USER rules, one per line.
  $SUDO iptables -w 5 -S DOCKER-USER 2>/dev/null | grep -- '--ctorigdstport' || true
}
dport_rules() {  # List pre-#426 rules that block the port with --dport, with or without an interface.
  $SUDO iptables -w 5 -S DOCKER-USER 2>/dev/null | grep -- '--dport' | grep -v -- '--ctorigdstport' | grep -E -- '-j (DROP|REJECT)' || true
}
delete_all() {  # delete_all <rule...> removes every copy, including manually added duplicates.
  while ipt -C DOCKER-USER "$@" >/dev/null 2>&1; do
    ipt -D DOCKER-USER "$@" >/dev/null || break
  done
}
remove_rule() {  # remove_rule <spec> removes current and legacy rules for the port.
  local bridge
  for bridge in $BRIDGES; do rule_args "$1" "$bridge"; delete_all "${RULE[@]}"; done
  delete_all "${LEGACY[@]}"
  delete_all "${LEGACY_DPORT[@]}"
}
swap_legacy() {  # swap_legacy <spec> <reason> <rule...> removes the legacy rule and reports the replacement.
  local spec="$1" why="$2"; shift 2
  ipt -C DOCKER-USER "$@" >/dev/null 2>&1 || return 0
  if [ "$DRY_RUN_RULE" = 1 ]; then
    info "[dry run] would: replace the legacy rule for $spec ($*)"
  else
    delete_all "$@"
    warn "Replaced the legacy rule for $spec ($*). $why"
  fi
}
apply_rule() {  # apply_rule <spec> blocks the port with one rule per bridge.
  local bridge missing=0
  for bridge in $BRIDGES; do
    rule_args "$1" "$bridge"
    ipt -C DOCKER-USER "${RULE[@]}" >/dev/null 2>&1 && continue
    missing=1
    if [ "$DRY_RUN_RULE" = 1 ]; then info "[dry run] would: $SUDO iptables -I DOCKER-USER 1 ${RULE[*]}"
    else ipt -I DOCKER-USER 1 "${RULE[@]}" >/dev/null || die "Could not add the DOCKER-USER rule for $1." "Run manually: $SUDO iptables -I DOCKER-USER 1 ${RULE[*]}"; fi
  done
  if [ "$missing" = 0 ]; then dim "Already blocked: $1"
  elif [ "$DRY_RUN_RULE" != 1 ]; then ok "Port blocked: $1"; fi
  # Install the replacement before removing an old rule to keep the port closed throughout. Report the
  # replacement because an operator may have copied it from the documentation, and the new rule permits
  # some traffic the old rule blocked. Recognize both November 15 forms: no interface flags, and
  # --dport without conntrack. The latter blocks return media alongside the new rule. See rule_args.
  swap_legacy "$1" "The old rule also blocked outbound traffic from containers to that port and traffic between containers on the same network. The new rule only blocks traffic routed into a Docker bridge (docker0, br-*)." "${LEGACY[@]}"
  swap_legacy "$1" "The old rule omitted conntrack, so it blocked every incoming UDP packet on the port, including return audio for calls placed by Asterisk. It could still catch packets after --ctdir ORIGINAL let them through, causing one-way audio." "${LEGACY_DPORT[@]}"
}

remove_unit() {
  [ -f "$UNIT_FILE" ] || return 0
  if [ "$DRY_RUN_RULE" = 1 ]; then info "[dry run] would: disable and stop $UNIT_NAME.service and remove $UNIT_FILE"; return 0; fi
  # Disable and stop the unit before deleting it. Otherwise systemd would remember the missing unit as
  # active (exited) until reboot.
  if have systemctl; then $SUDO systemctl disable --now "$UNIT_NAME.service" >/dev/null 2>&1 || true; fi
  $SUDO rm -f "$UNIT_FILE" || die "Could not remove $UNIT_FILE." "Run manually: $SUDO rm -f $UNIT_FILE"
  if have systemctl; then $SUDO systemctl daemon-reload >/dev/null 2>&1 || true; fi
}

install_unit() {  # install_unit <ports...> installs a service to restore rules after boot and Docker restarts.
  if [ $# -eq 0 ]; then remove_unit; return 0; fi
  if [ "$DRY_RUN_RULE" = 1 ]; then
    info "[dry run] would: write $UNIT_FILE with 'apply $*' and enable it now and at boot (systemctl enable --now)"
    return 0
  fi
  if ! { have systemctl && [ -d "$SYSTEMD_RUN_DIR" ]; }; then
    warn "systemd is unavailable. The rule lasts until the next reboot. Restore it with bash $KIT_DIR/docker-user.sh apply $*"
    return 0
  fi
  # The path appears unquoted in the systemd unit.
  case "$KIT_DIR" in *[!A-Za-z0-9_./-]*)
    warn "The path $KIT_DIR contains a space or special character. The rule was not scheduled. After reboot, restore it with bash $KIT_DIR/docker-user.sh apply $*"
    return 0 ;;
  esac
  local tmp
  tmp="$(mktemp)"
  DOCKER_USER_SCRIPT="$KIT_DIR/docker-user.sh" DOCKER_USER_PORTS="$*" TEMPLATE_VARS="DOCKER_USER_SCRIPT DOCKER_USER_PORTS" \
    render_template "$KIT_DIR/$UNIT_NAME.service.tmpl" "$tmp"
  if ! cmp -s "$tmp" "$UNIT_FILE"; then
    root_install "$tmp" "$UNIT_FILE" || { rm -f "$tmp"; warn "Could not write $UNIT_FILE without administrator privileges. The rule lasts until the next reboot. Run once: $SUDO bash $KIT_DIR/docker-user.sh apply $*"; return 0; }
    root_systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  rm -f "$tmp"
  # --now activates the unit so PartOf can restart it if Docker restarts before the next boot.
  # --no-block is required because ExecStart calls this script. A blocking start from a oneshot unit
  # would wait for itself with no timeout. The queued run can overlap this apply safely because the
  # rules already exist and it only confirms them.
  root_systemctl enable --now --no-block "$UNIT_NAME.service" >/dev/null 2>&1 || { warn "Saved $UNIT_FILE but could not enable it. Run once: $SUDO systemctl enable --now $UNIT_NAME.service"; return 0; }
  ok "$UNIT_NAME.service restores the rule at boot and after Docker restarts"
}

case "$VERB" in
  show)
    current_rules | sed 's/^-A DOCKER-USER //' | sed 's/^/  /'
    # The legacy --dport rule can cut audio while the new rule is also installed. show reports it and
    # warns. apply replaces only the exact documented legacy form.
    old_rules="$(dport_rules)"
    if [ -n "$old_rules" ]; then
      printf '%s\n' "$old_rules" | sed 's/^-A DOCKER-USER //' | sed 's/^/  /'
      warn "The DOCKER-USER chain contains a legacy --dport rule shown above. It blocks every incoming packet on that port, including return audio for calls placed by Asterisk, so calls can connect with one-way audio or no audio."
      info "To replace the rule without an interface (-p udp -m udp --dport <port> -j DROP), run bash install/docker-user.sh apply <ports>"
      info "Remove legacy rules with an interface or other filter (such as -i eth0) individually with ${SUDO:+$SUDO }iptables -D DOCKER-USER <rule as shown above>"
    fi
    if [ -f "$UNIT_FILE" ]; then info "At boot the service restores: $(docker_user_unit_specs)"; fi
    ;;
  apply)
    # Remove an existing rule when its port is no longer in the service's list.
    for old in $(docker_user_unit_specs); do
      case " $SPECS " in *" $old "*) continue ;; esac
      if [ "$DRY_RUN_RULE" = 1 ]; then info "[dry run] would: reopen $old because it is no longer listed"
      else remove_rule "$old"; ok "Port reopened: $old is no longer listed"; fi
    done
    for spec in $SPECS; do apply_rule "$spec"; done
    # shellcheck disable=SC2086  # The list is split on spaces so each port is a separate argument.
    install_unit $SPECS
    ;;
esac

[ "$DRY_RUN_RULE" = 1 ] && exit 0
# Check for each port's rules using the same function as the test.
for spec in $SPECS; do for bridge in $BRIDGES; do
  rule_args "$spec" "$bridge"
  ipt -C DOCKER-USER "${RULE[@]}" >/dev/null 2>&1 || die "The new rule for $spec is missing from DOCKER-USER." "Try again. If it persists, run $SUDO iptables -S DOCKER-USER."
done; done
