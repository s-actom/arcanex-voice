#!/usr/bin/env bash
# healthcheck.sh reports one line per component and distinguishes missing configuration from a
# failure.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
H="$KIT/healthcheck.sh"
line() { printf '%s\n' "$out" | grep "$1" | head -n 1; }

# Fresh installation with all services up and both the line and engine still unconfigured.
out="$(bash "$H" 2>&1)"; equal "fresh installation without a line or key exits with status 0" 0 "$?"
equal "print one line for each of the 21 components" 21 "$(printf '%s\n' "$out" | grep -cE '^  (ok|warn|fail) ')"
for piece in Dashboard Database "Dashboard to database" "Dashboard sign-in" Asterisk "SIP modules" "Voice worker" Routines "Routines queue" "Phone line" "Voice engine" WhatsApp "Local UDP ports" Disk "Asterisk log" Firewall; do contains "include the result for $piece" "$out" "$piece"; done
contains "missing line is a warning" "$(line 'Phone line')" "warn"
contains "missing line warning gives the reason" "$(line 'Phone line')" "No phone line has been added"
contains "engine without a key is a warning" "$(line 'Voice engine')" "warn"
contains "port check explains what it cannot prove" "$(line 'Local UDP ports')" "verify that traffic passes through the provider"
lacks "show individual results instead of one success line" "$out" "all checks passed"

# A small Asterisk log passes. An oversized log from an uncapped version warns with a command to
# empty it. Measure the size inside the container. A large log does not fail the health check.
contains "small Asterisk log passes" "$(line 'Asterisk log')" "ok "
contains "show the log size" "$(line 'Asterisk log')" "3 MB in /var/log/asterisk"
# The first line from `docker logs -t` shows the start of log retention. If there is no line or it
# has no timestamp, keep the same success result without escalating it.
lacks "omit the retention start when no timestamped log is available" "$(line 'Asterisk log')" "date back to"
contains "keep healthy status and report the limit" "$(line 'Asterisk log')" "ok "
printf '%s\n' '2026-11-21T12:00:00.123456789Z   == Parsing /etc/asterisk/asterisk.conf' '2026-11-22T08:30:00.000000000Z     -- Executing [s@entrada:1]' > "$FAKE_DIR/asterisk_logs_t"
: > "$FAKE_DIR/calls.log"; out="$(bash "$H" 2>&1)"
contains "use the first timestamped log line as the retention start" "$(line 'Asterisk log')" "size-limited container output and date back to 2026-11-21 12:00 UTC"
contains "read the timestamp inside the Asterisk container" "$(cat "$FAKE_DIR/calls.log")" "logs -t cid-asterisk"
contains "... e segue ok" "$(line 'Asterisk log')" "ok "
printf '%s\n' 'Error response from daemon: configured logging driver does not support reading' > "$FAKE_DIR/asterisk_logs_t"
out="$(bash "$H" 2>&1)"
lacks "omit the retention start for an untimestamped line" "$(line 'Asterisk log')" "date back to"
contains "... e segue ok" "$(line 'Asterisk log')" "ok "
rm -f "$FAKE_DIR/asterisk_logs_t"; out="$(bash "$H" 2>&1)"
check "measure log size inside the Asterisk container" grep -q "exec -T asterisk du -sm /var/log/asterisk" "$FAKE_DIR/calls.log"
echo 1023 > "$FAKE_DIR/asterisk_log_mb"
contains "Asterisk log just below 1 GB passes" "$(bash "$H" 2>&1 | grep 'Asterisk log')" "ok "
# The threshold is inclusive: 1024 MB (1 GB) warns. Substituting `-gt` for `-ge` would miss the
# boundary.
echo 1024 > "$FAKE_DIR/asterisk_log_mb"
out="$(bash "$H" 2>&1)"
equal "Asterisk log at exactly 1 GB is a warning" "warn Asterisk log" "$(line 'Asterisk log' | awk '{ print $1, $2, $3 }')"
contains "report the measured size" "$(line 'Asterisk log')" "uses 1024 MB"
echo 9900 > "$FAKE_DIR/asterisk_log_mb"
out="$(bash "$H" 2>&1)"; equal "large Asterisk log exits with status 0" 0 "$?"
contains "large Asterisk log reports a warning" "$(line 'Asterisk log')" "warn"
contains "show the log size in the warning" "$(line 'Asterisk log')" "uses 9900 MB"
contains "name the current log location" "$(line 'Asterisk log')" "docker compose -f deploy/docker-compose.yml logs asterisk"
contains "give the command that frees space and say it deletes the log" "$(line 'Asterisk log')" "clearing the old log, run docker compose -f deploy/docker-compose.yml exec asterisk truncate -s 0 /var/log/asterisk/messages.log"
lacks "essential mode skips the log size check" "$(bash "$H" --essential 2>&1)" "Asterisk log"
printf 'du: /var/log/asterisk: No such file or directory' > "$FAKE_DIR/asterisk_log_mb"
contains "warn when size cannot be measured" "$(bash "$H" 2>&1 | grep 'Asterisk log')" "warn"
rm -f "$FAKE_DIR/asterisk_log_mb"
printf '%s\n' postgres panel voice routines caddy > "$FAKE_DIR/running"
contains "skip log size when Asterisk is stopped" "$(bash "$H" 2>&1 | grep 'Asterisk log')" "Asterisk is stopped. Start it before checking its log directory."
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
out="$(bash "$H" 2>&1)"

# No proxy from another system is normal. An existing network missing from publishing settings warns
# because installations before 0.11.0 lose that connection on recreate.
OV="$DESKVOICE_DEPLOY_DIR/docker-compose.override.yml"
cp "$OV" "$SANDBOX/override.before" 2>/dev/null || true
contains "another system’s proxy network is optional" "$(line 'Proxy network')" "does not use another system's proxy network"
printf '%s\n' deskcommcrm_caddy-sites > "$FAKE_DIR/networks"
out="$(bash "$H" 2>&1)"
contains "proxy network absent from publishing settings is a warning" "$(line 'Proxy network')" "warn"
contains "o aviso nomeia a rede" "$(line 'Proxy network')" "Network deskcommcrm_caddy-sites exists"
contains "warn to rerun the installer with the network specified" "$(line 'Proxy network')" "DESKVOICE_PROXY_NETWORK=deskcommcrm_caddy-sites bash install/install.sh"
contains "explain the possible consequence in the warning" "$(line 'Proxy network')" "If the dashboard uses that proxy"
bash "$H" --essential >/dev/null 2>&1; equal "proxy network warning does not fail essential checks" 0 "$?"
# The same network passes once install.sh records it in the publishing settings.
( source "$KIT/_common.sh"; DESKVOICE_PROXY_NETWORK=deskcommcrm_caddy-sites apply_entry caddy voz.exemplo.com.br ) >/dev/null 2>&1
out="$(bash "$H" 2>&1)"
contains "saved proxy network passes" "$(line 'Proxy network')" "Caddy joins deskcommcrm_caddy-sites"
lacks "saved proxy network omits the manual connection warning" "$(line 'Proxy network')" "is not saved"
# A recorded network missing from Docker prevents containers from starting the next time.
: > "$FAKE_DIR/networks"
out="$(bash "$H" 2>&1)"
contains "missing saved proxy network is a warning" "$(line 'Proxy network')" "warn"
contains "o aviso nomeia a rede gravada que sumiu" "$(line 'Proxy network')" "The saved network deskcommcrm_caddy-sites is missing"
lacks "do not claim that a missing saved network persists" "$(line 'Proxy network')" "survives"
bash "$H" --essential >/dev/null 2>&1; equal "missing saved proxy network does not fail essential checks" 0 "$?"
cp "$SANDBOX/override.before" "$OV" 2>/dev/null || true
rm -f "$FAKE_DIR/networks"

# A configured but broken line fails its component check without failing essential checks.
printf '%s\n' 'panel|ok|responding' 'trunk|fail|registration rejected by the carrier (401)' 'engine|ok|gemini-live' > "$FAKE_DIR/panel_health"
out="$(bash "$H" 2>&1)"; equal "broken line exits with status 2" 2 "$?"
contains "broken line is a failure" "$(line 'Phone line')" "fail "
contains "broken line shows the reason" "$(line 'Phone line')" "registration rejected by the carrier (401)"
bash "$H" --essential >/dev/null 2>&1; equal "broken line does not fail essential checks" 0 "$?"

# An engine key rejected during the last panel test fails its component check only. The health check
# reads the stored result. Without a session, the panel leaves out the engine, model, and date.
printf '%s\n' 'panel|ok|responding' 'trunk|ok|registered' 'engine|fail|A voice engine key failed its last test. That engine may reject calls. See the result in Settings → Artificial intelligence' > "$FAKE_DIR/panel_health"
out="$(bash "$H" 2>&1)"; equal "rejected key exits with status 2" 2 "$?"
contains "rejected key is a failure" "$(line 'Voice engine')" "fail "
contains "rejected key shows the reason" "$(line 'Voice engine')" "A voice engine key failed its last test"
contains "rejected key tells the operator where to check" "$(line 'Voice engine')" "Settings → Artificial intelligence"
bash "$H" --essential >/dev/null 2>&1; equal "rejected key does not fail essential checks" 0 "$?"

# Painel fora: essencial.
printf '%s\n' postgres asterisk voice routines caddy > "$FAKE_DIR/running"
out="$(bash "$H" 2>&1)"; equal "stopped panel exits with status 1" 1 "$?"
contains "stopped panel is a failure" "$(line 'Dashboard')" "fail"
contains "skip the line check when the panel is down" "$(line 'Phone line')" "The dashboard did not respond"
contains "skip sign-in verification when the panel is down" "$(line 'Dashboard sign-in')" "The dashboard did not respond"
contains "banco continua sendo conferido direto" "$(line 'Database')" "ok"
bash "$H" --essential >/dev/null 2>&1; equal "painel parado derruba a checagem essencial" 1 "$?"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"

# The panel process is running but unresponsive.
echo 'unreachable|fail|connect ECONNREFUSED 127.0.0.1:3000' > "$FAKE_DIR/panel_health"
out="$(bash "$H" 2>&1)"; equal "unresponsive panel exits with status 1" 1 "$?"
contains "unresponsive panel reports the error" "$(line 'Dashboard')" "ECONNREFUSED"
printf '%s\n' 'panel|ok|responding' 'trunk|ok|registered' 'engine|ok|gemini-live' > "$FAKE_DIR/panel_health"

# Read panel-to-database and routines-to-queue status from the panel health route, alongside the
# line and engine results.
ok_lines() { printf '%s\n' 'panel|ok|responding' 'database|ok|responding' 'routines|ok|up to date' 'trunk|ok|registered' 'engine|ok|gemini-live'; }
: > "$FAKE_DIR/calls.log"; ok_lines > "$FAKE_DIR/panel_health"
out="$(bash "$H" 2>&1)"; equal "painel e rotinas conectados: zero" 0 "$?"
check "read database and routines from the health endpoint" grep -q "'panel','database','routines','trunk','engine'" "$FAKE_DIR/calls.log"
contains "painel → banco ok" "$(line 'Dashboard to database')" "ok"
contains "rotinas → fila ok" "$(line 'Routines queue')" "ok"
ok_lines | sed 's/^database|ok|responding$/database|fail|the database did not respond to the dashboard/' > "$FAKE_DIR/panel_health"
out="$(bash "$H" 2>&1)"; equal "panel cannot reach a running Postgres: exit with status 1" 1 "$?"
contains "failure to reach the database is a panel failure" "$(line 'Dashboard to database')" "fail "
contains "failure to reach the database includes a reason" "$(line 'Dashboard to database')" "the database did not respond to the dashboard"
contains "Postgres remains healthy when the panel cannot reach it" "$(line 'Database')" "ok"
bash "$H" --essential >/dev/null 2>&1; equal "failure to reach the database fails essential mode and triggers update rollback" 1 "$?"

# An earlier rollback left the health route green while sign-in returned 500 (issue #392). Probe
# real sign-in with nonexistent credentials and require 401. A 5xx means the sign-in path is broken.
ok_lines > "$FAKE_DIR/panel_health"
out="$(bash "$H" 2>&1)"; equal "sign-in rejection for nonexistent credentials exits with status 0" 0 "$?"
contains "sign-in rejection passes the check" "$(line 'Dashboard sign-in')" "ok"
contains "successful sign-in probe states what it verified" "$(line 'Dashboard sign-in')" "rejected nonexistent credentials (HTTP 401)"
check "probe the panel’s sign-in endpoint" grep -q "127.0.0.1:3000/api/v1/auth/login" "$FAKE_DIR/calls.log"
echo 'login|500' > "$FAKE_DIR/login_health"
out="$(bash "$H" 2>&1)"; equal "a sign-in server error exits with status 1" 1 "$?"
contains "a sign-in server error fails the check" "$(line 'Dashboard sign-in')" "fail "
contains "show the sign-in server error status" "$(line 'Dashboard sign-in')" "server error (HTTP 500)"
contains "report that a server error prevents sign-in" "$(line 'Dashboard sign-in')" "even though the dashboard and database respond"
contains "panel health can pass when sign-in fails" "$(line 'Dashboard ')" "ok"
bash "$H" --essential >/dev/null 2>&1; equal "failed sign-in check fails essential mode and triggers update rollback" 1 "$?"
echo 'login|429' > "$FAKE_DIR/login_health"
out="$(bash "$H" 2>&1)"; equal "rate limiting sign-in does not fail the check" 0 "$?"
contains "rate-limited sign-in warns what remains unverified" "$(line 'Dashboard sign-in')" "warn"
contains "do not claim sign-in was verified when rate-limited" "$(line 'Dashboard sign-in')" "database access could not be verified"
echo 'login|400' > "$FAKE_DIR/login_health"
out="$(bash "$H" 2>&1)"; equal "rejected probe format does not fail the sign-in check" 0 "$?"
contains "rejected probe format produces a warning" "$(line 'Dashboard sign-in')" "warn"
contains "do not claim sign-in was verified when the probe format was rejected" "$(line 'Dashboard sign-in')" "before querying the database"
echo 'login|200' > "$FAKE_DIR/login_health"
out="$(bash "$H" 2>&1)"; equal "accepting nonexistent credentials exits with status 1" 1 "$?"
contains "accepting nonexistent credentials fails the sign-in check" "$(line 'Dashboard sign-in')" "accepted nonexistent credentials"
echo 'login|0|connect ECONNREFUSED 127.0.0.1:3000' > "$FAKE_DIR/login_health"
out="$(bash "$H" 2>&1)"; equal "unresponsive sign-in route exits with status 1" 1 "$?"
contains "unresponsive sign-in route gives the reason" "$(line 'Dashboard sign-in')" "ECONNREFUSED"
rm "$FAKE_DIR/login_health"
ok_lines > "$FAKE_DIR/panel_health"
ok_lines | sed 's/^routines|ok|up to date$/routines|fail|no routines worker is connected to the database and waiting for tasks/' > "$FAKE_DIR/panel_health"
out="$(bash "$H" 2>&1)"; equal "routines not listening for tasks exits with status 2" 2 "$?"
contains "routines not listening for tasks is a failure" "$(line 'Routines queue')" "fail "
contains "report why routines are not listening for tasks" "$(line 'Routines queue')" "no routines worker is connected"
contains "routines remain running despite failing the queue check" "$(line 'Routines ')" "ok"
bash "$H" --essential >/dev/null 2>&1; equal "routines queue failure does not trigger an essential-mode rollback" 0 "$?"
ok_lines | sed 's/^routines|ok|up to date$/routines|warn|the queue is behind/' > "$FAKE_DIR/panel_health"
contains "a delayed queue is a warning" "$(bash "$H" 2>&1 | grep 'Routines queue')" "warn"
echo 'unreachable|fail|connect ECONNREFUSED 127.0.0.1:3000' > "$FAKE_DIR/panel_health"
out="$(bash "$H" 2>&1)"
contains "skip panel database check if the panel does not respond" "$(line 'Dashboard to database')" "The dashboard did not respond"
contains "skip routines queue check if the panel does not respond" "$(line 'Routines queue')" "The dashboard did not respond"
ok_lines > "$FAKE_DIR/panel_health"

# Check each essential component individually.
echo 1 > "$FAKE_DIR/pg_isready_exit"; bash "$H" >/dev/null 2>&1; equal "database refusing connections exits with status 1" 1 "$?"; echo 0 > "$FAKE_DIR/pg_isready_exit"
echo 1 > "$FAKE_DIR/voice_exit"; out="$(bash "$H" 2>&1)"; equal "unresponsive voice worker exits with status 1" 1 "$?"; echo 0 > "$FAKE_DIR/voice_exit"
contains "unresponsive voice worker is a failure" "$(line 'Voice worker')" "fail"

# Asterisk answers commands, but voice cannot reach its ARI. No calls can be answered, so report an
# essential failure and its likely cause.
printf 'asterisk|fail|connect ECONNREFUSED 10.0.9.3:8088\n' > "$FAKE_DIR/voice_health"
out="$(bash "$H" 2>&1)"; equal "voice unable to reach Asterisk exits with status 1" 1 "$?"
contains "voice unable to reach Asterisk is a failure" "$out" "fail   Telephony control"
contains "show why voice cannot reach Asterisk" "$out" "ECONNREFUSED"
contains "suggest the likely reason voice cannot reach Asterisk" "$out" "may have missed its configuration"
bash "$H" --essential >/dev/null 2>&1; equal "voice unable to reach Asterisk fails essential checks" 1 "$?"
printf 'asterisk|ok|PJSIP 20.20.1\n' > "$FAKE_DIR/voice_health"
out="$(bash "$H" 2>&1)"; equal "voice connected to Asterisk exits with status 0" 0 "$?"
contains "health check passes if voice is connected to Asterisk" "$out" "ok     Telephony control"
# At startup, the pjproject module cap can leave the last PJSIP module stopped even though Asterisk
# responds. Installation and rollback require this check to pass. Match “Not Running” correctly
# despite it containing “Running”.
sip() { line 'SIP modules'; }
: > "$FAKE_DIR/calls.log"
out="$(bash "$H" 2>&1)"; equal "running SIP modules with a clean log exit with status 0" 0 "$?"
contains "running SIP modules pass the check" "$(sip)" "ok "
contains "report the number of running SIP modules" "$(sip)" "Running PJSIP modules: 17"
contains "report that the log is clean" "$(sip)" 'No "Too many modules" errors since startup'
check "query Asterisk for PJSIP modules once" test "$(grep -c "exec -T asterisk asterisk -rx module show like pjsip" "$FAKE_DIR/calls.log")" -eq 1
check "read the start time of the Asterisk container" grep -qx "inspect -f {{.State.StartedAt}} cid-asterisk" "$FAKE_DIR/calls.log"
check "read the log since the current start" grep -qx "logs --since 2026-11-21T12:00:00.123456789Z cid-asterisk" "$FAKE_DIR/calls.log"
printf '2026-11-21T13:14:15.5Z\n' > "$FAKE_DIR/asterisk_started"; : > "$FAKE_DIR/calls.log"; bash "$H" >/dev/null 2>&1
check "use the Docker start time for --since" grep -qx "logs --since 2026-11-21T13:14:15.5Z cid-asterisk" "$FAKE_DIR/calls.log"
rm "$FAKE_DIR/asterisk_started"
json="$(bash "$H" --json 2>&1)"
contains "json: sip_modules ok, essencial" "$json" '{"id":"sip_modules","name":"SIP modules","essential":true,"status":"ok",'
# Only NAT is stopped, as observed with the pinned image on one host.
echo res_pjsip_nat > "$FAKE_DIR/asterisk_pjsip_down"
out="$(bash "$H" 2>&1)"; equal "stopped NAT module alone exits with status 1" 1 "$?"
contains "stopped NAT module alone is a failure" "$(sip)" "fail "
contains "identify the stopped NAT module" "$(sip)" "Stopped PJSIP modules: res_pjsip_nat"
contains "explain the effect of the stopped NAT module" "$(sip)" "calls behind NAT can connect without audio"
contains "give a fix for the stopped NAT module" "$(sip)" 'Run bash install/install.sh. If the problem persists, look for "Too many modules" in docker compose -f deploy/docker-compose.yml logs asterisk'
contains "Asterisk itself stays healthy when only NAT stops" "$(line 'Asterisk ')" "ok "
json="$(bash "$H" --json 2>&1)"; equal "JSON with a stopped NAT module exits with status 1" 1 "$?"
contains "JSON marks sip_modules as failed" "$json" '{"id":"sip_modules","name":"SIP modules","essential":true,"status":"falha",'
contains "JSON includes exit code 1" "$json" '{"exit_code":1,'
bash "$H" --essential >/dev/null 2>&1; equal "stopped NAT module fails essential mode and triggers update rollback" 1 "$?"
# Only refer is stopped because a different module order left it without a slot.
echo res_pjsip_refer > "$FAKE_DIR/asterisk_pjsip_down"
out="$(bash "$H" 2>&1)"; equal "stopped refer module alone exits with status 1" 1 "$?"
contains "failed check names only the stopped refer module" "$(sip)" "Stopped PJSIP modules: res_pjsip_refer. Run"
lacks "stopped refer module check does not mention NAT" "$(sip)" "NAT"
contains "stopped refer module alone fails the check" "$(sip)" "fail "
# One stopped optional module still fails the check when the overflow affects a module outside the
# essential list.
echo res_pjsip_dlg_options > "$FAKE_DIR/asterisk_pjsip_down"
out="$(bash "$H" 2>&1)"; equal "one stopped optional module exits with status 1" 1 "$?"
contains "name the stopped optional module in the failure" "$(sip)" "Stopped PJSIP modules: res_pjsip_dlg_options"
lacks "describe the optional module as stopped" "$(sip)" "Missing"
echo res_pjsip_nat > "$FAKE_DIR/asterisk_pjsip_down"; echo res_pjsip_refer >> "$FAKE_DIR/asterisk_pjsip_down"
contains "dois parados: cita os dois" "$(bash "$H" 2>&1 | grep 'SIP modules')" "Stopped PJSIP modules: res_pjsip_nat, res_pjsip_refer."
rm "$FAKE_DIR/asterisk_pjsip_down"
# An essential module is absent, for example because of a mistaken noload or an image that lacks it.
echo res_pjsip_outbound_registration > "$FAKE_DIR/asterisk_pjsip_absent"
out="$(bash "$H" 2>&1)"; equal "missing essential module exits with status 1" 1 "$?"
contains "name the missing essential module in the failure" "$(sip)" "Missing essential PJSIP modules: res_pjsip_outbound_registration"
# noload leaves optional modules absent and should pass.
echo res_pjsip_dlg_options > "$FAKE_DIR/asterisk_pjsip_absent"
out="$(bash "$H" 2>&1)"; equal "missing optional module (noload) exits with status 0" 0 "$?"
contains "missing optional module passes and reports the count" "$(sip)" "Running PJSIP modules: 16"
rm "$FAKE_DIR/asterisk_pjsip_absent"
# Every module is running, but the current startup log contains a module overflow.
printf '%s\n' '[Nov 21 12:00:01] ERROR[1]: pjproject: <?>: Assert failed: !"Too many modules registered!"' > "$FAKE_DIR/asterisk_logs"
out="$(bash "$H" 2>&1)"; equal "overflow in the log alone exits with status 1" 1 "$?"
contains "log overflow fails the check and explains why" "$(sip)" 'The current startup log reports "Too many modules registered"'
lacks "log overflow does not report any stopped module" "$(sip)" "Stopped"
# The check sees an overflow only when its log level still reaches console output. Ensure the
# repository logger.conf retains that level.
overflow_level="$(sed -n 's/^\[[^]]*\] \([A-Z]*\)\[.*/\1/p' "$FAKE_DIR/asterisk_logs" | tr 'A-Z' 'a-z')"
equal "emit module overflow at ERROR level" error "$overflow_level"
contains "logger.conf keeps the overflow log level on the console" ",$(sed -n 's/^console => //p' "$REPO/deploy/asterisk/logger.conf")," ",$overflow_level,"
rm "$FAKE_DIR/asterisk_logs"
# Skip reading logs without a start time so a previous startup cannot fail the current one.
printf '' > "$FAKE_DIR/asterisk_started"; : > "$FAKE_DIR/calls.log"
out="$(bash "$H" 2>&1)"; equal "missing start time exits with status 0" 0 "$?"
contains "report that logs are skipped without a start time" "$(sip)" "Could not read the startup log"
lacks "skip logs without a start time" "$(cat "$FAKE_DIR/calls.log")" "logs --since"
rm "$FAKE_DIR/asterisk_started"
printf '%s\n' postgres panel voice routines caddy > "$FAKE_DIR/running"; bash "$H" >/dev/null 2>&1; equal "stopped Asterisk exits with status 1" 1 "$?"
lacks "omit SIP module status if Asterisk is stopped" "$(bash "$H" 2>&1)" "SIP modules"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"

# Local UDP ports.
: > "$FAKE_DIR/ss_udp"
out="$(bash "$H" 2>&1)"; equal "local port 5060 closed exits with status 2" 2 "$?"
contains "closed port 5060 fails the check" "$(line 'Local UDP ports')" "fail"
printf 'UNCONN 0 0 0.0.0.0:5060 0.0.0.0:*\n' > "$FAKE_DIR/ss_udp"
sed -i.bak 's/^rtpend=.*/rtpend=10100/' "$DESKVOICE_DEPLOY_DIR/asterisk/generated/rtp.conf"
out="$(bash "$H" 2>&1)"; equal "mismatched published audio range exits with status 2" 2 "$?"
contains "explain how a mismatched audio range causes a silent call" "$(line 'Local UDP ports')" "can connect without audio"
mv "$DESKVOICE_DEPLOY_DIR/asterisk/generated/rtp.conf.bak" "$DESKVOICE_DEPLOY_DIR/asterisk/generated/rtp.conf"

# The web entry point serves both the panel and browser voice at one address.
O="$DESKVOICE_DEPLOY_DIR/docker-compose.override.yml"
out="$(bash "$H" 2>&1)"; equal "entrada responding nos dois caminhos: zero" 0 "$?"
contains "report where the healthy entry point is published" "$(line 'Web entry point')" "80:80 443:443"
check "probe Caddy over HTTPS when a domain is configured" grep -q "exec -T panel node -e const m=require('https');" "$FAKE_DIR/calls.log"
check "use the domain on internal port 443" grep -q "host:'caddy',port:443,path:p,servername:'voz.exemplo.com.br'" "$FAKE_DIR/calls.log"
printf 'panel|200\nvoice|502\n' > "$FAKE_DIR/entry_probe"
out="$(bash "$H" 2>&1)"; equal "panel responds and voice does not: exit with status 2" 2 "$?"
contains "panel responds and voice does not: report failure" "$(line 'Web entry point')" "fail"
contains "panel responds and voice does not: report the cause" "$(line 'Web entry point')" "The dashboard responds, but /voice-ws cannot reach the voice service (HTTP 502)"
contains "panel responds and voice does not: explain what callers experience" "$(line 'Web entry point')" "Talk to the agent"
contains "panel remains healthy when voice fails" "$(line 'Dashboard ')" "ok"
bash "$H" --essential >/dev/null 2>&1; equal "browser voice failure does not trigger an essential-mode update rollback" 0 "$?"
printf 'panel|200\nvoice|404\n' > "$FAKE_DIR/entry_probe"
contains "/voice-ws routed to the panel fails the check with the reason" "$(bash "$H" 2>&1 | grep 'Web entry point')" "/voice-ws returned HTTP 404 instead of requesting a WebSocket connection"
printf 'panel|502\nvoice|426\n' > "$FAKE_DIR/entry_probe"
contains "Caddy unable to reach the panel fails the check" "$(bash "$H" 2>&1 | grep 'Web entry point')" "cannot reach the dashboard (HTTP 502)"
printf 'panel|erro ECONNREFUSED\nvoice|erro ECONNREFUSED\n' > "$FAKE_DIR/entry_probe"
contains "HTTPS timeout names the certificate and domain" "$(bash "$H" 2>&1 | grep 'Web entry point')" "The domain may still need to point to this VPS"
rm "$FAKE_DIR/entry_probe"
printf '%s\n' postgres asterisk panel voice routines > "$FAKE_DIR/running"
out="$(bash "$H" 2>&1)"; equal "stopped Caddy exits with status 2" 2 "$?"
contains "stopped Caddy fails the check and explains that external users cannot reach the panel" "$(line 'Web entry point')" "Caddy is stopped, so the dashboard is unreachable externally"
printf '%s\n' postgres asterisk panel voice routines caddy > "$FAKE_DIR/running"
cp "$O" "$SANDBOX/override.ok"
printf 'services:\n  panel:\n    ports:\n      - "127.0.0.1:3080:3000"\n  voice:\n    ports:\n      - "127.0.0.1:3081:8091"\n' > "$O"
contains "legacy two-port installation fails and asks the operator to reinstall" "$(bash "$H" 2>&1 | grep 'Web entry point')" "still publishes the dashboard and browser audio on separate ports"
rm "$O"
contains "missing publishing settings fails because the panel is unreachable externally" "$(bash "$H" 2>&1 | grep 'Web entry point')" "has no published port"
( source "$KIT/_common.sh"; apply_entry external "" 127.0.0.1 3080 ); : > "$FAKE_DIR/calls.log"
out="$(bash "$H" 2>&1)"; equal "a single responding local port exits with status 0" 0 "$?"
contains "report the single local port" "$(line 'Web entry point')" "127.0.0.1:3080:80"
check "probe the entry point over HTTP without a domain" grep -q "exec -T panel node -e const m=require('http');" "$FAKE_DIR/calls.log"
check "probe internal port 80" grep -q "host:'caddy',port:80,path:p" "$FAKE_DIR/calls.log"
cp "$SANDBOX/override.ok" "$O"

# Caddy must reject the agent route at the entry point with a bodyless 404. A 404 with a body came
# from the panel and indicates the pre-update Caddyfile remained mounted, as in the 0.1.0 upgrade.
lacks "no layer warning when Caddy rejects the agent route" "$(bash "$H" 2>&1 | grep 'Update agent')" "pre-update Caddyfile"
printf 'panel|200\nvoice|426\nagent|404|52\n' > "$FAKE_DIR/entry_probe"
out="$(bash "$H" 2>&1)"; equal "panel 404 on agent route is a warning and exits with status 0" 0 "$?"
contains "panel 404 marks the agent check as a warning" "$(line 'Update agent')" "warn"
contains "panel 404 identifies the panel as the rejecting layer" "$(line 'Update agent')" "The dashboard rejected the agent route instead of Caddy"
contains "panel 404 suggests restarting Caddy" "$(line 'Update agent')" "docker restart deskvoice-caddy-1"
contains "panel 404 leaves the entry point healthy without update rollback" "$(line 'Web entry point')" "ok"
printf 'panel|200\nvoice|426\nagent|401|30\n' > "$FAKE_DIR/entry_probe"
contains "reachable agent route warns with the status code" "$(bash "$H" 2>&1 | grep 'Update agent')" "returned HTTP 401"
rm "$FAKE_DIR/entry_probe"

# Check healthy installation output and its machine-readable form.
out="$(bash "$H" 2>&1)"; equal "healthy and configured system exits with status 0" 0 "$?"
lacks "healthy installation has no failures" "$out" "fail "
json="$(bash "$H" --json 2>&1)"
contains "JSON includes the exit code" "$json" '{"exit_code":0,"checks":['
contains "JSON includes the component status and detail" "$json" '{"id":"trunk","name":"Phone line","essential":false,"status":"ok","detail":"registered"}'
equal "JSON reports 21 components" 21 "$(printf '%s' "$json" | grep -o '"id":' | wc -l | tr -d ' ')"
if command -v python3 >/dev/null 2>&1; then check "output parses as JSON" python3 -c 'import json,sys; json.loads(sys.argv[1])' "$json"; fi
printf '%s\n' 'panel|ok|contains "quotes" and \backslash' 'trunk|ok|x' 'engine|ok|y' > "$FAKE_DIR/panel_health"
if command -v python3 >/dev/null 2>&1; then check "json: escapa aspas e barra" python3 -c 'import json,sys; json.loads(sys.argv[1])' "$(bash "$H" --json 2>&1)"; fi

# Check firewall rules for published ports. On a real installation, the restoration unit was removed
# or disabled and the installer rule was absent from the chain. After reboot, the ports were open
# and no check reported it.
rm -f "$FAKE_DIR/docker_user_unit"; : > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "missing firewall unit exits with status 0" 0 "$?"
contains "missing firewall unit warns how to persist a blocking rule" "$(line 'Firewall')" "warn"
contains "missing firewall unit gives the command to apply the rule" "$(line 'Firewall')" "docker-user.sh apply"
touch "$FAKE_DIR/docker_user_unit"
out="$(bash "$H" 2>&1)"; equal "enabled unit with empty chain exits with status 2" 2 "$?"
contains "enabled unit with empty chain fails the check" "$(line 'Firewall')" "fail"
contains "enabled unit with empty chain says the port accepts external traffic" "$(line 'Firewall')" "are reachable externally"
bash "$H" --essential >/dev/null 2>&1; equal "open firewall does not fail essential checks" 0 "$?"
printf '%s\n' '-A DOCKER-USER -o docker+ -p udp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5060 --ctdir ORIGINAL -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "enabled unit with rule in chain exits with status 0" 0 "$?"
contains "success counts the active rule" "$(line 'Firewall')" "1 rule from the install kit"
contains "rule in chain reports that the unit restores it at boot" "$(line 'Firewall')" "restores them at boot"
contains "JSON marks the firewall as nonessential" "$(bash "$H" --json 2>&1)" '{"id":"firewall","name":"Firewall","essential":false,"status":"ok"'
# An interface-qualified legacy --dport rule can coexist with the installer’s rule because apply
# does not replace it. The port is blocked but return audio still fails. Issue #653 measured this as
# one-way audio. Report a warning rather than success.
printf '%s\n' '-A DOCKER-USER -o docker+ -p udp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5060 --ctdir ORIGINAL -j DROP' '-A DOCKER-USER -i eth0 -p udp -m udp --dport 5060 -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "unit ligada, kit e --dport: zero" 0 "$?"
contains "kit and legacy --dport rules produce a warning" "$(line 'Firewall')" "warn"
contains "kit and legacy --dport rules count the kit rule" "$(line 'Firewall')" "1 rule from the install kit"
contains "kit e --dport: cita a regra antiga" "$(line 'Firewall')" "also contains the old --dport rule"
contains "kit and legacy --dport rules explain what the caller hears" "$(line 'Firewall')" "one-way audio"
contains "kit e --dport: aponta o show" "$(line 'Firewall')" "bash install/docker-user.sh show"
contains "kit and legacy --dport rules report that apply replaces only the exact old rule" "$(line 'Firewall')" "only the exact old rule"
contains "JSON warns about kit and legacy --dport rules" "$(bash "$H" --json 2>&1)" '{"id":"firewall","name":"Firewall","essential":false,"status":"aviso"'
# A rule with --ctorigdstport belongs to the installer even when it also contains --dport. Without
# that check, we would incorrectly warn about a legacy rule.
printf '%s\n' '-A DOCKER-USER -p udp -m udp --dport 5060 -m conntrack --ctorigdstport 5060 --ctdir ORIGINAL -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "enabled unit with a kit --dport rule exits with status 0" 0 "$?"
contains "kit rule with --dport passes" "$(line 'Firewall')" "ok"
contains "a kit rule with --dport counts as a kit rule" "$(line 'Firewall')" "1 rule from the install kit"
lacks "kit rule with --dport does not count as legacy" "$(line 'Firewall')" "regra antiga"
contains "JSON passes a kit rule with --dport" "$(bash "$H" --json 2>&1)" '{"id":"firewall","name":"Firewall","essential":false,"status":"ok"'
# A chain with only the old --dport rule blocks the port but breaks return audio. Identify the rule
# as old and suggest replacing it without claiming the port is open externally.
printf '%s\n' '-A DOCKER-USER -p udp -m udp --dport 5060 -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "enabled unit with only --dport exits with status 2" 2 "$?"
contains "only legacy --dport rule fails the check" "$(line 'Firewall')" "fail"
contains "only --dport rule is identified as legacy" "$(line 'Firewall')" "only the old --dport rule"
contains "only --dport rule explains what the caller hears" "$(line 'Firewall')" "one-way audio"
contains "only --dport rule suggests apply for replacement" "$(line 'Firewall')" "docker-user.sh apply"
contains "only --dport rule suggests show for inspection" "$(line 'Firewall')" "bash install/docker-user.sh show"
contains "apply replaces only the exact old rule when only --dport exists" "$(line 'Firewall')" "only the exact old rule"
lacks "legacy --dport rule is not reported as accepting outside traffic" "$(line 'Firewall')" "are reachable externally"
# With the unit disabled or removed, the existing rule blocks ports now but will not restore them at
# boot. If the unit file exists, do not claim the install never blocked the ports.
FW_UNIT="$DESKVOICE_SYSTEMD_DIR/deskvoice-docker-user.service"
rm -f "$FAKE_DIR/docker_user_unit"
printf '%s\n' '[Service]' 'ExecStart=/bin/bash /opt/deskvoice/install/docker-user.sh apply 5060/udp' > "$FW_UNIT"
printf '%s\n' '-A DOCKER-USER -o docker+ -p udp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5060 --ctdir ORIGINAL -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "disabled unit with rule in chain exits with status 0" 0 "$?"
contains "disabled unit produces a warning" "$(line 'Firewall')" "warn"
contains "disabled unit reports ports blocked now but not at boot" "$(line 'Firewall')" "currently blocked by 1 rule, but deskvoice-docker-user.service is disabled"
contains "disabled unit suggests re-enabling it" "$(line 'Firewall')" "sudo systemctl enable --now deskvoice-docker-user.service"
lacks "disabled unit does not claim ports have never been blocked" "$(line 'Firewall')" "Published ports have no install kit rule"
printf '%s\n' '-A DOCKER-USER -o docker+ -p udp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5060 --ctdir ORIGINAL -j DROP' '-A DOCKER-USER -i eth0 -p udp -m udp --dport 5060 -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "unit desligada, kit e --dport: zero" 0 "$?"
contains "disabled unit with kit and --dport reports ports blocked now but not at boot" "$(line 'Firewall')" "deskvoice-docker-user.service is disabled"
contains "unit desligada, kit e --dport: cita a regra antiga" "$(line 'Firewall')" "also contains the old --dport rule"
contains "unit desligada, kit e --dport: aponta o show" "$(line 'Firewall')" "bash install/docker-user.sh show"
: > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "disabled unit with empty chain exits with status 0, as on main" 0 "$?"
contains "disabled unit with empty chain produces a warning" "$(line 'Firewall')" "warn"
contains "disabled unit with empty chain reports that external connections are accepted" "$(line 'Firewall')" "accept external connections"
lacks "disabled unit with empty chain does not claim ports have never been blocked" "$(line 'Firewall')" "Published ports have no install kit rule"
# With a saved disabled unit and only the old rule in the chain, the port is blocked and return
# audio fails. Identify the legacy rule without claiming the port is open externally.
printf '%s\n' '-A DOCKER-USER -p udp -m udp --dport 5060 -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "disabled unit with only --dport exits with status 0 as on main" 0 "$?"
contains "disabled unit with only --dport produces a warning" "$(line 'Firewall')" "warn"
contains "disabled unit with only --dport is reported as saved and disabled" "$(line 'Firewall')" "is installed but disabled"
contains "disabled unit with only --dport is identified as legacy" "$(line 'Firewall')" "only the old --dport rule"
contains "disabled unit with only --dport suggests apply for replacement" "$(line 'Firewall')" "docker-user.sh apply"
contains "disabled unit with only --dport suggests show for inspection" "$(line 'Firewall')" "bash install/docker-user.sh show"
contains "apply replaces only the exact old rule when the unit is disabled and only --dport exists" "$(line 'Firewall')" "only the exact old rule"
lacks "disabled unit with only --dport does not claim the port accepts outside traffic" "$(line 'Firewall')" "accept external connections"
rm -f "$FW_UNIT"; printf '%s\n' '-A DOCKER-USER -o docker+ -p udp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5060 --ctdir ORIGINAL -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "removed unit with rule still in chain exits with status 0" 0 "$?"
contains "removed unit reports ports blocked now but not at boot" "$(line 'Firewall')" "deskvoice-docker-user.service is missing"
contains "removed unit suggests apply to write the unit" "$(line 'Firewall')" "docker-user.sh apply"
lacks "removed unit does not claim ports have never been blocked" "$(line 'Firewall')" "Published ports have no install kit rule"
# With the unit removed, both installer and legacy --dport rules block ports now but will not
# restore them at boot. Also identify the legacy rule that blocks return audio.
printf '%s\n' '-A DOCKER-USER -o docker+ -p udp -m physdev ! --physdev-is-bridged -m conntrack --ctorigdstport 5060 --ctdir ORIGINAL -j DROP' '-A DOCKER-USER -i eth0 -p udp -m udp --dport 5060 -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "unit apagada, kit e --dport: zero" 0 "$?"
contains "removed unit with kit and --dport produces a warning" "$(line 'Firewall')" "warn"
contains "removed unit with kit and --dport reports ports blocked now but not at boot" "$(line 'Firewall')" "currently blocked by 1 rule, but deskvoice-docker-user.service is missing"
contains "removed unit with kit and --dport suggests apply to write the unit" "$(line 'Firewall')" "To keep them blocked at boot, run bash install/docker-user.sh apply"
contains "unit apagada, kit e --dport: cita a regra antiga" "$(line 'Firewall')" "also contains the old --dport rule"
contains "removed unit with kit and --dport explains what the caller hears" "$(line 'Firewall')" "one-way audio"
contains "unit apagada, kit e --dport: aponta o show" "$(line 'Firewall')" "bash install/docker-user.sh show"
contains "removed unit with kit and --dport reports that apply replaces only the exact old rule" "$(line 'Firewall')" "only the exact old rule"
lacks "removed unit with kit and --dport does not claim ports have never been blocked" "$(line 'Firewall')" "Published ports have no install kit rule"
# Without the unit and with only the old rule, warn that the installation never saved a unit.
# Identify the old rule without claiming the existing rule leaves ports open.
printf '%s\n' '-A DOCKER-USER -p udp -m udp --dport 5060 -j DROP' > "$FAKE_DIR/iptables_DOCKER-USER"
out="$(bash "$H" 2>&1)"; equal "missing unit with only --dport exits with status 0" 0 "$?"
contains "missing unit with only --dport produces a warning" "$(line 'Firewall')" "warn"
contains "missing unit with only --dport is identified as legacy" "$(line 'Firewall')" "Published ports have only the old --dport rule"
contains "missing unit with only --dport explains what the caller hears" "$(line 'Firewall')" "one-way audio"
contains "missing unit with only --dport suggests apply for replacement" "$(line 'Firewall')" "docker-user.sh apply"
contains "missing unit with only --dport suggests show for inspection" "$(line 'Firewall')" "bash install/docker-user.sh show"
contains "apply replaces only the exact old rule when the unit is missing and only --dport exists" "$(line 'Firewall')" "only the exact old rule"
lacks "missing unit with only --dport does not report ports as unblocked" "$(line 'Firewall')" "Published ports have no install kit rule"
# If a non-root PATH omits iptables (Debian uses /usr/sbin), suggest sudo rather than reporting
# “iptables is unavailable”. If root cannot find it, report its absence. The fake id selects the
# user for each case.
NOIPT="$SANDBOX/noipt"; mkdir -p "$NOIPT"; REAL_ID="$(command -v id)"
for f in "$TEST_DIR"/fake/*; do [ "${f##*/}" = iptables ] || ln -sf "$f" "$NOIPT/"; done
printf '#!/usr/bin/env bash\nif [ "${1:-}" = -u ]; then echo "$FAKE_UID"; else exec %s "$@"; fi\n' "$REAL_ID" > "$NOIPT/id"; chmod +x "$NOIPT/id"
NOIPT_PATH="$NOIPT"; IFS=: read -ra fw_dirs <<< "$PATH"
for d in "${fw_dirs[@]}"; do [ "$d" = "$TEST_DIR/fake" ] || [ -x "$d/iptables" ] || NOIPT_PATH="$NOIPT_PATH:$d"; done
out="$(FAKE_UID=1000 PATH="$NOIPT_PATH" bash "$H" 2>&1)"
contains "warn when non-root PATH does not include iptables" "$(line 'Firewall')" "warn"
contains "suggest sudo when non-root PATH does not include iptables" "$(line 'Firewall')" "Run sudo bash install/healthcheck.sh"
contains "point to /usr/sbin when non-root PATH does not include iptables" "$(line 'Firewall')" "/usr/sbin/iptables"
lacks "do not report iptables missing just because non-root PATH omits it" "$(line 'Firewall')" "iptables is unavailable"
out="$(FAKE_UID=0 PATH="$NOIPT_PATH" bash "$H" 2>&1)"
contains "report iptables absent if root cannot find it" "$(line 'Firewall')" "iptables is unavailable"
rm -f "$FAKE_DIR/docker_user_unit"; : > "$FAKE_DIR/iptables_DOCKER-USER"

rm "$DESKVOICE_DEPLOY_DIR/app.env"
out="$(bash "$H" 2>&1)"; equal "missing installation exits with an error" 1 "$?"
contains "missing installation suggests the install command" "$out" "bash install/install.sh"
finish
