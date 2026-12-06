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
# As duas conferências usam o mesmo privilégio da escrita: sem root, o iptables recusa até ler a
# cadeia, e no Debian ele mora em /usr/sbin, que só entra no PATH pelo sudo.
$SUDO sh -c 'command -v iptables' >/dev/null 2>&1 || die "Could not find iptables on this machine." "Install iptables (on AlmaLinux, run $SUDO dnf install -y iptables) and try again."
ipt -S DOCKER-USER >/dev/null 2>&1 || die "The DOCKER-USER chain is missing. Docker creates it at startup." "Start Docker with $SUDO systemctl start docker, then try again."

# Uma porta tem uma regra por família de ponte do Docker (docker0 e as br-* das redes do Compose),
# em RULE: a que barra o que é roteado para dentro da ponte (-o). O que chega de fora a um contêiner,
# pelo DNAT da porta publicada ou roteado direto ao IP dele, sai pela ponte, venha pela interface que
# vier: nenhuma isenção depende do nome da interface de entrada, e uma ponte do host chamada br-algo
# não abre caminho. A conexão que o contêiner abre para fora sai pela interface de fora, e a resposta
# dela volta na direção REPLY: nenhuma das duas casa (fechar 5061/tcp não corta o SIP-TLS do Asterisk
# para a operadora). O tráfego entre contêineres da mesma rede não é roteado, é passado de porta a
# porta da ponte, e o ! --physdev-is-bridged o deixa de fora. O que fica sem cobertura é uma ponte do
# Docker com nome escolhido à mão (fora de docker* e br-*); a do Compose do Arcanex Voice não escolhe nome.
# Com o userland-proxy desligado, a conexão de um contêiner ao IP público desta máquina na porta
# fechada (hairpin) também é barrada: falha fechada, não abre entrada (não medido).
# O -m physdev carrega o br_netfilter (xt_physdev, também pelo iptables-nft), se ele ainda não
# estiver carregado, com bridge-nf-call-iptables=1, e o apply sem portas não o descarrega (medido em
# 18/11/2026): o tráfego de ponte de todos os contêineres passa a atravessar a FORWARD e o conntrack
# até o reboot, e o serviço o carrega de novo no boot. Numa VPS só do Arcanex Voice a checagem de saúde
# ficou igual com ele (medido). Numa máquina com outra ponte que não é do Docker (libvirt, LXD), o
# tráfego entre as máquinas dela passa a cair na política da FORWARD, que o Docker deixa em DROP, e
# pode parar (não medido). O physdev fica porque, sem ele, com o módulo carregado, a regra barraria o
# tráfego entre contêineres da mesma rede na porta; com ele, esse tráfego passou (medido em TCP).
# Para descarregar o módulo à mão: rmmod br_netfilter, ou reiniciar. Nunca modprobe -r br_netfilter:
# ele descarrega também o bridge e derruba as redes do Docker até um systemctl restart docker (medido).
# O que foi e o que não foi medido está em docs/fundacao/ufw-e-docker.md.
# O --ctorigdstport enxerga a porta de fora: na DOCKER-USER o pacote já passou pelo DNAT do Docker.
# Em LEGACY, a forma de antes (sem as interfaces), que o kit troca onde a achar.
BRIDGES="docker+ br-+"
rule_args() {  # rule_args <spec> <ponte>
  local proto="${1#*/}" port="${1%/*}"
  RULE=(-o "$2" -p "$proto" -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport "$port" --ctdir ORIGINAL -j DROP)
  LEGACY=(-p "$proto" -m conntrack --ctorigdstport "$port" --ctdir ORIGINAL -j DROP)
  # A forma que a documentação ensinava antes do #426: sem conntrack, com --dport. Medida numa
  # instalação viva em 28/11/2026, escrita pela unit à mão de 15/11. Ela barra TODO UDP de entrada
  # na porta, inclusive a resposta de mídia de uma conexão que o contêiner abriu. Convivendo com a
  # nova, anula o --ctdir ORIGINAL: o primeiro pacote cai na nova, os seguintes caem nesta — e a
  # mídia de retorno morre. Por isso ela sai pelo mesmo caminho da outra (swap_legacy).
  LEGACY_DPORT=(-p "$proto" -m "$proto" --dport "$port" -j DROP)
}
current_rules() {  # as regras desta máquina na DOCKER-USER, uma por linha
  $SUDO iptables -w 5 -S DOCKER-USER 2>/dev/null | grep -- '--ctorigdstport' || true
}
dport_rules() {  # as que fecham a porta pela forma de antes do #426 (--dport), com ou sem interface
  $SUDO iptables -w 5 -S DOCKER-USER 2>/dev/null | grep -- '--dport' | grep -v -- '--ctorigdstport' | grep -E -- '-j (DROP|REJECT)' || true
}
delete_all() {  # delete_all <regra...>: todas as cópias; a criada à mão pode ter mais de uma
  while ipt -C DOCKER-USER "$@" >/dev/null 2>&1; do
    ipt -D DOCKER-USER "$@" >/dev/null || break
  done
}
remove_rule() {  # remove_rule <spec>: as regras da porta, e as das formas antigas
  local bridge
  for bridge in $BRIDGES; do rule_args "$1" "$bridge"; delete_all "${RULE[@]}"; done
  delete_all "${LEGACY[@]}"
  delete_all "${LEGACY_DPORT[@]}"
}
swap_legacy() {  # swap_legacy <spec> <porquê> <regra...>: a forma antiga sai, e a troca é dita
  local spec="$1" why="$2"; shift 2
  ipt -C DOCKER-USER "$@" >/dev/null 2>&1 || return 0
  if [ "$DRY_RUN_RULE" = 1 ]; then
    info "[dry run] would: replace the legacy rule for $spec ($*)"
  else
    delete_all "$@"
    warn "Replaced the legacy rule for $spec ($*). $why"
  fi
}
apply_rule() {  # apply_rule <spec>: fecha a porta, uma regra por ponte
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
  # A forma antiga sai depois de a nova estar escrita: a porta não fica aberta entre as duas. Ela
  # pode ter sido escrita à mão (a documentação ensinava essa), e a nova não barra tudo o que ela
  # barrava: por isso a troca é dita, nunca calada. São duas formas antigas, e as duas convivem com
  # a nova em vez de substituí-la: a de 15/11 (sem as interfaces) e a que a documentação de então
  # ensinava (--dport, sem conntrack), que ainda barra a mídia de retorno — ver rule_args.
  swap_legacy "$1" "The old rule also blocked outbound traffic from containers to that port and traffic between containers on the same network. The new rule only blocks traffic routed into a Docker bridge (docker0, br-*)." "${LEGACY[@]}"
  swap_legacy "$1" "The old rule omitted conntrack, so it blocked every incoming UDP packet on the port, including return audio for calls placed by Asterisk. It could still catch packets after --ctdir ORIGINAL let them through, causing one-way audio." "${LEGACY_DPORT[@]}"
}

remove_unit() {
  [ -f "$UNIT_FILE" ] || return 0
  if [ "$DRY_RUN_RULE" = 1 ]; then info "[dry run] would: disable and stop $UNIT_NAME.service and remove $UNIT_FILE"; return 0; fi
  # Desligar e parar antes de apagar: depois do rm, a unidade ficaria na memória do systemd como
  # "active (exited)", com o arquivo não encontrado, até o próximo boot.
  if have systemctl; then $SUDO systemctl disable --now "$UNIT_NAME.service" >/dev/null 2>&1 || true; fi
  $SUDO rm -f "$UNIT_FILE" || die "Could not remove $UNIT_FILE." "Run manually: $SUDO rm -f $UNIT_FILE"
  if have systemctl; then $SUDO systemctl daemon-reload >/dev/null 2>&1 || true; fi
}

install_unit() {  # install_unit <portas...>: o serviço que repõe a regra depois do boot e do Docker
  if [ $# -eq 0 ]; then remove_unit; return 0; fi
  if [ "$DRY_RUN_RULE" = 1 ]; then
    info "[dry run] would: write $UNIT_FILE with 'apply $*' and enable it now and at boot (systemctl enable --now)"
    return 0
  fi
  if ! { have systemctl && [ -d "$SYSTEMD_RUN_DIR" ]; }; then
    warn "systemd is unavailable. The rule lasts until the next reboot. Restore it with bash $KIT_DIR/docker-user.sh apply $*"
    return 0
  fi
  # O caminho entra num arquivo de unidade, sem aspas.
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
  # --now: o PartOf só chama de novo uma unidade ativa; sem ele, entre o apply e o boot, um reinício do
  # Docker não chamaria o serviço. --no-block é obrigatório: o próprio serviço roda este script e chega
  # aqui, e um start da unidade de dentro do ExecStart dela esperaria por ele mesmo (oneshot, sem
  # prazo), travando o boot. Com ele, o pedido entra na fila do systemd e o script segue.
  # A corrida do serviço rodando enquanto este apply termina é benigna: todas as regras já estão
  # escritas, e ele só confere ("já estava fechada").
  root_systemctl enable --now --no-block "$UNIT_NAME.service" >/dev/null 2>&1 || { warn "Saved $UNIT_FILE but could not enable it. Run once: $SUDO systemctl enable --now $UNIT_NAME.service"; return 0; }
  ok "$UNIT_NAME.service restores the rule at boot and after Docker restarts"
}

case "$VERB" in
  show)
    current_rules | sed 's/^-A DOCKER-USER //' | sed 's/^/  /'
    # A regra com --dport fica de pé ao lado da nova, e é ela que corta o áudio: o show a mostra e
    # avisa, mas não a troca nem apaga. O apply troca só a forma exata que a documentação ensinava.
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
    # As portas de antes que saíram da lista perdem a regra: o serviço passa a ser a lista nova.
    for old in $(docker_user_unit_specs); do
      case " $SPECS " in *" $old "*) continue ;; esac
      if [ "$DRY_RUN_RULE" = 1 ]; then info "[dry run] would: reopen $old because it is no longer listed"
      else remove_rule "$old"; ok "Port reopened: $old is no longer listed"; fi
    done
    for spec in $SPECS; do apply_rule "$spec"; done
    # shellcheck disable=SC2086  # cada porta é um argumento: a lista é separada por espaço de propósito
    install_unit $SPECS
    ;;
esac

[ "$DRY_RUN_RULE" = 1 ] && exit 0
# A conferência é a mesma que o teste usa: as regras de cada porta estão lá.
for spec in $SPECS; do for bridge in $BRIDGES; do
  rule_args "$spec" "$bridge"
  ipt -C DOCKER-USER "${RULE[@]}" >/dev/null 2>&1 || die "The new rule for $spec is missing from DOCKER-USER." "Try again. If it persists, run $SUDO iptables -S DOCKER-USER."
done; done
