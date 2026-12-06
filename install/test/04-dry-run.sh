#!/usr/bin/env bash
# Exercise every install.sh --dry-run decision without changing the installation.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
unset SUDO_USER; U="$(id -un)"   # User name used in the installer’s tunnel command.

export DESKVOICE_DOMAIN=voz.exemplo.com.br DESKVOICE_ORG_NAME="Clínica Exemplo" DESKVOICE_OWNER_NAME="Ana Exemplo"
export DESKVOICE_OWNER_EMAIL=ana@exemplo.com.br DESKVOICE_OWNER_PASSWORD="senha-de-teste-123"
snapshot() { (cd "$SANDBOX" && find deploy backups -type f 2>/dev/null | sort | while read -r f; do echo "$f $(cksum < "$f")"; done); }
mutating_calls() { grep -cE '(^| )(up|run|pull|build|stop|down|exec|tag|rmi|network) ' "$FAKE_DIR/calls.log"; }

# Case 1: VPS behind NAT and ports 80/443 in use by another proxy.
echo 10.0.0.5 > "$FAKE_DIR/iface_ip"
printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:443 0.0.0.0:*\nLISTEN 0 128 0.0.0.0:3080 0.0.0.0:*\n' > "$FAKE_DIR/ss_tcp"
: > "$FAKE_DIR/ss_udp"
before="$(snapshot)"
out="$(bash "$KIT/install.sh" --dry-run --yes 2>&1)"; status=$?
equal "dry run exits with status 0" 0 "$status"
equal "dry run creates or changes no file" "$before" "$(snapshot)"
refuse "dry run creates no deploy/.env" test -e "$DESKVOICE_DEPLOY_DIR/.env"
refuse "dry run creates no app.env" test -e "$DESKVOICE_DEPLOY_DIR/app.env"
refuse "dry run creates no Asterisk files" test -e "$DESKVOICE_DEPLOY_DIR/asterisk/generated"
equal "dry run requests no Docker changes" 0 "$(mutating_calls)"
contains "identify the output as a dry run" "$out" "DRY RUN: no changes will be made"
contains "show that the update agent would be scheduled" "$out" "schedule the update agent to run once a minute (systemd timer deskvoice-agent.timer"
refuse "dry run writes no agent schedule" test -e "$DESKVOICE_SYSTEMD_DIR/deskvoice-agent.timer"
equal "dry run never invokes systemd" 0 "$(grep -c '^systemctl ' "$FAKE_DIR/calls.log")"
contains "explica o NAT" "$out" "behind the provider router (NAT)"
contains "explain which UDP ports to open at the provider" "$out" "5060/udp   and   10000-10200/udp"
contains "leave ports 80/443 alone" "$out" "Ports 80/443 are already in use"
contains "skip the busy local port and choose a free one" "$out" "127.0.0.1:3081"
lacks "domain behind another proxy uses no second port" "$out" "3082"
contains "domain behind another proxy uses one port for panel and voice" "$out" "the only published port"
contains "route the whole proxied domain to one port" "$out" "route all requests for voz.exemplo.com.br to 127.0.0.1:3081 through the existing proxy with WebSocket support"
contains "state which checks the dry run cannot prove" "$out" "Use the test on the Phone line page to verify your first call."
contains "print the panel address" "$out" "https://voz.exemplo.com.br"
lacks "keep the owner password out of the output" "$out" "senha-de-teste-123"

# Case 2: direct IP address, free ports, and no domain.
echo 203.0.113.10 > "$FAKE_DIR/iface_ip"; : > "$FAKE_DIR/ss_tcp"
out="$(DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run --yes 2>&1)"
contains "interface has a directly reachable IP" "$out" "assigned directly to this machine"
# Without a domain, the default keeps the sign-in page off the public internet unless HTTPS is
# available.
contains "no domain, 80/443 free: bind only to loopback by default" "$out" "the dashboard is local to this VPS (127.0.0.1:3080)"
lacks "no domain, 80/443 free: leave port 80 free by default" "$out" "on port 80 over public HTTP"
contains "no domain: show the tunnel address" "$out" "Dashboard address would be: http://localhost:3080"
lacks "no domain: omit the public IP by default" "$out" "http://203.0.113.10"
contains "no domain: show how to open a tunnel" "$out" "ssh -L 3080:127.0.0.1:3080 $U@203.0.113.10"
contains "no domain: show how to get HTTPS" "$out" "point a domain to 203.0.113.10"
contains "state that login is verified before declaring success" "$out" "verify sign-in before reporting readiness"
# Public HTTP on the IP address requires an explicit request and displays the risk.
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "explicit HTTP: exit with status 0" 0 "$?"
contains "explicit HTTP: publish port 80" "$out" "on port 80 over public HTTP"
contains "explicit HTTP: name the risk" "$out" "Passwords are sent in plain text"
contains "explicit HTTP: use the IP address" "$out" "Dashboard address would be: http://203.0.113.10"
# The option applies in every mode. This case previously ignored it when 80/443 were free.
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "local only with 80/443 free: exit with status 0" 0 "$?"
contains "local only with 80/443 free: publish only to loopback" "$out" "the dashboard is local to this VPS (127.0.0.1:3080)"
for bad in 1 true sim no YES; do
  out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY="$bad" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "free ports 80/443: reject invalid value '$bad'" 1 "$?"
  contains "free ports 80/443 with invalid value '$bad': show the accepted value" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes"
done
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=1 bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "reject an invalid HTTP option value" 1 "$?"
contains "show the accepted HTTP option value" "$out" "DESKVOICE_PANEL_PUBLIC_HTTP=yes"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes DESKVOICE_PANEL_PUBLIC_HTTP=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "reject both options together" 1 "$?"
contains "explain that the options are mutually exclusive" "$out" "request conflicting dashboard access modes"
# With a domain, reject either conflicting option and identify it and the active mode.
out="$(DESKVOICE_PANEL_LOCAL_ONLY=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "reject a domain in local-only mode when 80/443 are free" 1 "$?"
contains "name the local-only option when rejecting a domain" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes has no effect"
contains "name the mode when rejecting a domain in local-only mode" "$out" "domain voz.exemplo.com.br, ports 80/443 available"
out="$(DESKVOICE_PANEL_PUBLIC_HTTP=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "reject HTTP when a domain is set" 1 "$?"
contains "name the option and mode when rejecting HTTP with a domain" "$out" "DESKVOICE_PANEL_PUBLIC_HTTP=yes has no effect in this installation mode (domain voz.exemplo.com.br, ports 80/443 available)"
out="$(DESKVOICE_PANEL_PORT=3090 bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "reject a local port for a domain served on 80/443" 1 "$?"
contains "name the local-port option when it has no effect" "$out" "DESKVOICE_PANEL_PORT=3090 has no effect"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PORT=3090 bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "accept a local port without a domain" 0 "$?"
contains "use the requested local port without a domain" "$out" "127.0.0.1:3090"

# Case 3: identify a busy telephony port and explain the cause.
printf 'UNCONN 0 0 0.0.0.0:5060 0.0.0.0:*\nUNCONN 0 0 0.0.0.0:10100 0.0.0.0:*\n' > "$FAKE_DIR/ss_udp"
out="$(bash "$KIT/install.sh" --dry-run --yes 2>&1)"
contains "acusa a 5060 ocupada" "$out" "5060/udp is already in use"
contains "report a busy port in the audio range" "$out" "Another process is using audio ports: 10100"
: > "$FAKE_DIR/ss_udp"

# Case 4: reject invalid input before making changes and identify the variable to correct.
out="$(DESKVOICE_OWNER_EMAIL="nao-e-email" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; status=$?
equal "invalid answer exits with an error" 1 "$status"
contains "identify the invalid answer" "$out" "DESKVOICE_OWNER_EMAIL"
out="$(DESKVOICE_OWNER_PASSWORD="curta" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; status=$?
equal "short password exits with an error" 1 "$status"
lacks "keep the rejected password out of the output" "$out" "curta\""

# Case 5: load answers from a file and ignore any line outside DESKVOICE_* without executing it.
printf 'DESKVOICE_DOMAIN=arquivo.exemplo.com.br\ntouch %s/pwned\nPATH=/nada\n' "$SANDBOX" > "$SANDBOX/answers.env"
out="$(bash "$KIT/install.sh" --dry-run --yes --answers "$SANDBOX/answers.env" 2>&1)"
contains "read the answer from the answer file" "$out" "https://arquivo.exemplo.com.br"
refuse "never execute the answer file" test -e "$SANDBOX/pwned"
# Without a domain, local-only still defaults when another proxy owns 80/443. Opening the IP address
# requires an explicit option.
printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:443 0.0.0.0:*\n' > "$FAKE_DIR/ss_tcp"
out="$(DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "dry run without a domain exits with status 0" 0 "$?"
contains "no domain with another proxy: publish only to loopback by default" "$out" "127.0.0.1:3080"
lacks "no domain with another proxy: keep the panel private by default" "$out" "0.0.0.0:3080"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "outro proxy, HTTP pedido: zero" 0 "$?"
contains "outro proxy, HTTP pedido: publica para fora" "$out" "0.0.0.0:3080"
lacks "another proxy with explicit HTTP: no second port" "$out" "3081"
contains "another proxy with explicit HTTP: warn that microphone access requires more than the IP address" "$out" "browser microphone access requires HTTPS"
contains "another proxy with explicit HTTP: state that HTTPS is unavailable" "$out" "Passwords are sent in plain text"
out="$(DESKVOICE_PANEL_LOCAL_ONLY=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "another proxy with a domain: reject local-only mode" 1 "$?"
contains "another proxy with a domain: name the rejected mode" "$out" "domain voz.exemplo.com.br, ports 80/443 used by another proxy"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "local-only dry run exits with status 0" 0 "$?"
contains "local only: publish to loopback" "$out" "127.0.0.1:3080"
lacks "local only: no external port" "$out" "0.0.0.0:3080"
contains "local only: show tunnel setup with one port" "$out" "ssh -L 3080:127.0.0.1:3080 $U@"
lacks "local only: tunnel requires no second port" "$out" "3081"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=talvez bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "reject an invalid value for local-only mode" 1 "$?"
contains "list valid values for local-only mode" "$out" "DESKVOICE_PANEL_LOCAL_ONLY"
# Interactive mode without --yes reads these answers on stdin: domain, organization, name, email
# (Enter keeps configured defaults), password, repeated password, and the new publishing prompt.
: > "$FAKE_DIR/ss_tcp"
answers() { printf '\n\n\n\n%s\n%s\n%s\n' senha-de-teste-123 senha-de-teste-123 "$1"; }
out="$(answers "" | DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run 2>&1)"; equal "interactive Enter at the HTTP prompt exits with status 0" 0 "$?"
contains "interativo: a pergunta existe e nomeia o risco" "$out" "sends your password without encryption"
contains "interactive Enter defaults to local only" "$out" "the dashboard is local to this VPS (127.0.0.1:3080)"
lacks "interactive Enter leaves port 80 unpublished" "$out" "on port 80 over public HTTP"
out="$(answers n | DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run 2>&1)"
contains "interactive answer n keeps local-only mode" "$out" "the dashboard is local to this VPS (127.0.0.1:3080)"
for answer in y yes s sim; do
  out="$(answers "$answer" | DESKVOICE_DOMAIN="" bash "$KIT/install.sh" --dry-run 2>&1)"
  equal "Interactive HTTP confirmation accepts '$answer'" 0 "$?"
  contains "Reply '$answer' publishes over HTTP" "$out" "on port 80 over public HTTP"
  contains "Reply '$answer' prints the IP address" "$out" "Dashboard address would be: http://203.0.113.10"
done
# Skip the publishing prompt when a domain is configured.
out="$(answers "" | bash "$KIT/install.sh" --dry-run 2>&1)"
lacks "interactive mode with a domain omits the HTTP prompt" "$out" "Publish the dashboard on the internet over HTTP"
lacks "interactive mode keeps the password out of the output" "$out" "senha-de-teste-123"
# Validate DESKVOICE_APPLY_UFW and the combination of DESKVOICE_VERSION with --build in dry run too.
for bad in 1 sim talvez YES; do
  out="$(DESKVOICE_APPLY_UFW="$bad" bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "ufw: reject invalid value '$bad'" 1 "$?"
  contains "show the accepted ufw value instead of '$bad'" "$out" "DESKVOICE_APPLY_UFW=yes"
done
out="$(DESKVOICE_APPLY_UFW=yes bash "$KIT/install.sh" --dry-run --yes 2>&1)"; equal "ufw disabled with yes: dry run exits with status 0" 0 "$?"
contains "Inactive ufw: explains why the option had no effect" "$out" "DESKVOICE_APPLY_UFW=yes had no effect because ufw is inactive"
out="$(DESKVOICE_VERSION=0.2.0 bash "$KIT/install.sh" --dry-run --yes --build 2>&1)"; equal "reject a pinned version with --build in dry run" 1 "$?"
contains "name both conflicting options in dry run" "$out" "DESKVOICE_VERSION=0.2.0 and --build"
equal "all dry runs leave files untouched" "$before" "$(snapshot)"
equal "all dry runs leave Docker state untouched" 0 "$(mutating_calls)"
finish
