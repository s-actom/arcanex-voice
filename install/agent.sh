#!/usr/bin/env bash
# The Arcanex Voice update agent reports the installed version and polls for dashboard requests once a
# minute. The dashboard records the request, and the host agent runs install/update.sh and reports
# the result.
#
#   bash install/agent.sh                      run one poll
#   bash install/agent.sh --install            install or update the systemd or cron schedule
#   bash install/agent.sh --install --dry-run  show what would change
#
# The dashboard also reports whether it wants WhatsApp (WAHA) and WhatsApp calls (WaCalls). The
# agent pulls and starts a requested service. If disabled, it removes that container and keeps the
# pairing volume. It reports each service's status on the next poll.
#
# The update agent receives boolean flags only. It discovers published versions itself and uses
# the optional service images pinned by this install kit and its Compose configuration.
#
# Failures are logged in deploy/agent/agent.log and agent.log.1. Full update output is stored in
# deploy/agent/last-update.log and its two previous copies, last-update.log.1 and last-update.log.2.
#
# The prior version's agent runs during an update. Put any behavior required by the target
# release in that release's update.sh.
#
#
#
#
source "$(dirname "${BASH_SOURCE[0]}")/_common.sh"

# Keep the script in a function because an update can replace the file while it is running.
main() {

mode=pass; dry_run=0; jitter=0
while [ $# -gt 0 ]; do
  case "$1" in
    --install) mode=install ;;
    --dry-run) dry_run=1 ;;
    --jitter) jitter=1 ;;
    -h|--help) sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "Unknown option: $1." "Use --install, --install --dry-run, or no options." ;;
  esac
  shift
done

if [ "$mode" = install ]; then
  require_install
  if [ "$dry_run" = 1 ]; then
    case "$(agent_scheduler)" in
      systemd) info "[dry run] would: write $SYSTEMD_DIR/$AGENT_UNIT.service and $AGENT_UNIT.timer, then enable the timer (once a minute as $(owner_of "$REPO_DIR"))" ;;
      cron) info "[dry run] would: write $CRON_DIR/$AGENT_UNIT (once a minute as $(owner_of "$REPO_DIR"))" ;;
      *) info "[dry run] neither systemd nor cron is available. Updates would still run from the terminal." ;;
    esac
    if [ -z "$(env_get "$ENV_FILE" UPDATE_AGENT_TOKEN)" ]; then info "[dry run] would: generate the update agent token in deploy/.env and recreate the dashboard to load it"; fi
    exit 0
  fi
  converge_agent
  exit 0
fi

LOG="$AGENT_STATE_DIR/agent.log"
LOCK="$AGENT_STATE_DIR/lock"
PENDING="$AGENT_STATE_DIR/pending-result"   # Line 1 holds the outcome, line 2 the target version, and the rest the output.
FAILURE="$AGENT_STATE_DIR/last-failure"     # Line 1 holds the time and line 2 the failure detail.
LAST_OK="$AGENT_STATE_DIR/last-ok"          # Last contact with the panel, as read by the health check.
LAST_FETCH="$AGENT_STATE_DIR/last-fetch"    # Last check for published releases.
UPDATE_LOG="$AGENT_STATE_DIR/last-update.log"  # Complete output of the last three updates, in this file and the .1 and .2 copies.
KEPT="$PENDING.kept"                        # Exists when $UPDATE_LOG holds the complete output for the pending result.
DEADLINE="${DESKVOICE_AGENT_DEADLINE:-30}"  # Seconds to wait for the panel to respond.
WA_FAILURE="$AGENT_STATE_DIR/whatsapp-failure"  # Line 1 holds the last WhatsApp enable or disable error. For no_disk, line 2 holds the free MB.
WA_WARNING="$AGENT_STATE_DIR/whatsapp-warning"  # Warning code alongside the service state, for low memory or a retained image.
WC_FAILURE="$AGENT_STATE_DIR/whatsapp-calls-failure"  # Equivalent error file for the WhatsApp calls service.
WC_WARNING="$AGENT_STATE_DIR/whatsapp-calls-warning"
# Allow less than the 15-minute window before an unclaimed update request expires. If an image download
# takes too long, stop it and finish the agent run so the panel can respond. The next run resumes using
# the layers Docker already downloaded.
WA_PULL_DEADLINE="${DESKVOICE_WHATSAPP_PULL_DEADLINE:-600}"
( umask 077; mkdir -p "$AGENT_STATE_DIR" )

stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# Keep a persistent log and rotate it to agent.log.1 when it exceeds 512 KB.
note() {
  if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 524288 ]; then mv -f "$LOG" "$LOG.1"; fi
  printf '%s %s\n' "$(stamp)" "$*" >> "$LOG"
}
# Keep the complete redacted updater output on the server, readable only by the owner. The panel
# receives only the end. Keep the last three runs, with no suffix on the latest file.
keep_update_output() {  # keep_update_output <output>
  ( umask 077; printf '%s\n' "$1" | mask_secrets > "$UPDATE_LOG.tmp" ) || return 1
  chmod 600 "$UPDATE_LOG.tmp" || return 1
  if [ -f "$UPDATE_LOG.1" ]; then mv -f "$UPDATE_LOG.1" "$UPDATE_LOG.2"; fi
  if [ -f "$UPDATE_LOG" ]; then mv -f "$UPDATE_LOG" "$UPDATE_LOG.1"; fi
  mv -f "$UPDATE_LOG.tmp" "$UPDATE_LOG"
}
# Log communication failures and report them on the next successful run.
fail_pass() {
  note "FAIL: $1"
  printf '%s\n%s\n' "$(stamp)" "$(printf '%s' "$1" | tr '\n' ' ' | mask_secrets)" > "$FAILURE"
  printf 'Arcanex Voice update agent: %s\n' "$1" >&2
  exit 1
}

# A directory lock prevents overlapping runs on hosts without flock. Remove the lock if its process has
# died or the lock is over 120 minutes old. The age limit handles a PID reused after reboot.
# ponytail: there is a gap between creating the directory and writing the PID. Runs normally start a
# minute apart. Systemd waits for an active run, but cron can start another one if an update hangs for
# over two hours.
take_lock() {
  local pid
  if mkdir "$LOCK" 2>/dev/null; then echo $$ > "$LOCK/pid"; return 0; fi
  pid="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && [ -z "$(find "$LOCK" -maxdepth 0 -mmin +120 2>/dev/null)" ]; then return 1; fi
  rm -rf "$LOCK"
  mkdir "$LOCK" 2>/dev/null || return 1
  echo $$ > "$LOCK/pid"
}
if [ "$jitter" = 1 ]; then sleep $((RANDOM % 15)); fi
take_lock || exit 0

# Once the panel accepts an update request, the exit handler delivers the pending result, including a
# fallback if the update stopped partway through.
report_on_exit=0
on_exit() {
  local code=$?
  trap - EXIT
  if [ "$report_on_exit" = 1 ] && [ -f "$PENDING" ]; then
    if speak >/dev/null 2>&1; then rm -f "$PENDING" "$KEPT"; else note "Could not report the result. Kept it in $PENDING for the next run."; fi
  fi
  rm -rf "$LOCK"
  exit "$code"
}
trap on_exit EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

# Check that this directory owns the running installation before advertising or applying releases. A
# second clone or stale copy must leave another directory's installation alone.
not_owner=""
for f in "$ENV_FILE" "$APP_ENV_FILE" "$MIGRATE_ENV_FILE"; do
  [ -f "$f" ] || not_owner="Missing $f. This directory has no Arcanex Voice installation."
done
if [ -z "$not_owner" ]; then
  if ! have docker || ! docker info >/dev/null 2>&1; then not_owner="Could not reach Docker."
  else
    panel_id="$(dc ps -q --status running panel 2>/dev/null | head -n 1 || true)"
    if [ -z "$panel_id" ]; then not_owner="The dashboard is stopped, so the version could not be reported."
    else
      project_dir="$(foreign_install_dir)"
      if [ -n "$project_dir" ]; then
        not_owner="The running installation was set up from $project_dir. This agent belongs to $DEPLOY_DIR and cannot change another installation."
      fi
    fi
  fi
fi
[ -z "$not_owner" ] || fail_pass "$not_owner"

# Contact the panel directly from inside its container. The agent route is blocked at Caddy and cannot
# be reached from the internet. Pass the secret and report over stdin to keep them out of the process
# list.
# shellcheck disable=SC2016  # This is JavaScript. Bash must leave it unexpanded.
SPEAK_JS='let s="";process.stdin.on("data",d=>s+=d).on("end",async()=>{
const [token,version,target,outcome,toVersion,failureAt,failureDetail,wa,waReason,waWarning,waFree,waNeed,wc,wcReason,wcWarning,wcFree,wcNeed,kept,...rest]=s.split("\n");
const body={version,target};
const service=(state,reason,warning,free,need)=>({state,...(reason&&{reason}),...(warning&&{warning}),...(free&&{freeDiskMb:Number(free),neededDiskMb:Number(need)})});
if(wa)body.whatsapp=service(wa,waReason,waWarning,waFree,waNeed);
if(wc)body.whatsappCalls=service(wc,wcReason,wcWarning,wcFree,wcNeed);
if(outcome)body.result={outcome,...(toVersion&&{toVersion}),...(kept&&{outputKept:true}),detail:rest.join("\n")};
if(failureAt)body.lastFailure={at:failureAt,detail:failureDetail};
try{const r=await fetch("http://127.0.0.1:3000/api/v1/system/agent",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
const j=await r.json().catch(()=>null);
const yes=(v)=>v===true?"true":v===false?"false":"unknown";
if(r.ok&&j&&j.ok===true&&j.data&&typeof j.data.update==="boolean"){console.log("update="+j.data.update+" whatsapp="+yes(j.data.whatsapp)+" whatsappCalls="+yes(j.data.whatsappCalls));return}
console.log("error=the dashboard returned HTTP "+r.status+" "+String((j&&j.error&&j.error.code)||""));process.exitCode=1}
catch(e){console.log("error="+String(e&&e.message).replace(/\n/g," "));process.exitCode=1}})'
# Advertise the latest published final release if it differs from the installed version. If the panel
# confirms the operator approved it, update to that exact release. The agent chooses the version and
# checks the repository at most once every 10 minutes. Between checks, use local tags. Keep the
# `unseen` message in apps/panel/src/i18n/*/update.ts in sync with this interval.
target=""
discover_target() {
  local installed latest
  target=""; installed="$(env_get "$ENV_FILE" DESKVOICE_VERSION)"
  is_version "$installed" && is_clone || return 0
  if [ -z "$(find "$LAST_FETCH" -mmin -10 2>/dev/null)" ]; then
    if fetch_versions 2>/dev/null; then : > "$LAST_FETCH"; else note "Could not fetch releases with git fetch. Continuing with the local tags."; fi
  fi
  latest="$(latest_version)"
  if [ -n "$latest" ] && [ "$latest" != "$installed" ]; then target="$latest"; fi
}
# Run a command with a time limit and return 124 after terminating it and its children on timeout. A
# Bash watchdog works without coreutils `timeout` and also supports shell functions.
with_deadline() {  # with_deadline <segundos> comando...
  local secs="$1" pid watcher code=0 hit="$AGENT_STATE_DIR/deadline-hit"; shift
  rm -f "$hit"
  "$@" <&0 & pid=$!
  # The watchdog records the timeout before terminating the command. Do not infer a timeout from the
  # exit status. Keep the `&&` so cancelling the watchdog during `sleep` stops subsequent actions.
  ( sleep "$secs" && { : > "$hit"; pkill -TERM -P "$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; } ) >/dev/null 2>&1 & watcher=$!
  wait "$pid" 2>/dev/null || code=$?
  pkill -P "$watcher" 2>/dev/null || true; kill "$watcher" 2>/dev/null || true
  wait "$watcher" 2>/dev/null || true
  if [ -e "$hit" ]; then rm -f "$hit"; code=124; fi
  return "$code"
}
# Optional services
# WhatsApp by QR code (WAHA) and WhatsApp calling (WaCalls) have their own names and panel response
# fields (decision 0010). `svc` holds the service-specific settings. Pass the Compose profile
# explicitly because the service may still be disabled.
svc() {  # svc <waha|wacalls>
  case "$1" in
    waha) SVC=waha; SVC_PROFILE=whatsapp; SVC_MARK=DESKVOICE_WHATSAPP; SVC_LABEL="WhatsApp service"; SVC_IMAGE_ACTION=pull
          SVC_DISK="$WAHA_DISK_NEEDED_MB"; SVC_MEMORY="$WAHA_MEMORY_CEILING_MB"; SVC_FAILURE="$WA_FAILURE"; SVC_WARNING="$WA_WARNING" ;;
    wacalls) SVC=wacalls; SVC_PROFILE=whatsapp-calls; SVC_MARK=DESKVOICE_WHATSAPP_CALLS; SVC_LABEL="WhatsApp calls service"; SVC_IMAGE_ACTION=build
          SVC_DISK="$WACALLS_DISK_NEEDED_MB"; SVC_MEMORY="$WACALLS_MEMORY_CEILING_MB"; SVC_FAILURE="$WC_FAILURE"; SVC_WARNING="$WC_WARNING" ;;
  esac
}
dcs() { dc --profile "$SVC_PROFILE" "$@"; }
svc_running() { [ -n "$(dcs ps -q --status running "$SVC" 2>/dev/null)" ]; }
svc_enabled() { [ "$(env_get "$ENV_FILE" "$SVC_MARK")" = on ]; }
svc_keys() { if [ "$SVC" = waha ]; then ensure_waha; else ensure_wacalls; fi; }
svc_image_ref() { if [ "$SVC" = waha ]; then waha_image_ref; else wacalls_image_ref; fi; }
# Report one of three states to the panel: `running`, `failed <code>`, or `absent`.
service_state() {  # service_state <waha|wacalls>
  svc "$1"
  if svc_running; then echo running
  elif [ -s "$SVC_FAILURE" ]; then echo "failed $(head -n 1 "$SVC_FAILURE")"
  else echo absent; fi
}
service_failed() { printf '%s\n%s\n' "$1" "${3:-}" > "$SVC_FAILURE"; note "$SVC_LABEL: $1 ($2)"; }
# Remove only the exact pinned image for this installation. A prune could delete another project's
# images. If something still uses the image, warn and retry on the next run without marking the request
# failed.
remove_service_image() {  # Return 0 if the image was removed or the warning changed. Otherwise return 1.
  local ref
  ref="$(svc_image_ref)"
  if [ -z "$ref" ] || ! docker image inspect "$ref" >/dev/null 2>&1; then
    if [ "$(cat "$SVC_WARNING" 2>/dev/null)" = image_kept ]; then rm -f "$SVC_WARNING"; return 0; fi
    return 1
  fi
  if docker image rm "$ref" >/dev/null 2>&1; then rm -f "$SVC_WARNING"; note "Removed the $SVC_LABEL image from disk ($ref)"; return 0; fi
  if [ "$(cat "$SVC_WARNING" 2>/dev/null)" = image_kept ]; then return 1; fi
  echo image_kept > "$SVC_WARNING"
  note "The $SVC_LABEL image ($ref) is still in use. The agent will retry removal on each run. To retry now, run bash install/agent.sh."
  return 0
}
# Converge on the panel's desired state. Only `true` enables the service and only `false` disables it.
# Ignore a missing or unexpected value. Return 0 after a change so the next run reports the current
# state.
converge_service() {  # converge_service <waha|wacalls> <true|false|unknown>
  local created=1 free memory pull
  svc "$1"
  case "$2" in
    true)
      if svc_running; then rm -f "$SVC_FAILURE"; return 1; fi
      # Avoid retrying a failed download every minute.
      if [ -n "$(find "$SVC_FAILURE" -mmin -10 2>/dev/null)" ]; then return 1; fi
      # Check resources before downloading. If disk space is insufficient, abort the download to
      # protect the database. Low memory produces a warning.
      free="$(docker_free_mb)"
      case "$free" in ''|*[!0-9]*) free="" ;; esac
      if [ -n "$free" ] && [ "$free" -lt "$SVC_DISK" ]; then
        service_failed no_disk "The service needs $SVC_DISK MB and only $free MB are free. The agent skipped image preparation and will check again in 10 minutes." "$free"; return 0
      fi
      memory="$(available_memory_mb)"
      if [ -n "$memory" ] && [ "$memory" -lt "$SVC_MEMORY" ]; then
        echo low_memory > "$SVC_WARNING"; note "Available memory is $memory MB, below the $SVC_LABEL limit of $SVC_MEMORY MB. Continuing with a warning."
      else rm -f "$SVC_WARNING"; fi
      note "The dashboard requested the $SVC_LABEL. Preparing its image and starting the service."
      if svc_keys; then created=0; fi
      pull=0; with_deadline "$WA_PULL_DEADLINE" dcs "$SVC_IMAGE_ACTION" -q "$SVC" >/dev/null 2>&1 </dev/null || pull=$?
      # A timeout ends this run without marking the download failed. Give the panel a chance to respond
      # and resume on the next run.
      if [ "$pull" = 124 ]; then note "The $SVC_LABEL image preparation exceeded ${WA_PULL_DEADLINE}s. The agent will continue on its next run."; return 0; fi
      if [ "$pull" != 0 ]; then service_failed pull_failed "Image preparation failed. The agent will retry in 10 minutes."; return 0; fi
      env_set "$ENV_FILE" "$SVC_MARK" on
      # If the installation just generated its key, recreate the services that need it.
      if [ "$created" = 0 ]; then dc up -d >/dev/null 2>&1 || { service_failed start_failed "The service did not start."; return 0; }
      else dc up -d "$SVC" >/dev/null 2>&1 || { service_failed start_failed "The service did not start."; return 0; }; fi
      rm -f "$SVC_FAILURE"; note "$SVC_LABEL is running"
      return 0 ;;
    false)
      if ! svc_enabled && [ -z "$(dcs ps -aq "$SVC" 2>/dev/null)" ]; then
        rm -f "$SVC_FAILURE"
        # Even with no container, check for a leftover image from a cancelled download or an earlier
        # removal attempt.
        if [ "$(cat "$SVC_WARNING" 2>/dev/null)" = low_memory ]; then rm -f "$SVC_WARNING"; fi
        if remove_service_image; then return 0; fi
        return 1
      fi
      note "The dashboard disabled the $SVC_LABEL. Removing its container and image while keeping the pairing volume."
      if ! dcs rm -sf "$SVC" >/dev/null 2>&1; then service_failed remove_failed "The container could not be removed."; return 0; fi
      env_unset "$ENV_FILE" "$SVC_MARK"
      rm -f "$SVC_FAILURE" "$SVC_WARNING"; note "Removed the $SVC_LABEL"
      remove_service_image || true
      return 0 ;;
  esac
  return 1
}
# Report five lines for each service: state, code, warning, free MB, and required MB.
service_report() {  # service_report <waha|wacalls>
  local state reason="" warning="" free="" need=""
  svc "$1"
  state="$(service_state "$1")"
  case "$state" in "failed "*) reason="${state#failed }"; state=failed ;; esac
  if [ -s "$SVC_WARNING" ]; then warning="$(head -n 1 "$SVC_WARNING")"; fi
  if [ "$reason" = no_disk ]; then free="$(sed -n 2p "$SVC_FAILURE")"; need="$SVC_DISK"; fi
  printf '%s\n' "$state" "$reason" "$warning" "$free" "$need"
}

# speak prints `update=<true|false> whatsapp=<true|false|unknown> whatsappCalls=<true|false|unknown>`
# or `error=<reason>`. It returns 0 only if the panel heard it.
speak() {
  local token outcome="" to="" kept="" failure_at="" failure_detail=""
  token="$(env_get "$ENV_FILE" UPDATE_AGENT_TOKEN)"
  [ -n "$token" ] || { echo "error=Update agent token missing from deploy/.env. Run bash install/agent.sh --install."; return 1; }
  if [ -f "$PENDING" ]; then outcome="$(sed -n 1p "$PENDING")"; to="$(sed -n 2p "$PENDING")"; fi
  if [ -n "$outcome" ] && [ -f "$KEPT" ]; then kept=1; fi
  if [ -f "$FAILURE" ]; then failure_at="$(sed -n 1p "$FAILURE")"; failure_detail="$(sed -n 2p "$FAILURE")"; fi
  local code=0
  {
    printf '%s\n' "$token" "$(env_get "$ENV_FILE" DESKVOICE_VERSION)" "$target" "$outcome" "$to" "$failure_at" "$failure_detail"
    service_report waha
    service_report wacalls
    printf '%s\n' "$kept"
    if [ -f "$PENDING" ]; then sed 1,2d "$PENDING"; fi
  } | with_deadline "$DEADLINE" dc exec -T panel node -e "$SPEAK_JS" 2>/dev/null || code=$?
  if [ "$code" = 124 ]; then echo "error=the dashboard did not respond within ${DEADLINE}s"; fi
  return "$code"
}

# Make at most two passes. The second delivers the first pass's update result and reads the panel
# response as usual. on_exit handles any result still pending.
turn=0
while [ "$turn" -lt 2 ]; do
  turn=$((turn + 1))
  report_on_exit=0   # This report includes any pending result.
  discover_target
  answer="$(speak)" || { reason="${answer#error=}"; fail_pass "Could not reach the dashboard (${reason:-the dashboard container did not respond})"; }
  # O painel ouviu: o que estava pendente foi entregue.
  rm -f "$PENDING" "$KEPT" "$FAILURE"
  stamp > "$LAST_OK"
  # Read each service's requested state from the end of the line, removing it before reading the
  # previous field. A missing field from an older panel means unknown, so retain the current state.
  wc_want=unknown; wa_want=unknown
  case "$answer" in *" whatsappCalls="*) wc_want="${answer##* whatsappCalls=}"; answer="${answer%% whatsappCalls=*}" ;; esac
  case "$answer" in *" whatsapp="*) wa_want="${answer##* whatsapp=}"; answer="${answer%% whatsapp=*}" ;; esac
  case "$wc_want" in true|false) ;; *) wc_want=unknown ;; esac
  case "$wa_want" in true|false) ;; *) wa_want=unknown ;; esac
  case "$answer" in
    # When there is no update, converge the optional services. If any change, the next pass reports
    # their new state and processes the panel's reply.
    update=false)
      moved=1
      if converge_service waha "$wa_want"; then moved=0; fi
      if converge_service wacalls "$wc_want"; then moved=0; fi
      if [ "$moved" = 0 ]; then continue; fi
      exit 0 ;;
    update=true) ;;
    *) fail_pass "The dashboard returned an invalid answer (${answer:-empty}). No action was taken." ;;
  esac

  # Once an update is accepted, the panel expects a result. Save the interrupted result first so the
  # next run can report it after a process exit or reboot.
  before="$(env_get "$ENV_FILE" DESKVOICE_VERSION)"
  rm -f "$KEPT"
  printf 'failed\n\n%s\n' "The agent stopped before the update completed, either because the process was interrupted or the server restarted. Run bash install/healthcheck.sh on the server." > "$PENDING"
  report_on_exit=1
  note "Update request accepted. Installed version: $before"

  code=0
  # Use the exact version the agent advertised and the operator approved. Without --to, a release
  # published in the meantime could take its place.
  if [ -z "$target" ]; then output="No release newer than $before is available for this server."
  else output="$(NO_COLOR=1 bash "$KIT_DIR/update.sh" --yes --to "$target" 2>&1 </dev/null)" || code=$?; fi
  after="$(env_get "$ENV_FILE" DESKVOICE_VERSION)"
  # Read the installation state to determine the outcome. Updater wording can differ across versions.
  if [ "$code" = 0 ] && [ "$after" != "$before" ]; then outcome=succeeded
  elif [ "$code" = 0 ]; then outcome=nothing_to_do
  elif [ "$after" = "$before" ] && NO_COLOR=1 bash "$KIT_DIR/healthcheck.sh" --essential >/dev/null 2>&1; then outcome=rolled_back
  else outcome=failed; fi
  to=""; if [ "$outcome" = succeeded ]; then to="$after"; fi
  kept=0
  if keep_update_output "$output"; then kept=1; else note "Could not save the full update output to $UPDATE_LOG."; fi
  {
    printf '%s\n%s\n' "$outcome" "$to"
    printf '%s\n' "$output" | grep -v '^[[:space:]]*$' | tail -n 40 | mask_secrets | tail -c 6000
  } > "$PENDING.tmp"
  mv -f "$PENDING.tmp" "$PENDING"
  if [ "$kept" = 1 ]; then : > "$KEPT"; fi
  note "Update finished: $outcome (from $before to $after, update.sh exit code $code)"
done
}
main "$@"
