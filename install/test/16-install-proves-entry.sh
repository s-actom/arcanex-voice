#!/usr/bin/env bash
# Verify what the installer announces. Check Compose publication from docker-compose.override.yml
# for every mode, explicit exposure options, the safe no-domain default, unchanged exposure on
# reinstall, and real sign-in at the end.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
unset SUDO_USER; U="$(id -un)"   # User name used in the installer’s tunnel command.
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"; O="$D/docker-compose.override.yml"; A="$D/app.env"
PW="senha-de-teste-123"
OTHER_PW="${PW}-diferente"   # Derive a fixture password that differs from the owner password.
export DESKVOICE_ORG_NAME="Clínica Exemplo" DESKVOICE_OWNER_NAME="Ana Exemplo" DESKVOICE_OWNER_EMAIL=ana@exemplo.com.br DESKVOICE_OWNER_PASSWORD="$PW"
export DESKVOICE_HEALTH_TIMEOUT=0
: > "$FAKE_DIR/git_tags"
printf 'asterisk|ok|PJSIP 20.20.1\n' > "$FAKE_DIR/voice_health"
printf '%s\n' 'panel|ok|respondendo' 'trunk|warn|sem linha' 'engine|warn|sem chave' > "$FAKE_DIR/panel_health"
: > "$FAKE_DIR/ss_udp"   # Fresh host with port 5060 free.
free_ports() { : > "$FAKE_DIR/ss_tcp"; }
other_proxy() { printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:443 0.0.0.0:*\n' > "$FAKE_DIR/ss_tcp"; }
# The Docker stub starts or stops nothing. Containers appear to run throughout. The installer treats
# the host as new if deploy/.env is absent, so it does not claim any existing containers.
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
fresh() {
  rm -f "$D/.env" "$A" "$D/migrate.env" "$O" "$FAKE_DIR/login_stdin" "$FAKE_DIR/login_probe" "$FAKE_DIR/host_probe" "$FAKE_DIR/outside_probe" "$FAKE_DIR/running_after_up" "$FAKE_DIR/create_owner_stdin"
  echo 0 > "$FAKE_DIR/users_count"; : > "$FAKE_DIR/calls.log"
  printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
}
install() { bash "$KIT/install.sh" --yes --force 2>&1; }
ports_published() { sed -n 's/^ *- "\(.*\)"$/\1/p' "$O" 2>/dev/null | tr '\n' ' '; }
announced() { printf '%s\n' "$1" | sed -n 's/^  Dashboard: //p'; }
probed() { sed -n 's/^curl .* \(http[^ ]*\)\/api\/v1\/system\/health$/\1/p' "$FAKE_DIR/calls.log" | tail -n 1; }

# Verify published ports, the announced URL, and the URL probed in six modes. Case 1: 80/443 free,
# no domain or explicit option, local-only by default.
free_ports; fresh
out="$(DESKVOICE_DOMAIN="" install)"; equal "free ports, no domain, default mode exits with status 0" 0 "$?"
equal "free ports, no domain, default mode publishes only on 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
lacks "free ports, no domain, default mode leaves port 80 unpublished" "$(cat "$O")" '"80:80"'
equal "free ports, no domain, default mode reports the tunnel address" "http://localhost:3080" "$(announced "$out")"
equal "free ports, no domain, default mode saves the announced address" "http://localhost:3080" "$(env_get "$A" PUBLIC_URL)"
equal "free ports, no domain, default mode verifies the published port" "http://127.0.0.1:3080" "$(probed)"
contains "default mode without a domain gives the tunnel command" "$out" "ssh -L 3080:127.0.0.1:3080 $U@203.0.113.10"
contains "default mode without a domain explains how to set up HTTPS with a domain" "$out" "DESKVOICE_DOMAIN=<your domain> bash install/install.sh"
contains "default mode without a domain explains how to opt into HTTP and names the risk" "$out" "DESKVOICE_PANEL_PUBLIC_HTTP=yes"
# Perform actual sign-in with the newly created user.
contains "verify sign-in for a new owner" "$out" "Sign-in verified"
contains "declare readiness after verifying a new owner can sign in" "$out" "Ready to configure"
equal "sign-in receives email and password on stdin" "ana@exemplo.com.br|$PW" "$(tr '\n' '|' < "$FAKE_DIR/login_stdin")"
equal "owner creation receives the password on stdin" "$PW" "$(cat "$FAKE_DIR/create_owner_stdin")"
refuse "keep the password out of process arguments" grep -q "$PW" "$FAKE_DIR/calls.log"
lacks "keep the password out of display output" "$out" "$PW"
check "probe sign-in through the Caddy entry point rather than directly at the panel" grep -q "host:'caddy',port:80,path,method" "$FAKE_DIR/calls.log"
# Installer sign-in goes through Caddy, in `const login=await call('POST', …)`. The health check
# separately probes sign-in directly on the panel at 127.0.0.1:3000. That probe is outside this
# ordering assertion.
check "verify the address before sign-in" test "$(grep -n '^curl .*system/health' "$FAKE_DIR/calls.log" | tail -n 1 | cut -d: -f1)" -lt "$(grep -n 'const login=await call' "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1)"

# Case 2: 80/443 free, no domain, and the explicit option. It once ignored the option and published
# 0.0.0.0:80.
fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes install)"; equal "free ports, no domain, local only exits with status 0" 0 "$?"
equal "free ports, no domain, local only publishes on 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
equal "free ports, no domain, local only reports the tunnel address" "http://localhost:3080" "$(announced "$out")"
# Publish external HTTP only when explicitly requested.
fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes install)"; equal "free ports, no domain, requested HTTP exits with status 0" 0 "$?"
equal "free ports, no domain, requested HTTP publishes port 80" "80:80 " "$(ports_published)"
equal "free ports, no domain, requested HTTP announces the IP" "http://203.0.113.10" "$(announced "$out")"
equal "free ports, no domain, requested HTTP verifies the published port" "http://127.0.0.1" "$(probed)"
contains "HTTP pedido: nomeia o risco" "$out" "Passwords are sent in plain text"
contains "requested HTTP explains that external access depends on the firewall" "$out" "External access requires the port to be open in the VPS and provider firewalls"

# Case 3: 80/443 free with a domain. Publish both ports and reject either conflicting option before
# writing anything.
fresh
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "free ports with a domain exits with status 0" 0 "$?"
equal "free ports with a domain publishes 80 and 443" "80:80 443:443 " "$(ports_published)"
equal "free ports with a domain announces the HTTPS address" "https://voz.exemplo.com.br" "$(announced "$out")"
equal "free ports with a domain verifies the public address" "https://voz.exemplo.com.br" "$(probed)"
fresh
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br DESKVOICE_PANEL_LOCAL_ONLY=yes install)"; equal "free ports with a domain rejects local-only mode" 1 "$?"
contains "free ports with a domain names the rejected local-only option" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes has no effect"
contains "free ports with a domain identifies the conflicting mode" "$out" "domain voz.exemplo.com.br, ports 80/443 available"
refuse "free ports with a domain rejects local-only mode before writing anything" test -e "$O"
refuse "free ports with a domain rejects local-only mode before writing environment files" test -e "$D/.env"

# Case 4: another proxy owns 80/443 and no domain is set. Default and explicit local-only remain
# local. Public access must be requested.
other_proxy; fresh
out="$(DESKVOICE_DOMAIN="" install)"; equal "other proxy, no domain, default mode exits with status 0" 0 "$?"
equal "other proxy, no domain, default mode publishes only on 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
equal "other proxy, no domain, default mode announces tunnel access" "http://localhost:3080" "$(announced "$out")"
fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes install)"; equal "other proxy, no domain, local-only mode exits with status 0" 0 "$?"
equal "other proxy, no domain, local-only mode publishes only on 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes install)"; equal "other proxy, no domain, requested HTTP exits with status 0" 0 "$?"
equal "other proxy, no domain, requested HTTP publishes the port externally" "0.0.0.0:3080:80 " "$(ports_published)"
equal "other proxy, no domain, requested HTTP announces IP and port" "http://203.0.113.10:3080" "$(announced "$out")"

# Case 5: another proxy owns 80/443 and a domain is set. Publish a local port for the operator proxy
# and report how far verification reached.
fresh
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "other proxy with a domain exits with status 0" 0 "$?"
equal "other proxy with a domain publishes only on 127.0.0.1" "127.0.0.1:3080:80 " "$(ports_published)"
equal "other proxy with a domain announces the domain" "https://voz.exemplo.com.br" "$(announced "$out")"
contains "other proxy with a domain reports verification only up to the local port" "$out" "The local port 127.0.0.1:3080 responded. Configure your proxy below to use this address"
equal "other proxy with a domain verifies the local port" "http://127.0.0.1:3080" "$(probed)"
fresh
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br DESKVOICE_PANEL_LOCAL_ONLY=yes install)"; equal "other proxy with a domain rejects local-only mode" 1 "$?"
contains "other proxy with a domain names the option and mode that conflict" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes has no effect in this installation mode (domain voz.exemplo.com.br, ports 80/443 used by another proxy)"
refuse "other proxy with a domain rejects local-only mode before writing anything" test -e "$O"

# Case 6: reject a value other than `yes` before writing anything in any mode. A real install
# supplied “1”.
for ports in free_ports other_proxy; do for domain in "" voz.exemplo.com.br; do
  $ports; fresh
  out="$(DESKVOICE_DOMAIN="$domain" DESKVOICE_PANEL_LOCAL_ONLY=1 install)"; equal "value 1 ($ports, domain '$domain') exits with an error" 1 "$?"
  contains "value 1 ($ports, domain '$domain') shows the accepted value" "$out" "The only accepted value is lowercase yes"
  refuse "value 1 ($ports, domain '$domain') writes nothing" test -e "$D/.env"
done; done

# Reinstall preserves exposure until the operator changes it.
free_ports; fresh
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_PUBLIC_HTTP=yes install)"   # Install as before this change, with HTTP on port 80.
printf 'LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\n' > "$FAKE_DIR/ss_tcp"     # Our Caddy now owns port 80.
out="$(DESKVOICE_DOMAIN="" install)"; equal "reinstall over HTTP on port 80 exits with status 0" 0 "$?"
equal "reinstall keeps existing HTTP on port 80 by default" "80:80 " "$(ports_published)"
contains "reinstall over HTTP highlights a warning" "$out" "WARNING: This installation already published the dashboard over unencrypted HTTP"
contains "reinstall over HTTP gives the command to switch to local-only mode" "$out" "DESKVOICE_PANEL_LOCAL_ONLY=yes bash install/install.sh"
# Also preserve exposure on installations that predate the publishing file and only record the lack
# of a domain in .env.
rm "$O"
out="$(DESKVOICE_DOMAIN="" install)"
equal "legacy reinstall without publishing settings keeps port 80" "80:80 " "$(ports_published)"
# Update calls converge_entry and also leaves exposure unchanged.
before="$(cat "$O")"; converge_entry; equal "update keeps existing HTTP on port 80" "$before" "$(cat "$O")"
# Switch to local-only upon request, then keep the same local port on subsequent runs.
out="$(DESKVOICE_DOMAIN="" DESKVOICE_PANEL_LOCAL_ONLY=yes DESKVOICE_PANEL_PORT=3090 install)"; equal "fechar o painel a pedido: zero" 0 "$?"
equal "switch to loopback on the requested port when the operator closes public panel access" "127.0.0.1:3090:80 " "$(ports_published)"
free_ports
out="$(DESKVOICE_DOMAIN="" install)"
equal "reinstall keeps the local port already used by the tunnel" "127.0.0.1:3090:80 " "$(ports_published)"
before="$(cat "$O")"; converge_entry; equal "update preserves local-only publication" "$before" "$(cat "$O")"

# On reinstall without a password, make no sign-in attempt and state that it was not tested.
rm -f "$FAKE_DIR/login_stdin"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_OWNER_PASSWORD="" install)"; equal "reinstall without a password exits with status 0" 0 "$?"
contains "reinstall without a password states that sign-in was not tested" "$out" "Sign-in not tested: the owner account already exists"
lacks "reinstall without a password makes no verification claim" "$out" "Sign-in verified"
lacks "reinstall without a password does not declare readiness" "$out" "Ready to configure"
refuse "reinstall without a password attempts no sign-in" test -e "$FAKE_DIR/login_stdin"
# Test sign-in with the supplied password. If it is rejected, warn that it may have changed and do
# not claim readiness.
echo 'rejected|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "reinstall continues after rejecting a password the owner may have changed" 0 "$?"
contains "reinstall warns when the password is rejected" "$out" "Sign-in not verified"
lacks "reinstall with rejected password does not declare readiness" "$out" "Ready to configure"

# A failed sign-in with a new owner prevents the installer from declaring readiness.
fresh; echo 'rejected|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "rejected new owner sign-in exits with an error" 1 "$?"
contains "rejected new owner sign-in reports what failed" "$out" "the sign-in page rejected the new credentials"
contains "rejected new owner sign-in gives recovery steps" "$out" "bash install/reset-password.sh ana@exemplo.com.br"
lacks "new owner sign-in rejection prevents a readiness claim" "$out" "Ready to configure"
lacks "new owner sign-in rejection suppresses the panel announcement" "$out" "Dashboard:"
fresh; echo 'session|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "accepted login with invalid session exits with an error" 1 "$?"
contains "invalid session reports what failed" "$out" "the session was rejected on the next request"
lacks "invalid session prevents a readiness claim" "$out" "Ready to configure"
fresh; echo 'unreachable|ECONNREFUSED' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "unreachable sign-in page exits with an error" 1 "$?"
lacks "unreachable sign-in page prevents a readiness claim" "$out" "Ready to configure"
fresh; : > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "unresponsive sign-in probe exits with an error" 1 "$?"
fresh; echo 'limited|429' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "rate limiting finishes with sign-in unverified" 0 "$?"
contains "rate limiting explicitly reports that sign-in was not tested" "$out" "Sign-in not tested: the dashboard is rate-limiting attempts"
lacks "rate limiting prevents a readiness claim" "$out" "Ready to configure"

# When no published port responds, omit the address and skip sign-in.
fresh; printf 000 > "$FAKE_DIR/host_probe"
out="$(DESKVOICE_DOMAIN="" install)"; equal "unresponsive published port exits with an error" 1 "$?"
contains "identify the unresponsive published port" "$out" "http://127.0.0.1:3080) did not respond"
lacks "unresponsive published port prevents a readiness claim" "$out" "Ready to configure"
lacks "unresponsive published port suppresses the panel announcement" "$out" "Dashboard:"
refuse "unresponsive published port prevents attempting sign-in" test -e "$FAKE_DIR/login_stdin"

# A configured domain may be unreachable because DNS is propagating or the VPS cannot reach its own
# public address. Exit with status 0 and keep the external address unverified.
fresh; printf 000 > "$FAKE_DIR/outside_probe"; printf 308 > "$FAKE_DIR/host_probe"   # a 80 local redireciona para o HTTPS
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "unreachable domain exits with status 0" 0 "$?"
contains "unreachable domain gives a distinct result heading" "$out" "5 of 5 · Installed, but the public address is not reachable"
lacks "unreachable domain prevents a readiness claim" "$out" "Ready to configure"
contains "unreachable domain is not reported as usable" "$out" "Dashboard: https://voz.exemplo.com.br  (unreachable"
lacks "unreachable domain is not reported as verified" "$out" "Address verified"
contains "unreachable domain includes a likely cause" "$out" "voz.exemplo.com.br does not yet point to 203.0.113.10"
contains "unreachable domain explains that reinstall is unnecessary" "$out" "You do not need to reinstall"
contains "unreachable domain gives next steps" "$out" "Four dashboard steps to answer real calls"
contains "unreachable domain still tries sign-in through the internal entry point" "$out" "Sign-in verified"
check "unreachable domain checks local port 80" grep -q 'curl .*Host: voz.exemplo.com.br http://127.0.0.1/api/v1/system/health' "$FAKE_DIR/calls.log"
# If the certificate is not available and even the internal probe cannot sign in, report a warning
# instead of failing installation.
fresh; printf 000 > "$FAKE_DIR/outside_probe"; printf 308 > "$FAKE_DIR/host_probe"; echo 'unreachable|EPROTO' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "missing certificate and unreachable internal sign-in exits with status 0" 0 "$?"
contains "missing certificate reports that sign-in was not tested" "$out" "Sign-in not tested: without an HTTPS certificate"
contains "missing certificate gives a distinct result heading" "$out" "Installed, but the public address is not reachable"
# A rejected password for a newly created owner is a failure even if the external address is
# unreachable.
fresh; printf 000 > "$FAKE_DIR/outside_probe"; printf 308 > "$FAKE_DIR/host_probe"; echo 'rejected|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "unreachable external address and rejected sign-in exits with an error" 1 "$?"
# A configured domain with a failing local port indicates a broken installation.
fresh; printf 000 > "$FAKE_DIR/outside_probe"; printf 000 > "$FAKE_DIR/host_probe"
out="$(DESKVOICE_DOMAIN=voz.exemplo.com.br install)"; equal "domain with an unresponsive local port exits with an error" 1 "$?"
contains "domain with an unresponsive local port identifies the port" "$out" "did not respond on local port 80"
lacks "domain with an unresponsive local port suppresses the panel announcement" "$out" "Dashboard:"
refuse "domain with an unresponsive local port prevents sign-in attempts" test -e "$FAKE_DIR/login_stdin"

# A stopped installation can have an owner in its database and a different password in the supplied
# answers. Keep the existing owner and warn about the rejection without claiming the password was
# just set.
free_ports; fresh
out="$(DESKVOICE_DOMAIN="" install)"                      # instala
: > "$FAKE_DIR/running"; printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running_after_up"   # derruba tudo
rm -f "$FAKE_DIR/create_owner_stdin" "$FAKE_DIR/login_stdin"; echo 'rejected|401' > "$FAKE_DIR/login_probe"
out="$(DESKVOICE_DOMAIN="" DESKVOICE_OWNER_PASSWORD="$OTHER_PW" install)"; equal "stopped installation with an existing owner and different password exits with status 0" 0 "$?"
refuse "stopped installation does not recreate its owner" test -e "$FAKE_DIR/create_owner_stdin"
contains "stopped installation reports the existing owner" "$out" "The database already contains an owner account"
contains "stopped installation with a different password reports a warning" "$out" "Sign-in not verified"
lacks "stopped installation distinguishes an existing password from a newly set password" "$out" "the sign-in page rejected the new credentials"
lacks "stopped installation with a different password prevents a readiness claim" "$out" "Ready to configure"
lacks "stopped installation keeps the supplied password out of the output" "$out" "outra-senha-456"
finish
