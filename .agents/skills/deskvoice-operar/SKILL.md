---
name: deskvoice-operar
description: "Operate an existing Arcanex Voice installation. Configure agents, phone lines, outbound calls, and WhatsApp, understand timelines and costs, and update, back up, restore, or diagnose an installation."
---

# Operate Arcanex Voice

Use the panel for routine changes. If a feature requires SSH or manual file edits, check whether a
panel control already exists and file an issue if it does not. Section 7 covers the installation
scripts that run on the server.

Verify screens, fields, and numbers in the user's panel or under `apps/panel/src/app/`.

## 1. Configure an agent

Use the Agents screen.

| Field | What to set |
|---|---|
| Name and role | How the caller knows the agent, for example "Ana, reception" |
| Instructions | State the role, its scope, when to involve a person, and what to do when unsure. Write short lines for speech |
| Greeting | The first line the caller hears. When set, the agent speaks first |
| Voice engine | Gemini Live or OpenAI Realtime, with a key in Settings → Artificial intelligence. Use the simulated engine for a demo |
| Tools | Enable only the tools named in the instructions, with a clear trigger for each |
| Maximum duration | Defaults to 600 seconds. The call ends with a notice at the limit |
| Cost ceiling per call | Defaults to 500 cents. At the limit, the call ends and records an event |
| Transfer number | The destination when a person is needed. Without it, `transfer_to_human` has nowhere to send the call |

The foundation tools are `end_call`, `transfer_to_human`, `notify_human`, `request_approval`,
`send_whatsapp`, `send_dtmf`, `call_webhook`, and `create_task`.

### Ask the team a yes-or-no question

With `request_approval`, the agent can ask the team a question while the caller waits, without a
transfer. For example, ask if the doctor sees patients on Saturdays or has an opening that
afternoon. The team sees the question in Approvals and in notifications. The agent relays the
answer from Approve or Deny.

| Setting | Behavior |
|---|---|
| Answers | `approved` means yes, `denied` means no, and `expired` means nobody answered in time. Word the question so approval means yes. There is no free-text response |
| Timeout | 30 to 300 seconds, with a default of 120. The caller waits on the line |
| No reply | Settings → Calls determines the fallback for an unanswered request. The default is deny. If set to approve, a timeout becomes yes without a reply from the team. Keep deny for this use |
| Limit | At most three requests per call |
| When to use it | Use while someone is watching the panel. Otherwise use `create_task` or `notify_human` so the team can follow up |

Example instruction for the agent:

> If the caller asks about scheduling or availability and you do not know the answer, use
> `request_approval` to ask the team a yes-or-no question, such as "Is the doctor seeing patients
> this Saturday?" Include who asked and why. Approval means yes and denial means no. If nobody
> responds, say the team will confirm and get back to the caller.

After changing instructions, make a call, reproduce the difficult case, and check the timeline.

## 2. Configure a phone line

1. Add the trunk on the Phone line screen. Set server, username, password, and authentication
   by registration or IP, as specified by the carrier. The system encrypts the password at rest.
2. Run the screen's verification. It reports whether the trunk registered and shows errors.
3. Add the number in international format (`+5531999998888`) and assign it to the agent.

The panel generates the Asterisk configuration. If registration fails, check credentials,
authentication mode, and whether the carrier allows the VPS public IP in IP mode. For calls
without audio, check networking with `deskvoice-instalar`.

With a registered trunk and inbound calls that never reach the agent, Asterisk may reject them
before the dialplan. "No matching endpoint found" can mean an unknown carrier address.
"extension not found" means the number is absent from the dialplan. These NOTICE messages do
not appear in `docker compose -f deploy/docker-compose.yml logs asterisk`. With server access,
add a temporary channel using `asterisk -rx "logger add channel /tmp/recusas.log notice"`.
Repeat the call, read the matching lines with `grep`, then remove the channel with
`asterisk -rx "logger remove channel /tmp/recusas.log"` and delete the log. See
`install/README.md` for the full `docker compose exec` commands. The log grows without a cap
while the channel is active. Use it for only a few minutes. The channel disappears on restart.

## 3. Configure outbound calls

Outbound calls start disabled. To enable them, the owner declares the purpose and legal basis.
The following rules apply to every call.

| Rule | Default |
|---|---|
| Daily ceiling per line | 200 |
| Calling window | 09:00 to 20:00 in the configured time zone (`America/Sao_Paulo`) |
| Attempts per contact | 3 |
| Do-not-call list | Numbers on the list are never called. Add anyone who asks to stop receiving calls |
| Recording notice | Spoken at the start of the call |

Each refusal shows a reason on screen. Bulk list dialing and bypasses for the screen's ceiling are
outside the product scope. Mass dialing can get the operator's line blocked and harms recipients.

Before enabling outbound calls, review the [outbound policy](../../../docs/doctrine/ligacoes-de-saida.md)
and [Brazilian compliance guide](../../../docs/guides/conformidade-brasil.md) with the operator.
Verify the source and date of any telecommunications rule before telling the operator what is
permitted.

## 4. Read a call timeline

Open a call from Calls to see its events in order.

| Event | Meaning |
|---|---|
| `call_started`, `call_answered` | The call arrived and the agent answered |
| `recording_notice` | The system spoke the recording notice |
| `transcript_user`, `transcript_agent` | What each person or agent said |
| `tool_called`, `tool_result` | The agent invoked a tool and received its result |
| `approval_requested`, `approval_decided` | The agent asked for approval and received a decision or timed out |
| `human_notified` | A team member received a notification |
| `transfer_started`, `transfer_completed` | The call transferred to a person |
| `engine_failed` | The voice engine failed during the call and the caller heard a fallback |
| `call_refused` | The system refused the call for a recorded reason, such as `engine_not_configured` |
| `cost_ceiling_reached` | The call hit its cost ceiling and ended |
| `call_ended` | The call ended with a recorded reason |
| `task_queued`, `task_finished` | Work left to run after the call, such as a summary, notification, or webhook |
| `outcome_not_classified` | Outcome classification failed due to a rejected key, unknown model, missing credit, provider failure, malformed reply, or the call already at its cost ceiling. Check the outcome, analysis, and transcription settings |

- When a tool did not run, check whether the tool is enabled and its trigger is in the
  instructions. If it ran and failed, read `tool_result` for missing configuration or downtime.
- When a transfer seems premature, the operator reads the transcript before `transfer_started`.
  Instructions that transfer whenever the agent is unsure can send too many calls to people.
- When a caller waited and hung up, look for `approval_requested` without a decision. A timeout
  applies the fallback. Check Approvals and the notification recipients.
- For a dropped call with `engine_failed`, check the AI provider's account and usage limit.

## 5. Read costs

Costs estimates each call by engine from provider usage and the published rates checked on the date
specified by the engine. Use the provider invoice for actual charges. AI cost excludes the carrier
and VPS. Shorter instructions, lower maximum duration or per-call ceilings, and earlier transfer
for requests the agent cannot handle can reduce usage. See the [cost guide](../../../docs/guides/custos.md).

## 6. Connect WhatsApp by QR code

The agent sends alerts and caller messages through a WhatsApp number connected by QR code.
Only owners and administrators can see the settings. Treat the first connection as a test because
this workflow has yet to be verified with a real number.

Arcanex Voice leaves the optional service uninstalled by default. On 0.3.0, measured on November 12,
2026 on an 8 GB VPS with no number paired, the service used about 323 MiB RAM and 3.2 GB disk.
Idle Arcanex Voice used about 380 MiB RAM. Memory with a paired number was unmeasured.
State the resource cost before enabling the service and install it only when needed.

WAHA is an unofficial WhatsApp client and WhatsApp may block the number. Use a dedicated number.
Keep personal numbers and the company's primary number out of this workflow.

| Step | What happens |
|---|---|
| Install the service | Request installation on the WhatsApp screen. The server update agent downloads and starts the service within a few minutes. The panel shows progress |
| Connect | Scan the QR code in WhatsApp under Linked devices → Link a device. The first code lasts 60 seconds. Later codes last 20 seconds, up to six. Generate a new code if it expires |
| Replace an external connector | The panel requests confirmation before replacing the connector and erasing its stored token |
| Check a connection | The panel shows the number and when it connected. A test message goes to the signed-in user's WhatsApp number from My contact |
| Disconnect | Confirm the named number. The device disappears from Linked devices. Scan a new QR code to reconnect |
| Remove the service | Available after disconnecting. Within a minute it releases memory and removes only its 3.2 GB image. The old pairing stays unused. Reinstalling requires a new QR code. Check Linked devices on the phone to verify the device was removed |

| Symptom | Cause | Action |
|---|---|---|
| Connection dropped | The phone removed the device or WhatsApp ended the session | Reconnect. A QR code may be required |
| Session stopped | The service restarted without resuming | Reconnect. No QR code required |
| Pairing data missing | A backup restored to another VPS excludes pairing | Reconnect with a new QR code |
| Service preparation stalls and the update agent is unavailable | The server agent has not picked up the request | Run `bash install/agent.sh` on the server to process the request. Use `sudo bash install/agent.sh --install` to restore scheduling |
| Low disk space | The agent did not download because it requires 5 GB free | Free disk space, for example from old backups, or expand the disk. It retries in about 10 minutes |
| Low memory warning with service up | The free memory was below the service limit (1280 MB) during install | Monitor the server and remove the service if memory becomes constrained |
| Image remains after removal | Another container uses the same image | The server retries every minute. Run `bash install/agent.sh` to retry immediately. Avoid `docker image prune` and `docker system prune`, which can delete images other systems need |
| Failed download | Network, Docker Hub outage or rate limit, or disk space | Check `df -h` and `deploy/agent/agent.log`. Retries run after about 10 minutes |
| Service key missing | The installation used an older updater | Run `bash install/update.sh` once |
| Service did not respond | The `waha` container stopped | Check WhatsApp in `bash install/healthcheck.sh` and inspect `docker compose -f deploy/docker-compose.yml --profile whatsapp logs --tail 50 waha` |
| Message did not arrive while connected | The recipient lacks WhatsApp or WhatsApp restricted the connected number | Check `tool_result` on the call timeline. If restricted, leave the session connected, stop messaging new contacts, and wait |

- The panel detects a disconnected session only when someone opens it. With the panel closed,
  failed sends record a reason in the timeline without an alert.
- Each organization can connect one number. The WAHA service belongs to this installation.
- Do not suggest messaging lists or contacting strangers first. That can lead to number blocking.
- If the service cannot verify the number's address, the message goes to the number as supplied,
  and the timeline records that the address was not verified.
- A failed WhatsApp alert appears in the call timeline as a failed task. This version does not
  show its failure reason in the panel.

See the [WhatsApp QR guide](../../../docs/guides/whatsapp-por-qr-code.md).

## 7. Maintain the installation

Run server commands from the project directory on the VPS.

| Task | Command or screen | What to expect |
|---|---|---|
| Health | `bash install/healthcheck.sh` | One line per component. Warnings indicate missing configuration. Failures indicate a broken check |
| Backup | `bash install/backup.sh` | The script reports completion after restoring the dump into a temporary database and checking row counts. Keep a copy off the VPS |
| Update in the panel | Manage installation → Update → Version and update | Shows installed and latest published versions and intervening release notes. The owner or an administrator confirms with their password. The system goes offline for a few minutes and active calls drop. The server agent sees only the update request. It applies the version named at confirmation if notes are published and no newer release has appeared. If a newer release appears, request the update again. The panel reports success, unchanged version, or failure with the end of the updater output. The three most recent full logs are `deploy/agent/last-update.log`, `.1`, and `.2`. If the agent is absent or unresponsive, or the installation is `local`, the panel shows a command. See `deploy/agent/agent.log` and the Update agent health line. Requests expire after 15 minutes without pickup or 30 minutes without a result. See the [update guide](../../../docs/guides/atualizar.md) |
| Update in the terminal | `bash install/update.sh` | Backs up, changes version, applies migrations, checks health, and rolls back if unhealthy. Applies the latest published release or a specified version such as `--to 0.3.0`. It stops before making changes and reports a test command if the release image cannot be downloaded. Read any "Action required" notes before updating. From 0.1.0, run it again after updating to install the panel update agent |
| Install or repair the update agent | `sudo bash install/agent.sh --install` | Sets up `deskvoice-agent.timer` on systemd or cron otherwise. Use `--dry-run` to preview. The installer and updater already perform this step |
| Restore | `bash install/restore.sh latest` | Replaces the current database after checking counts. Use `--with-config` when moving VPS. Backups exclude WhatsApp pairing. Scan the QR code again on another VPS |
| Ask for help | `bash install/diagnose.sh` | Generates a report without secrets to attach to an issue |

Before restoring, ask for confirmation and name what the restore will replace.
