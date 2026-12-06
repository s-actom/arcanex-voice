#!/usr/bin/env bash
# Run real install.sh with a Docker stub to test publication in each mode, reinstalling over an
# earlier two-port setup, and printing single-port instructions.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
unset SUDO_USER; U="$(id -un)"   # User name used in the installer’s tunnel command.
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"; O="$D/docker-compose.override.yml"; A="$D/app.env"
export DESKVOICE_ORG_NAME="Clínica Exemplo" DESKVOICE_OWNER_NAME="Ana Exemplo" DESKVOICE_OWNER_EMAIL=ana@exemplo.com.br DESKVOICE_OWNER_PASSWORD="senha-de-teste-123"
export DESKVOICE_HEALTH_TIMEOUT=0
echo 1 > "$FAKE_DIR/users_count"
: > "$FAKE_DIR/git_tags"   # Checkout with no published releases.
printf 'asterisk|ok|PJSIP 20.20.1\n' > "$FAKE_DIR/voice_health"
printf '%s\n' 'panel|ok|respondendo' 'trunk|warn|sem linha' 'engine|warn|sem chave' > "$FAKE_DIR/panel_health"
other_proxy() { printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:443 0.0.0.0:*\n%s' "${1:-}" > "$FAKE_DIR/ss_tcp"; }
install() { bash "$KIT/install.sh" --yes --force 2>&1; }
ports_published() { sed -n 's/^ *- "\(.*\)"$/\1/p' "$O" | tr '\n' ' '; }
services_with_ports() { awk '/^  [a-z-]+:/ { s = $1 } /^    ports:/ { print s }' "$O" | tr -d ':' | tr '\n' ' '; }

# Case 1: existing two-port layout as on the test installation, with panel at 127.0.0.1:3080 and
# voice at 127.0.0.1:3081, accessible by tunnel without a domain.
write_env_files "http://localhost:3080" 203.0.113.10 localhost 10000 10200
printf '# Gerado pelo instalador: 80/443 já são de outro proxy nesta máquina.\nservices:\n  panel:\n    ports:\n      - "127.0.0.1:3080:3000"\n  voice:\n    ports:\n      - "127.0.0.1:3081:8091"\n' > "$O"
env_set "$A" VOICE_WEB_PUBLIC_PORT 3081; env_set "$A" TRUSTED_PROXY_HOPS 1; env_set "$D/.env" COMPOSE_PROFILES ""
secret_before="$(env_get "$A" DESKVOICE_SECRET_KEY)"
# Our old containers occupy the ports. Reinstall must reuse those ports instead of moving away.
other_proxy 'LISTEN 0 128 127.0.0.1:3080 0.0.0.0:*
LISTEN 0 128 127.0.0.1:3081 0.0.0.0:*
'
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
out="$(DESKVOICE_DOMAIN="" install)"; equal "reinstall over a two-port setup exits with status 0" 0 "$?"
equal "reinstall publishes one port on the existing tunnel port" "127.0.0.1:3080:80 " "$(ports_published)"
equal "reinstall publishes only the Caddy port" "caddy " "$(services_with_ports)"
lacks "reinstall removes the obsolete voice port from the file" "$(cat "$O")" "3081"
lacks "reinstall removes VOICE_WEB_PUBLIC_PORT from app.env" "$(cat "$A")" "VOICE_WEB_PUBLIC_PORT"
equal "reinstall keeps local-only access by default" "http://localhost:3080" "$(env_get "$A" PUBLIC_URL)"
equal "tunnel reinstall keeps one hop and ignores incoming proxy headers" "1 127.0.0.1/32" "$(env_get "$A" TRUSTED_PROXY_HOPS) $(sed -n 's/.*CADDY_TRUSTED_PROXIES: "\(.*\)".*/\1/p' "$O")"
equal "reinstalar: segredo nenhum muda" "$secret_before" "$(env_get "$A" DESKVOICE_SECRET_KEY)"
check "reinstall starts services and removes orphaned containers and port mappings" grep -q "docker-compose.override.yml up -d --remove-orphans" "$FAKE_DIR/calls.log"
check "reinstall pulls the Caddy image" grep -q "pull -q postgres asterisk caddy" "$FAKE_DIR/calls.log"
contains "tunnel uses one port" "$out" "ssh -L 3080:127.0.0.1:3080 $U@203.0.113.10"
lacks "tunnel instructions omit any second port" "$out" "3081"
lacks "tunnel instructions use one -L rule" "$out" "-L 3080:127.0.0.1:3080 -L"
contains "probe the entry point before announcing its address" "$out" "Web entry point verified"

# Case 2: the same host with a domain behind the operator’s proxy.
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "domain behind the operator proxy exits with status 0" 0 "$?"
equal "operator proxy keeps the original loopback port" "127.0.0.1:3080:80 " "$(ports_published)"
equal "operator proxy requires two hops and private network access to Caddy" "2 private_ranges" "$(env_get "$A" TRUSTED_PROXY_HOPS) $(sed -n 's/.*CADDY_TRUSTED_PROXIES: "\(.*\)".*/\1/p' "$O")"
nginx="$(printf '%s\n' "$out" | grep 'Nginx on the host')"
equal "Nginx instructions include one proxy line" 1 "$(printf '%s\n' "$nginx" | wc -l | tr -d ' ')"
contains "Nginx points at the single published port" "$nginx" "proxy_pass http://127.0.0.1:3080;"
contains "Nginx: repassa Upgrade (WebSocket)" "$nginx" 'proxy_set_header Upgrade $http_upgrade;'
contains "Nginx: repassa Connection (WebSocket)" "$nginx" 'proxy_set_header Connection "upgrade";'
contains "Nginx uses HTTP/1.1 to pass WebSockets" "$nginx" "proxy_http_version 1.1;"
contains "Nginx adds the visitor’s address" "$nginx" 'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;'
contains "operator Caddy uses a single line and port" "$(printf '%s\n' "$out" | grep 'Caddy on the host')" "reverse_proxy 127.0.0.1:3080"
contains "containerized proxy points at Arcanex Voice Caddy rather than directly at the panel" "$(printf '%s\n' "$out" | grep 'Proxy in a container')" "http://deskvoice-caddy-1:80"
contains "containerized proxy instructions mention WebSockets" "$(printf '%s\n' "$out" | grep 'Proxy in a container')" "WebSocket"
lacks "instructions never point directly at the panel" "$out" "deskvoice-panel-1"
lacks "instructions never point directly at the voice service" "$out" "deskvoice-voice-1"
lacks "instructions omit the voice port" "$out" "8091"
lacks "instructions omit any second port" "$out" "3081"
contains "instruct the operator to remove the old /voice-ws rule" "$out" "separate proxy rule for /voice-ws"

# Case 3: public IP access without a domain.
env_set "$D/.env" PANEL_DOMAIN localhost   # An empty answer preserves the old domain. This host never had one.
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes install)"; equal "public IP only exits with status 0" 0 "$?"
equal "public IP only publishes one port" "0.0.0.0:3080:80 " "$(ports_published)"
equal "public IP only uses one proxy hop" 1 "$(env_get "$A" TRUSTED_PROXY_HOPS)"
contains "public IP only warns about microphone access and gives a single-port tunnel command" "$out" "ssh -L 3080:127.0.0.1:3080 $U@203.0.113.10"

# Case 4: ports 80/443 are free.
: > "$FAKE_DIR/ss_tcp"; rm "$O"
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "free 80/443 with a domain exits with status 0" 0 "$?"
equal "free 80/443 with a domain publishes both ports" "80:80 443:443 " "$(ports_published)"
equal "free 80/443 gives ports only to Caddy" "caddy " "$(services_with_ports)"
equal "free ports 80/443 use one proxy hop" 1 "$(env_get "$A" TRUSTED_PROXY_HOPS)"
lacks "free ports 80/443 require no operator proxy setup" "$out" "Configure the existing proxy on this machine"
# On reinstall, our Caddy already owns and occupies ports 80/443. Keep it there.
other_proxy
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"
equal "reinstall with our Caddy on 80/443 keeps those ports" "80:80 443:443 " "$(ports_published)"
env_set "$D/.env" PANEL_DOMAIN ":80"
out="$(DESKVOICE_DOMAIN="" install)"
equal "existing 80/443 without a domain keeps only port 80" "80:80 " "$(ports_published)"
equal "without a domain, show the IP address" "http://203.0.113.10" "$(env_get "$A" PUBLIC_URL)"

# Case 5: behind the CRM Caddy (issue #221). Persist its external network so `up` attaches Arcanex
# Voice Caddy to it on recreate.
proxy_networks() { sed -n '/^networks:/,$p' "$O"; }
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PROXY_NETWORK='crm;rm' install)"; equal "stop for an invalid network name" 1 "$?"
contains "identify the invalid network name" "$out" "Invalid network name in DESKVOICE_PROXY_NETWORK (crm;rm)"
before="$(cat "$O")"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PROXY_NETWORK=crm_caddy-sites install)"; equal "stop for a missing network" 1 "$?"
contains "identify the missing network and report that nothing changed" "$out" "Missing network crm_caddy-sites"
equal "missing network leaves publishing settings intact" "$before" "$(cat "$O")"
echo crm_caddy-sites > "$FAKE_DIR/networks"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PROXY_NETWORK=crm_caddy-sites install)"; equal "installation with the CRM network exits with status 0" 0 "$?"
equal "declare the verified CRM network as external" "$(printf 'networks:\n  proxy:\n    name: "crm_caddy-sites"\n    external: true')" "$(proxy_networks)"
contains "Caddy joins the CRM network using the deskvoice alias" "$(cat "$O")" "aliases: [deskvoice]"
contains "Caddy also stays on the Arcanex Voice internal network" "$(cat "$O")" "internal: {}"
equal "adding the CRM network keeps existing port publication" "80:80 " "$(ports_published)"
out="$(DESKVOICE_DOMAIN="" install)"; equal "reinstall without the network variable exits with status 0" 0 "$?"
contains "reinstall without the network variable preserves the recorded network" "$(proxy_networks)" 'name: "crm_caddy-sites"'
apply_entry caddy ""   # Simulate updating an installation with the legacy format.
contains "update rewrites publishing settings without dropping the recorded network" "$(proxy_networks)" 'name: "crm_caddy-sites"'
: > "$FAKE_DIR/networks"
out="$(DESKVOICE_DOMAIN="" install)"; equal "missing recorded network stops reinstall before changes" 1 "$?"
contains "a rede gravada sumiu: ensina a tirar" "$out" "DESKVOICE_PROXY_NETWORK=off"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PROXY_NETWORK=off install)"; equal "tirar a rede: zero" 0 "$?"
lacks "remove the network from the publishing file" "$(cat "$O")" "crm_caddy-sites"
lacks "removing the network removes the networks block" "$(cat "$O")" "networks:"

# Report entry point failure at the end of installation.
printf 'panel|200\nvoice|502\n' > "$FAKE_DIR/entry_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "unreachable voice endpoint does not stop installation when the panel works" 0 "$?"
contains "unreachable voice endpoint warns with the cause" "$out" "/voice-ws cannot reach the voice service"
lacks "unreachable voice endpoint stays unverified" "$out" "Web entry point verified"
lacks "keep the owner password out of output" "$out" "senha-de-teste-123"
finish
