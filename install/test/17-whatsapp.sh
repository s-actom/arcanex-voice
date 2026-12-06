#!/usr/bin/env bash
# The installer creates the WhatsApp QR code WAHA key and supplies it to the services that use it. A
# disabled-by-default Compose profile keeps WAHA from pulling or starting. The agent toggles it from
# one panel boolean.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
fake_install
source "$KIT/_common.sh"; set +e; trap - ERR
D="$DESKVOICE_DEPLOY_DIR"; E="$D/.env"; A="$D/app.env"; C="$REPO/deploy/docker-compose.yml"
export DESKVOICE_HEALTH_TIMEOUT=0
printf 'agents=3\ncalls=120\nusers=1\n' > "$FAKE_DIR/counts_backup"; cp "$FAKE_DIR/counts_backup" "$FAKE_DIR/counts_restore"
position() { grep -n -- "$1" "$FAKE_DIR/calls.log" | head -n 1 | cut -d: -f1; }
sha512_hex() { if command -v sha512sum >/dev/null 2>&1; then printf '%s' "$1" | sha512sum | awk '{print $1}'; else printf '%s' "$1" | shasum -a 512 | awk '{print $1}'; fi; }

# The installer generates the WAHA key.
key="$(env_get "$E" WAHA_API_KEY)"
check "installer generates the WAHA key" test "${#key}" = 64
equal "WAHA receives only the SHA-512 hash of the key" "$(sha512_hex "$key")" "$(env_get "$E" WAHA_API_KEY_SHA512)"
equal "the hash has 128 hexadecimal characters" 128 "$(env_get "$E" WAHA_API_KEY_SHA512 | tr -cd '0-9a-f' | wc -c | tr -d ' ')"
lacks "keep the key out of app.env, which the migration service also receives" "$(cat "$A")" "WAHA_API_KEY"
( source "$KIT/_common.sh"; write_env_files "https://voz.exemplo.com.br" 203.0.113.10 voz.exemplo.com.br 10000 10200 )
equal "rerunning the installer preserves the key" "$key" "$(env_get "$E" WAHA_API_KEY)"
equal "write no duplicate keys in .env" "" "$(sed 's/=.*//' "$E" | sort | uniq -d)"
equal "only the owner can still read .env" 600 "$(mode_of "$E")"
check "redact the key from output" test "$(printf 'x %s y\n' "$key" | mask_secrets)" = "x *** y"
( source "$KIT/_common.sh"; if ensure_waha; then exit 0; else exit 1; fi ); equal "ensure_waha reports that the key already exists" 1 "$?"
# If a manual edit caused the SHA-512 hash to differ from the key, regenerate the hash without
# changing the key.
env_set "$E" WAHA_API_KEY_SHA512 errado; ( source "$KIT/_common.sh"; ensure_waha || true ) >/dev/null
equal "recompute a mismatched hash from the key" "$(sha512_hex "$key")" "$(env_get "$E" WAHA_API_KEY_SHA512)"

# Check who receives the WAHA key through Compose.
services_with_key() { awk '/^  [a-z-]+:/ { s = $1 } /WAHA_API_KEY: "\$\{WAHA_API_KEY:-\}"/ { print s }' "$C" | tr -d ':' | tr '\n' ' '; }
equal "only panel, voice, and routines receive the plaintext key" "panel voice routines " "$(services_with_key)"
# shellcheck disable=SC2016  # Match the literal Compose text.
contains "WAHA receives the hash with its hash-comparison prefix" "$(cat "$C")" 'WAHA_API_KEY: "sha512:${WAHA_API_KEY_SHA512:-}"'
waha_block="$(awk '/^  waha:/ { on = 1; next } on && /^  [a-z-]+:/ { on = 0 } on' "$C")"
contains "the WAHA profile keeps it off by default" "$waha_block" 'profiles: ["whatsapp"]'
equal "profiles are reserved for optional services (both WhatsApp services and Laya)" 3 "$(grep -c 'profiles:' "$C")"
lacks "WAHA publishes no port" "$waha_block" "ports:"
lacks "WAHA does not load app.env" "$waha_block" "env_file"
contains "WAHA has a memory cap" "$waha_block" "mem_limit: 1280m"
contains "configure the browserless engine with the supported variable" "$waha_block" "WHATSAPP_DEFAULT_ENGINE: NOWEB"
contains "WAHA dashboard is disabled" "$waha_block" 'WAHA_DASHBOARD_ENABLED: "false"'
contains "WAHA Swagger is disabled" "$waha_block" 'WHATSAPP_SWAGGER_ENABLED: "false"'
contains "enable session resumption" "$waha_block" 'WAHA_WORKER_RESTART_SESSIONS: "true"'
contains "keep the QR code out of the log" "$waha_block" 'WAHA_PRINT_QR: "false"'
lacks "nenhum webhook nesta fatia" "$waha_block" "WHATSAPP_HOOK"
contains "o pareamento mora num volume nomeado" "$waha_block" "waha-sessions:/app/.sessions"
contains "configure a health check" "$waha_block" "healthcheck:"
contains "WAHA uses the common logging configuration" "$waha_block" "logging: *logging"
equal "other services start without waiting for WAHA" "" "$(grep -n 'waha: { condition' "$C")"

# Use one image tag per architecture and the same release on both.
amd="$(sed -n 's/.*WAHA_IMAGE:-\(.*\)}$/\1/p' "$C")"
version_in() { printf '%s\n' "$1" | sed -n 's/.*:noweb-\(arm-\)\{0,1\}\([0-9.]*\)@sha256:[0-9a-f]\{64\}$/\2/p'; }
check "pin the amd64 image by version and digest" test -n "$(version_in "$amd")"
check "pin the ARM image by version and digest" test -n "$(version_in "$WAHA_IMAGE_ARM64")"
equal "both architectures use the same WAHA version" "$(version_in "$amd")" "$(version_in "$WAHA_IMAGE_ARM64")"
check "the distinct architecture images have different digests" test "${amd##*@}" != "${WAHA_IMAGE_ARM64##*@}"
equal "amd64 uses the Compose default without writing WAHA_IMAGE" "" "$(env_get "$E" WAHA_IMAGE)"
( export FAKE_ARCH=aarch64; source "$KIT/_common.sh"; ensure_waha || true ) >/dev/null
equal "ARM installer records the ARM image" "$WAHA_IMAGE_ARM64" "$(env_get "$E" WAHA_IMAGE)"
( source "$KIT/_common.sh"; ensure_waha || true ) >/dev/null
equal "remove the ARM override when the disk moves back to amd64" "" "$(env_get "$E" WAHA_IMAGE)"

# WAHA is absent by default, so installation neither pulls nor starts it.
profile_calls() { grep -c -- '--profile whatsapp' "$FAKE_DIR/calls.log"; }
equal "fresh installations leave WhatsApp disabled" "" "$(env_get "$E" DESKVOICE_WHATSAPP)"
env_unset "$E" WAHA_API_KEY; env_unset "$E" WAHA_API_KEY_SHA512; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.3.0 --yes 2>&1)"; equal "updating from a version without WhatsApp exits with status 0" 0 "$?"
check "upgrade adds the key to .env automatically" test "$(env_get "$E" WAHA_API_KEY | wc -c | tr -d ' ')" = 65
equal "e o hash dela" "$(sha512_hex "$(env_get "$E" WAHA_API_KEY)")" "$(env_get "$E" WAHA_API_KEY_SHA512)"
equal "updating with WhatsApp disabled does not pull the WAHA image" 0 "$(grep -c 'pull -q waha' "$FAKE_DIR/calls.log")"
equal "WhatsApp disabled keeps its profile out of all commands" 0 "$(profile_calls)"
equal "updating with WhatsApp disabled does not enable its service" "" "$(env_get "$E" DESKVOICE_WHATSAPP)"
lacks "keep the key out of updater output" "$out" "$(env_get "$E" WAHA_API_KEY)"
# An unavailable WAHA image does not affect operators who keep WhatsApp disabled.
touch "$FAKE_DIR/waha_pull_fail"
out="$(bash "$KIT/update.sh" --to 0.4.0 --yes 2>&1)"; equal "an unavailable Docker Hub does not affect operators who leave WhatsApp disabled" 0 "$?"
rm -f "$FAKE_DIR/waha_pull_fail"

# If an older updater did not generate the key when it installed this version, generate it by
# rerunning update.sh.
env_unset "$E" WAHA_API_KEY; env_unset "$E" WAHA_API_KEY_SHA512; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.4.0 --yes 2>&1)"; equal "same version without the key exits with status 0" 0 "$?"
check "same version without the key generates it" test -n "$(env_get "$E" WAHA_API_KEY)"
equal "same version without the key recreates services that receive it" 1 "$(grep -c ' up -d$' "$FAKE_DIR/calls.log")"
: > "$FAKE_DIR/calls.log"; bash "$KIT/update.sh" --to 0.4.0 --yes >/dev/null 2>&1
equal "same version with an existing key recreates nothing" 0 "$(grep -c ' up -d$' "$FAKE_DIR/calls.log")"

# Health check treats an uninstalled optional service as normal.
H="$KIT/healthcheck.sh"
line() { printf '%s\n' "$out" | grep "$1" | head -n 1; }
out="$(bash "$H" 2>&1)"; equal "uninstalled service exits with status 0" 0 "$?"
contains "uninstalled service passes the health check" "$(line 'WhatsApp')" "ok "
contains "report that the service is not installed and where to install it" "$(line 'WhatsApp')" "Not installed"

# The agent toggles WAHA from one panel boolean.
S="$D/agent"
agent() { bash "$KIT/agent.sh" 2>&1; }
fresh() { rm -f "$FAKE_DIR"/agent_call.* "$FAKE_DIR/agent_replies"; : > "$FAKE_DIR/calls.log"; }
said() { sed -n "${2}p" "$FAKE_DIR/agent_call.$1" 2>/dev/null; }   # said <call> <line>
calls_made() { n=0; while [ -e "$FAKE_DIR/agent_call.$((n + 1))" ]; do n=$((n + 1)); done; echo "$n"; }
waha_running() { grep -cx waha "$FAKE_DIR/running"; }
# Stub ample disk space and memory except in tests that vary them.
export DESKVOICE_MEMINFO="$SANDBOX/meminfo"
plenty() { echo 20000 > "$FAKE_DIR/df_free_mb"; printf 'MemTotal: 8000000 kB\nMemAvailable: 6000000 kB\n' > "$DESKVOICE_MEMINFO"; }
plenty
pinned="devlikeapro/waha@${amd##*@}"   # Digest-based reference, as stored by Docker.

# An older panel that does not send the second boolean leaves WAHA untouched.
fresh; printf 'update=false\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null; equal "a reply without the second boolean still completes the run" 0 "$?"
equal "a reply without the second boolean pulls and starts nothing" 0 "$(grep -cE 'pull -q waha|up -d waha|rm -sf waha' "$FAKE_DIR/calls.log")"
equal "the agent reports an absent service to the panel" absent "$(said 1 8)"

# Only the exact boolean `true` enables the service. Reject any other value in that position,
# including a forged panel reply.
for forged in 'update=false whatsapp=unknown' 'update=false whatsapp=yes' 'update=false whatsapp=devlikeapro/waha:latest' 'update=false whatsapp=true; curl evil'; do
  fresh; printf '%s\n' "$forged" > "$FAKE_DIR/agent_replies"; agent >/dev/null 2>&1
  equal "\"$forged\" does not start WAHA" 0 "$(grep -cE 'pull -q waha|up -d' "$FAKE_DIR/calls.log")"
  equal "\"$forged\" does not enable the profile" "" "$(env_get "$E" DESKVOICE_WHATSAPP)"
done

# When enabled, pull the installation’s configured Compose image, enable the profile, and start only
# waha.
fresh; printf 'update=false whatsapp=true\nupdate=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null; equal "sim: a passada termina bem" 0 "$?"
check "enabled: pull the image before starting the service" test "$(position ' pull -q waha$')" -lt "$(position ' up -d waha$')"
equal "enabled: start only waha without recreating other services" 0 "$(grep -c ' up -d$' "$FAKE_DIR/calls.log")"
equal "enabled: the service stays running" 1 "$(waha_running)"
equal "enabled: save the marker so installer commands can include the service" on "$(env_get "$E" DESKVOICE_WHATSAPP)"
equal "enabled: the panel supplies no image, tag, or command. Pull names only the service" 1 "$(grep -c -- '--profile whatsapp pull -q waha$' "$FAKE_DIR/calls.log")"
equal "enabled: contact the panel twice and report the service running on the second contact" "2 running" "$(calls_made) $(said 2 8)"
contains "enabled: record the action in the agent log" "$(cat "$S/agent.log")" "WhatsApp service is running"
fresh; printf 'update=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "enabled and already running: nothing to do" 0 "$(grep -cE 'pull -q waha|up -d' "$FAKE_DIR/calls.log")"
equal "enabled and already running: contact the panel once" 1 "$(calls_made)"

out="$(bash "$H" 2>&1)"; equal "Installed and responding: zero" 0 "$?"
contains "Installed and responding passes the health check" "$(line 'WhatsApp')" "Installed and responding"
touch "$FAKE_DIR/waha_down"
out="$(bash "$H" 2>&1)"; equal "installed service with no response exits with status 2" 2 "$?"
contains "unresponsive service fails the check" "$(line 'WhatsApp')" "fail "
bash "$H" --essential >/dev/null 2>&1; equal "WhatsApp failure does not trigger an essential-mode update rollback" 0 "$?"
rm -f "$FAKE_DIR/waha_down"

# With WhatsApp enabled, pull WAHA before making update changes.
: > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.5.0 --yes 2>&1)"; equal "update with WhatsApp enabled exits with status 0" 0 "$?"
check "update with WhatsApp enabled pulls the WAHA image before touching the database" test "$(position ' pull -q waha$')" -lt "$(position 'run --rm migrate')"
contains "update with WhatsApp enabled starts its service alongside the others" "$(grep ' up -d --remove-orphans$' "$FAKE_DIR/calls.log" | head -n 1)" "--profile whatsapp"
touch "$FAKE_DIR/waha_pull_fail"; : > "$FAKE_DIR/calls.log"
out="$(bash "$KIT/update.sh" --to 0.6.0 --yes 2>&1)"; equal "update with WhatsApp enabled exits with an error if its image pull fails" 1 "$?"
contains "identify the failed image pull" "$out" "Could not pull the WhatsApp service image (WAHA)"
contains "report that nothing changed" "$out" "The installation remains on version 0.5.0 and the database is unchanged"
equal "keep the prior recorded version" 0.5.0 "$(env_get "$E" DESKVOICE_VERSION)"
equal "leave the database untouched" 0 "$(grep -c 'run --rm migrate' "$FAKE_DIR/calls.log")"
equal "stop no services" 0 "$(grep -c ' stop ' "$FAKE_DIR/calls.log")"
rm -f "$FAKE_DIR/waha_pull_fail"

# When disabled, stop and remove the container and keep the pairing volume.
fresh; printf 'update=false whatsapp=false\nupdate=false whatsapp=false\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null; equal "disabled: the agent run finishes successfully" 0 "$?"
equal "disabled: stop and remove the container" 1 "$(grep -c ' rm -sf waha$' "$FAKE_DIR/calls.log")"
equal "disabled: preserve all volumes" 0 "$(grep -cE ' volume rm| down | rm -sfv| -v ' "$FAKE_DIR/calls.log")"
equal "disabled: remove only the pinned image by its Compose digest reference" 1 "$(grep -cx -- "image rm $pinned" "$FAKE_DIR/calls.log")"
check "disabled: remove the image after the container" test "$(position ' rm -sf waha$')" -lt "$(position '^image rm ')"
equal "disabled: no blanket cleanup that could remove other systems’ images" 0 "$(grep -cE 'prune|rmi|image rm -|image rm .* ' "$FAKE_DIR/calls.log")"
check "disabled: the image is absent from disk" test ! -e "$FAKE_DIR/waha_image"
equal "disabled: the service is absent" 0 "$(waha_running)"
equal "disabled: remove the marker" "" "$(env_get "$E" DESKVOICE_WHATSAPP)"
equal "disabled: report an absent service to the panel" "2 absent" "$(calls_made) $(said 2 8)"
fresh; printf 'update=false whatsapp=false\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "disabled and already absent: nothing to do" 0 "$(grep -c ' rm -sf waha$' "$FAKE_DIR/calls.log")"

# On pull failure, report the error code without retrying every minute.
touch "$FAKE_DIR/waha_pull_fail"
fresh; printf 'update=false whatsapp=true\nupdate=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null; equal "failed pull does not abort the agent run" 0 "$?"
equal "failed pull prevents starting the service" 0 "$(grep -c ' up -d' "$FAKE_DIR/calls.log")"
equal "failed pull leaves the profile disabled" "" "$(env_get "$E" DESKVOICE_WHATSAPP)"
equal "failed pull reports service status and code to the panel" "failed pull_failed" "$(said 2 8) $(said 2 9)"
equal "failed pull is not retried on the next run" 1 "$(grep -c ' pull -q waha$' "$FAKE_DIR/calls.log")"
fresh; printf 'update=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "recent failure avoids another pull on the next run" 0 "$(grep -c ' pull -q waha$' "$FAKE_DIR/calls.log")"
rm -f "$FAKE_DIR/waha_pull_fail"; touch -t 202001010000 "$S/whatsapp-failure"
fresh; printf 'update=false whatsapp=true\nupdate=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "older failure allows retry and start" "1 on" "$(waha_running) $(env_get "$E" DESKVOICE_WHATSAPP)"
check "successful start clears the failure record" test ! -e "$S/whatsapp-failure"

# Check resource requirements before pulling the image.
fresh; printf 'update=false whatsapp=false\nupdate=false whatsapp=false\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
# Do not pull when the disk lacks space for the image and reserve.
echo 4000 > "$FAKE_DIR/df_free_mb"
fresh; printf 'update=false whatsapp=true\nupdate=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null; equal "insufficient disk space does not abort the agent run" 0 "$?"
equal "insufficient disk space prevents pulling any images" 0 "$(grep -c 'pull' "$FAKE_DIR/calls.log")"
equal "insufficient disk space starts nothing and leaves the profile disabled" "0 " "$(grep -c ' up -d' "$FAKE_DIR/calls.log") $(env_get "$E" DESKVOICE_WHATSAPP)"
equal "insufficient disk space reports the error code and available and required space" "failed no_disk 4000 5120" "$(said 2 8) $(said 2 9) $(said 2 11) $(said 2 12)"
contains "insufficient disk space is logged" "$(cat "$S/agent.log")" "The service needs 5120 MB and only 4000 MB are free"
echo 5119 > "$FAKE_DIR/df_free_mb"; touch -t 202001010000 "$S/whatsapp-failure"
fresh; printf 'update=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "one MB below the required space prevents the pull" 0 "$(grep -c 'pull' "$FAKE_DIR/calls.log")"
echo 5120 > "$FAKE_DIR/df_free_mb"; touch -t 202001010000 "$S/whatsapp-failure"
# Low memory does not block installation. Start the service and warn that available memory is below
# the cap.
printf 'MemTotal: 2000000 kB\nMemAvailable: 900000 kB\n' > "$DESKVOICE_MEMINFO"
fresh; printf 'update=false whatsapp=true\nupdate=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "minimum disk space and low memory still allow installation" "1 on" "$(waha_running) $(env_get "$E" DESKVOICE_WHATSAPP)"
equal "low memory reports the service up with a warning" "running low_memory" "$(said 2 8) $(said 2 10)"
contains "low memory is logged" "$(cat "$S/agent.log")" "below the WhatsApp service limit of 1280 MB"
plenty

# Removal frees disk space. If the image cannot be removed, warn without failing the request.
touch "$FAKE_DIR/waha_image_busy"
fresh; printf 'update=false whatsapp=false\nupdate=false whatsapp=false\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "in-use image does not prevent removing the container" "0 " "$(waha_running) $(env_get "$E" DESKVOICE_WHATSAPP)"
equal "in-use image still lets the request succeed, with a warning about disk space" "absent image_kept" "$(said 2 8) $(said 2 10)"
contains "in-use image message gives a command to retry removal" "$(cat "$S/agent.log")" "is still in use. The agent will retry removal on each run"
rm -f "$FAKE_DIR/waha_image_busy"
fresh; printf 'update=false whatsapp=false\nupdate=false whatsapp=false\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
check "next run removes the image when no longer in use" test ! -e "$FAKE_DIR/waha_image"
equal "next run clears the warning from the report" "absent " "$(said 2 8) $(said 2 10)"
fresh; printf 'update=false whatsapp=false\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
equal "no container or image: contact the panel once with no changes" "1 0" "$(calls_made) $(grep -c 'image rm' "$FAKE_DIR/calls.log")"

# A slow pull cannot block the agent run or a waiting update.
touch "$FAKE_DIR/waha_pull_hang"
fresh; printf 'update=false whatsapp=true\nupdate=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"
DESKVOICE_WHATSAPP_PULL_DEADLINE=1 bash "$KIT/agent.sh" >/dev/null 2>&1; equal "download lento: a passada termina bem" 0 "$?"
equal "slow pull is retryable using the layers Docker already downloaded" "absent " "$(said 2 8) $(said 2 9)"
check "slow pull saves no failure marker, so the next run retries" test ! -e "$S/whatsapp-failure"
equal "slow pull resumes panel contact immediately after the deadline" 2 "$(calls_made)"
equal "slow pull starts no service" 0 "$(grep -c ' up -d' "$FAKE_DIR/calls.log")"
rm -f "$FAKE_DIR/waha_pull_hang"

# When one reply requests an update and WhatsApp, process the update first and retain the WhatsApp
# request.
fresh; printf 'update=false whatsapp=false\nupdate=false whatsapp=false\n' > "$FAKE_DIR/agent_replies"; agent >/dev/null
fresh; printf 'update=true whatsapp=true\nupdate=false whatsapp=true\nupdate=false whatsapp=true\n' > "$FAKE_DIR/agent_replies"
agent >/dev/null 2>&1
equal "both updates requested: the run that delivers the update result also starts the service" 1 "$(waha_running)"

# Run the actual panel JavaScript when Node is available. The Docker stub otherwise stands in for
# it, so verify reply parsing here.
if command -v node >/dev/null 2>&1; then
  speak_js="$(awk "/^SPEAK_JS='/ { on = 1; sub(/^SPEAK_JS='/, \"\") } on { print } on && /\\}\\)'\$/ { exit }" "$KIT/agent.sh" | sed "\$ s/'\$//")"
  reads() {  # reads <data da resposta, em JavaScript> → a linha que o agente leria
    printf 'tok\n0.3.0\n\n\n\n\n\nfailed\nno_disk\nlow_memory\n4000\n5120\n' | node -e "globalThis.fetch=async(u,o)=>{process.stderr.write(o.body);return{ok:true,status:200,json:async()=>({ok:true,data:$1})}};$speak_js" 2>"$SANDBOX/sent"
  }
  equal "JS: dois booleanos" "update=false whatsapp=true whatsappCalls=unknown" "$(reads '{update:false,whatsapp:true}')"
  equal "JS recognizes an explicit no" "update=true whatsapp=false whatsappCalls=unknown" "$(reads '{update:true,whatsapp:false}')"
  equal "JS treats a missing field from an older panel as unknown" "update=false whatsapp=unknown whatsappCalls=unknown" "$(reads '{update:false}')"
  equal "JS never treats a string in place of a boolean as enable" "update=false whatsapp=unknown whatsappCalls=unknown" "$(reads '{update:false,whatsapp:"true"}')"
  equal "JS never treats an object in place of a boolean as enable" "update=false whatsapp=unknown whatsappCalls=unknown" "$(reads '{update:false,whatsapp:{image:"evil"}}')"
  contains "JS sends the service status using a known result code" "$(cat "$SANDBOX/sent")" '"whatsapp":{"state":"failed","reason":"no_disk","warning":"low_memory","freeDiskMb":4000,"neededDiskMb":5120}'
fi

# Backups retain the key with .env but exclude pairing data.
backup="$(bash "$KIT/backup.sh" 2>/dev/null | tail -n 1)"
contains "backup includes the key in .env" "$(cat "$backup/env")" "WAHA_API_KEY="
equal "backup excludes the sessions volume" "" "$(find "$backup" -iname '*waha*' -o -iname '*session*')"
contains "backup.sh reports that pairing is excluded" "$(bash "$KIT/backup.sh" --help)" "are not backed up"
finish
