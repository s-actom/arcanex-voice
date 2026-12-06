#!/usr/bin/env bash
# The installer creates WaCalls credentials and passes them to its users. WaCalls has a separate
# profile. The agent enables or disables it from the third panel boolean (`whatsappCalls`) without
# changing WhatsApp QR code service.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"; E="$D/.env"; A="$D/app.env"; C="$REPO/deploy/docker-compose.yml"
export DESKVOICE_HEALTH_TIMEOUT=0
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"; cp "$FAKE_DIR/counts_backup" "$FAKE_DIR/counts_restore"
position() { grep -n -- "$1" "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1; }

# The installer generates the WaCalls credentials.
token="$(env_get "$E" WACALLS_API_TOKEN)"; user="$(env_get "$E" WACALLS_ADMIN_USER)"; pass="$(env_get "$E" WACALLS_ADMIN_PASSWORD)"
check "installer generates the WaCalls token" test "${#token}" = 64
check "create the administrator username too" test -n "$user"
check "installer generates the administrator password" test "${#pass}" = 48
lacks "keep these credentials out of app.env, which the migration service also receives" "$(cat "$A")" "WACALLS_"
( source "$KIT/_common.sh"; write_env_files "https://voz.exemplo.com.br" 203.0.113.10 voz.exemplo.com.br 10000 10200 )
equal "rerunning the installer preserves all credentials" "$token $user $pass" "$(env_get "$E" WACALLS_API_TOKEN) $(env_get "$E" WACALLS_ADMIN_USER) $(env_get "$E" WACALLS_ADMIN_PASSWORD)"
equal "write no duplicate keys in .env" "" "$(sed 's/=.*//' "$E" | sort | uniq -d)"
check "redact the token from output" test "$(printf 'x %s y\n' "$token" | mask_secrets)" = "x *** y"
check "redact the password too" test "$(printf 'x %s y\n' "$pass" | mask_secrets)" = "x *** y"
( source "$KIT/_common.sh"; if ensure_wacalls; then exit 0; else exit 1; fi ); equal "ensure_wacalls reports existing credentials" 1 "$?"
env_unset "$E" WACALLS_ADMIN_PASSWORD
( source "$KIT/_common.sh"; if ensure_wacalls; then exit 0; else exit 1; fi ); equal "ensure_wacalls creates and reports only the missing credential" "0 $token" "$? $(env_get "$E" WACALLS_API_TOKEN)"

# ── O Compose ──
block="$(awk '/^  wacalls:/ { on = 1; next } on && /^  [a-z-]+:/ { on = 0 } on' "$C")"
contains "the WaCalls profile keeps it off by default" "$block" 'profiles: ["whatsapp-calls"]'
vendor="$REPO/deploy/wacalls"
source_hash="$(sha256_of "$vendor/source.tar.gz")"
equal "the vendored archive matches its committed checksum" "$source_hash" "$(awk '{print $1}' "$vendor/source.sha256")"
recipe_hash="$(cat "$vendor/Dockerfile" "$vendor/go.mod" "$vendor/go.sum" "$vendor/package-lock.json" | openssl dgst -sha256 | awk '{print substr($NF,1,12)}')"
source_hash="$(printf '%s' "$source_hash" | cut -c1-12)"
local_ref="localhost/deskvoice-wacalls:$source_hash-$recipe_hash"
contains "the image tag identifies both source and Dockerfile" "$block" "image: $local_ref"
contains "only the vendored build context supplies WaCalls" "$block" "build: ./wacalls"
contains "the runtime never pulls the WaCalls image" "$block" "pull_policy: never"
lacks "publish no TCP or UDP ports" "$block" "ports:"
lacks "leave UDP media port selection dynamic in this slice" "$block" "WACALLS_WEBRTC_UDP_PORT"
lacks "use the voice process as the media peer on the internal network and advertise no public IP" "$block" "WACALLS_PUBLIC_IP"
lacks "WaCalls does not load app.env" "$block" "env_file"
contains "WaCalls has a memory cap" "$block" "mem_limit: 256m"
contains "cap calls per number at the inbound limit and retain the database in its volume" "$block" 'command: ["-addr=:8080", "-db=/data/wacalls.db", "-max-calls-per-session=50"]'
contains "o pareamento mora num volume nomeado" "$block" "wacalls-data:/data"
contains "attach WaCalls only to the internal network" "$block" "networks: [internal]"
contains "WaCalls uses the common logging configuration" "$block" "logging: *logging"
services_with() { awk -v key="$1" '/^  [a-z-]+:/ { s = $1 } index($0, key ": \"${" key ":-}\"") { print s }' "$C" | tr -d ':' | tr '\n' ' '; }
equal "only voice and WaCalls receive the token" "voice wacalls " "$(services_with WACALLS_API_TOKEN)"
equal "only WaCalls receives the administrator username" "wacalls " "$(services_with WACALLS_ADMIN_USER)"
equal "only WaCalls receives the administrator password" "wacalls " "$(services_with WACALLS_ADMIN_PASSWORD)"
equal "other services start without waiting for WaCalls" "" "$(grep -n 'wacalls: { condition' "$C")"
equal "the kit removes only the locally built image in Compose" "$local_ref" "$(wacalls_image_ref)"

# WaCalls is absent by default.
profile_calls() { grep -c -- '--profile whatsapp-calls' "$FAKE_DIR/calls.log"; }
equal "fresh installation leaves WhatsApp calling disabled" "" "$(env_get "$E" DESKVOICE_WHATSAPP_CALLS)"
env_unset "$E" WACALLS_API_TOKEN; env_unset "$E" WACALLS_ADMIN_USER; env_unset "$E" WACALLS_ADMIN_PASSWORD; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.3.0 --yes 2>&1)"; equal "updating from a version without WaCalls exits with status 0" 0 "$?"
check "upgrade adds the token automatically" test -n "$(env_get "$E" WACALLS_API_TOKEN)"
equal "updating with WaCalls disabled skips pulling the image" 0 "$(grep -c 'build -q wacalls' "$FAKE_DIR/calls.log")"
equal "WaCalls disabled keeps its profile out of all commands" 0 "$(profile_calls)"
lacks "keep the token out of updater output" "$out" "$(env_get "$E" WACALLS_API_TOKEN)"
env_unset "$E" WACALLS_API_TOKEN; : > "$FAKE_DIR/calls.log"
bash "$KIT/update.sh" --to 0.3.0 --yes >/dev/null 2>&1; equal "same version without the token exits with status 0" 0 "$?"
check "same version without the token generates it" test -n "$(env_get "$E" WACALLS_API_TOKEN)"
equal "same version without the token recreates services that receive the credentials" 1 "$(grep -c ' up -d$' "$FAKE_DIR/calls.log")"

H="$KIT/healthcheck.sh"
line() { printf '%s\n' "$out" | grep "$1" | head -n 1; }
out="$(bash "$H" 2>&1)"; equal "uninstalled service exits with status 0" 0 "$?"
contains "uninstalled service passes the health check and gives installation instructions" "$(line 'WhatsApp calls')" "Not installed"

# The agent toggles WaCalls using the third panel boolean.
S="$D/agent"
agent() { bash "$KIT/agent.sh" 2>&1; }
fresh() { rm -f "$FAKE_DIR"/agent_call.* "$FAKE_DIR/agent_replies"; : > "$FAKE_DIR/calls.log"; }
said() { sed -n "${2}p" "$FAKE_DIR/agent_call.$1" 2>/dev/null; }   # said <call> <line>. Lines 13 to 17 are for WaCalls.
calls_made() { n=0; while [ -e "$FAKE_DIR/agent_call.$((n + 1))" ]; do n=$((n + 1)); done; echo "$n"; }
up_count() { grep -cx "$1" "$FAKE_DIR/running"; }
export DESKVOICE_MEMINFO="$SANDBOX/meminfo"
plenty() { echo 20000 > "$FAKE_DIR/df_free_mb"; printf 'MemTotal: 8000000 kB\nMemAvailable: 6000000 kB\n' > "$DESKVOICE_MEMINFO"; }
plenty

fresh; printf 'update=false whatsapp=false\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null; equal "panel without the third field still finishes the run" 0 "$?"
equal "panel without the third field checks WaCalls state without changing it" 0 "$(grep -cE 'build -q wacalls|up -d|rm -sf wacalls|image rm' "$FAKE_DIR/calls.log")"
equal "the agent reports an absent service to the panel" absent "$(said 1 13)"

for forged in 'update=false whatsapp=false whatsappCalls=unknown' 'update=false whatsapp=false whatsappCalls=yes' 'update=false whatsapp=false whatsappCalls=true; curl evil' 'update=false whatsapp=false whatsappCalls=ghcr.io/evil:latest'; do
  fresh; printf '%s\n' "$forged" > "$FAKE_DIR/agent_replies"; agent >/dev/null 2>&1
  equal "\"$forged\" does not start WaCalls" 0 "$(grep -cE 'build -q wacalls|up -d' "$FAKE_DIR/calls.log")"
  equal "\"$forged\" does not enable the profile" "" "$(env_get "$E" DESKVOICE_WHATSAPP_CALLS)"
done

# When enabled, check disk space, pull the Compose image, and start only wacalls. Leave WAHA
# unchanged.
fresh; printf 'update=false whatsapp=false whatsappCalls=true\nupdate=false whatsapp=false whatsappCalls=true\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null; equal "sim: a passada termina bem" 0 "$?"
check "enabled: pull the image before starting the service" test "$(position ' build -q wacalls$')" -lt "$(position ' up -d wacalls$')"
equal "enabled: the panel supplies no image. Pull names only the service" 1 "$(grep -c -- '--profile whatsapp-calls build -q wacalls$' "$FAKE_DIR/calls.log")"
equal "enabled: start only wacalls without recreating the other services" 0 "$(grep -c ' up -d$' "$FAKE_DIR/calls.log")"
equal "enabled: WaCalls runs while WAHA stays off" "1 0" "$(up_count wacalls) $(up_count waha)"
equal "enabled: save only the WaCalls marker" "on " "$(env_get "$E" DESKVOICE_WHATSAPP_CALLS) $(env_get "$E" DESKVOICE_WHATSAPP)"
equal "enabled: report running on the second contact" "2 running absent" "$(calls_made) $(said 2 13) $(said 2 8)"
contains "enabled: record the action in the agent log" "$(cat "$S/agent.log")" "WhatsApp calls service is running"
: > "$FAKE_DIR/calls.log"; dc ps -q panel >/dev/null
equal "service marker includes the profile in all kit commands" 1 "$(profile_calls)"
fresh; printf 'update=false whatsapp=false whatsappCalls=true\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "enabled and already running: do nothing and contact the panel once" "0 1" "$(grep -cE 'build -q wacalls|up -d' "$FAKE_DIR/calls.log") $(calls_made)"

out="$(bash "$H" 2>&1)"; equal "instalado e respondendo: zero" 0 "$?"
contains "installed and responding passes the health check" "$(line 'WhatsApp calls')" "Installed and responding"
touch "$FAKE_DIR/wacalls_down"
out="$(bash "$H" 2>&1)"; equal "installed but unresponsive exits with status 2" 2 "$?"
contains "installed but unresponsive fails and gives the log command" "$(line 'WhatsApp calls')" "--profile whatsapp-calls logs --tail 50 wacalls"
bash "$H" --essential >/dev/null 2>&1; equal "WaCalls failure does not trigger an essential-mode update rollback" 0 "$?"
rm -f "$FAKE_DIR/wacalls_down"

# With WaCalls enabled, pull its image before touching the database during an update.
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.5.0 --yes 2>&1)"; equal "update with WaCalls enabled exits with status 0" 0 "$?"
check "pull the WaCalls image before touching the database" test "$(position ' build -q wacalls$')" -lt "$(position 'run --rm migrate')"
contains "start WaCalls alongside the other services" "$(grep ' up -d --remove-orphans$' "$FAKE_DIR/calls.log" | head -n 1)" "--profile whatsapp-calls"
touch "$FAKE_DIR/wacalls_build_fail"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.6.0 --yes 2>&1)"; equal "failed WaCalls image pull exits with an error" 1 "$?"
contains "identify the failed image pull" "$out" "Could not build the WhatsApp calls image (WaCalls)"
equal "leave the database untouched" 0 "$(grep -c 'run --rm migrate' "$FAKE_DIR/calls.log")"
rm -f "$FAKE_DIR/wacalls_build_fail"

# All live owners keep their pairing data. Restoring to a fresh VPS must prepare the image
# before working on the database if the backup enables calls.
saved="$(bash "$KIT/backup.sh" 2>/dev/null | tail -n 1)"
env_unset "$E" DESKVOICE_WHATSAPP_CALLS
touch "$FAKE_DIR/wacalls_build_fail"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/restore.sh" "$saved" --with-config --yes 2>&1)"; equal "restore refuses to continue when the enabled service cannot build" 1 "$?"
contains "restore identifies its optional build failure" "$out" "Could not build the WhatsApp calls image"
equal "restore build failure leaves the database alone" 0 "$(grep -c 'pg_restore' "$FAKE_DIR/calls.log")"
rm -f "$FAKE_DIR/wacalls_build_fail"
env_set "$E" DESKVOICE_WHATSAPP_CALLS on

# When disabled, remove only WaCalls resources. Keep the pairing volume and leave WAHA running if
# present.
echo waha >> "$FAKE_DIR/running"; env_set "$E" DESKVOICE_WHATSAPP on; echo waha > "$FAKE_DIR/waha_image"
fresh; printf 'update=false whatsapp=true whatsappCalls=false\nupdate=false whatsapp=true whatsappCalls=false\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null; equal "disabled: the agent run finishes successfully" 0 "$?"
equal "disabled: stop and remove the WaCalls container" 1 "$(grep -c ' rm -sf wacalls$' "$FAKE_DIR/calls.log")"
equal "disabled: remove the pinned WaCalls image by digest" 1 "$(grep -cx -- "image rm $(wacalls_image_ref)" "$FAKE_DIR/calls.log")"
equal "disabled: preserve volumes and skip blanket cleanup" 0 "$(grep -cE ' volume rm| down | rm -sfv| -v |prune|rmi' "$FAKE_DIR/calls.log")"
equal "disabled: keep WAHA and its image" "1 0 on" "$(up_count waha) $(grep -c 'rm -sf waha' "$FAKE_DIR/calls.log") $(env_get "$E" DESKVOICE_WHATSAPP)"
check "disabled: leave the WAHA image on disk" test -e "$FAKE_DIR/waha_image"
equal "disabled: remove WaCalls and its marker" "0 " "$(up_count wacalls) $(env_get "$E" DESKVOICE_WHATSAPP_CALLS)"
equal "disabled: report an absent service to the panel" "absent running" "$(said 2 13) $(said 2 8)"
grep -vx waha "$FAKE_DIR/running" > "$FAKE_DIR/running.next"; mv "$FAKE_DIR/running.next" "$FAKE_DIR/running"; env_unset "$E" DESKVOICE_WHATSAPP; rm -f "$FAKE_DIR/waha_image"

# Check resource requirements before pulling the image.
echo 1100 > "$FAKE_DIR/df_free_mb"
fresh; printf 'update=false whatsapp=false whatsappCalls=true\nupdate=false whatsapp=false whatsappCalls=true\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null; equal "insufficient disk space does not abort the agent run" 0 "$?"
equal "insufficient disk space pulls nothing and leaves the profile disabled" "0 " "$(grep -c 'build -q wacalls' "$FAKE_DIR/calls.log") $(env_get "$E" DESKVOICE_WHATSAPP_CALLS)"
equal "insufficient disk space reports the error code and available and required space" "failed no_disk 1100 5120" "$(said 2 13) $(said 2 14) $(said 2 16) $(said 2 17)"
check "insufficient disk space records the failure for WaCalls only" test -s "$S/whatsapp-calls-failure" -a ! -e "$S/whatsapp-failure"
echo 5120 > "$FAKE_DIR/df_free_mb"; touch -t 202001010000 "$S/whatsapp-calls-failure"
printf 'MemTotal: 2000000 kB\nMemAvailable: 200000 kB\n' > "$DESKVOICE_MEMINFO"
fresh; printf 'update=false whatsapp=false whatsappCalls=true\nupdate=false whatsapp=false whatsappCalls=true\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "minimum disk space and low memory allow installation with a warning" "1 running low_memory" "$(up_count wacalls) $(said 2 13) $(said 2 15)"
contains "low memory is logged with the service memory cap" "$(cat "$S/agent.log")" "below the WhatsApp calls service limit of 256 MB"
plenty

# Simultaneous requests in one reply converge both services.
fresh; printf 'update=false whatsapp=false whatsappCalls=false\nupdate=false whatsapp=false whatsappCalls=false\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
fresh; printf 'update=false whatsapp=true whatsappCalls=true\nupdate=false whatsapp=true whatsappCalls=true\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "sim para os dois: os dois sobem" "1 1" "$(up_count waha) $(up_count wacalls)"
equal "both enabled: report both services running on the second contact" "running running" "$(said 2 8) $(said 2 13)"

# Run the actual JavaScript used to contact the panel when Node is available.
if command -v node >/dev/null 2>&1; then
  speak_js="$(awk "/^SPEAK_JS='/ { on = 1; sub(/^SPEAK_JS='/, \"\") } on { print } on && /\\}\\)'\$/ { exit }" "$KIT/agent.sh" | sed "\$ s/'\$//")"
  reads() {  # reads <data da resposta, em JavaScript> → a linha que o agente leria
    printf 'tok\n0.5.0\n\n\n\n\n\nabsent\n\n\n\n\nfailed\nno_disk\n\n1100\n1200\n\nsaída\n' | node -e "globalThis.fetch=async(u,o)=>{process.stderr.write(o.body);return{ok:true,status:200,json:async()=>({ok:true,data:$1})}};$speak_js" 2>"$SANDBOX/sent"
  }
  equal "JS reads three booleans" "update=false whatsapp=false whatsappCalls=true" "$(reads '{update:false,whatsapp:false,whatsappCalls:true}')"
  equal "JS treats a reply without a third field as unknown" "update=false whatsapp=true whatsappCalls=unknown" "$(reads '{update:false,whatsapp:true}')"
  equal "JS never treats a string in place of a boolean as enable" "update=false whatsapp=false whatsappCalls=unknown" "$(reads '{update:false,whatsapp:false,whatsappCalls:"true"}')"
  contains "JS reports WaCalls status as a known code in the WaCalls field" "$(cat "$SANDBOX/sent")" '"whatsappCalls":{"state":"failed","reason":"no_disk","freeDiskMb":1100,"neededDiskMb":1200}'
  contains "JS keeps the WAHA status in its own field" "$(cat "$SANDBOX/sent")" '"whatsapp":{"state":"absent"}'
  lacks "JS keeps ordinary output separate from a missing update result" "$(cat "$SANDBOX/sent")" '"result"'
fi

# Backups retain credentials with .env but exclude pairing data.
backup="$(bash "$KIT/backup.sh" 2>/dev/null | tail -n 1)"
contains "backup includes the token in .env" "$(cat "$backup/env")" "WACALLS_API_TOKEN="
equal "backup excludes the WaCalls volume" "" "$(find "$backup" -iname '*wacalls*')"
contains "backup.sh reports that WhatsApp calling pairing is excluded" "$(bash "$KIT/backup.sh" --help)" "wacalls-data"
finish
