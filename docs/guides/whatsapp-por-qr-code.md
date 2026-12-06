<a name="conectar-um-whatsapp-por-qr-code"></a>

# Connect WhatsApp messaging by QR code

Arcanex Voice can send WhatsApp notifications to your team and messages to callers. Pair a number
by scanning a QR code as you would for WhatsApp Web. [WAHA](https://github.com/devlikeapro/waha)
maintains the session as a separate service on the installation's internal network.

WAHA runs only if you install it from the panel. Its resource usage is comparable to Arcanex Voice
itself, and you can remove it when you no longer need it.

| Resource | Upstream release 0.3.0 on an 8 GB VPS, November 12, 2026 |
|---|---|
| Idle memory, without a paired number | About 323 MiB (idle Arcanex Voice alone used about 380 MiB) |
| Memory with a paired number | Unmeasured. The cap is 1280 MB |
| Disk | 3.2 GB |
| Download and start | Under one minute on the test VPS. The panel gives an estimate of a few minutes |

As of November 11, 2026, tests used a simulated WAHA service. They had yet to pair a real number,
scan a real QR code, or send a real message. Treat the first connection as a test.

<a name="antes-de-conectar-o-risco"></a>

## Before connecting

WAHA is an unofficial client outside Meta's official API. WhatsApp can restrict or block the
number without notice, and an appeal may be unavailable. No Arcanex Voice setting eliminates that
risk.

- **Use a dedicated number.** Keep personal and main business numbers separate from notifications.
- **Avoid contacting strangers first.** Arcanex Voice sends only to the caller or registered team
  members. Messages to callers require a person to confirm the displayed number, which can be
  spoofed. See **Settings → WhatsApp → Send directly to the caller**. Even with confirmation,
  a message can start a new conversation with that contact.
- **Keep message volume low.** WAHA's guide suggested at most four messages per hour to the
  same contact with pauses, and avoiding sends to many contacts in succession. Arcanex Voice caps
  sends at five per call.
- **Use an established account.** WAHA's guidance recommends a profile name, photo, and normal
  account use before pairing. Arcanex Voice excludes bulk sending.

The project read [WAHA's blocking guidance](https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/)
on November 11, 2026. Check the source before relying on its numbers.

If WhatsApp restricts the number, the session may remain connected while messages to new
contacts fail. Stop sending to new contacts and wait. Disconnecting and reconnecting does not
remove the restriction.

<a name="instalar-o-serviço"></a>

## Install the service

The owner and administrators can access the WhatsApp settings.

1. Open **Settings → WhatsApp**. The panel shows the service status and resource estimates.
2. Click **Install the WhatsApp service**. The panel records the request, and the server's
   update agent downloads and starts the service on its next one-minute run.
3. Wait for the panel to show **Connect**. It posts a notification when the service is ready.

| Panel message | Meaning | What to do |
|---|---|---|
| The agent has not talked to the panel, or stopped responding | The update agent installs the service and is not running as expected | Run `bash install/agent.sh` on the VPS to handle the request now. Run `sudo bash install/agent.sh --install` to resume scheduled runs |
| Insufficient disk space | The agent requires 5 GB of free disk before downloading | Free disk space, for example by moving old backups from `backups/` off-host, or increase the disk. The agent checks again after about 10 minutes |
| Low memory, with the service running | Available memory was below the service cap (1280 MB) when it started | Monitor the VPS. Remove the service or increase available memory if needed |
| Could not download the service | Possible causes include VPS connectivity, Docker Hub availability or rate limits, and disk usage | Check disk space with `df -h`. The agent retries in about 10 minutes |
| Downloaded the service but could not start it | The server may be short of memory or disk space | Read `docker compose -f deploy/docker-compose.yml --profile whatsapp logs --tail 50 waha` |
| This server does not have the service key | The installation used an older updater | Run `bash install/update.sh` once on the VPS |

<a name="conectar"></a>

## Pair a number

1. Read the notice once the service is running.
2. Click **Connect**. If an external DeskcommCRM or webhook connector is already configured, the
   panel asks you to confirm its replacement. This erases the stored token.
3. When the QR code appears, open **WhatsApp → More options** (or **Settings**) **→ Linked
   devices → Link a device** on the phone and scan it.
4. The first code lasts 60 seconds. Later codes last 20 seconds each, up to 6 codes total. If
   all codes expire, choose **Generate new code**.
5. The panel shows the number and when it connected, and posts a notification.
6. Click **Send test message**. Arcanex Voice sends to your own number registered under
   **Settings → Your account → My contact**. Add your number there if the panel prompts you.

Once connected, `notify_human` sends notifications to team members with a registered number.
`send_whatsapp` sends to the caller's or team's number, subject to the same destination checks,
human confirmation for the displayed caller number, and limit of five messages per call.

<a name="o-que-a-tela-mostra"></a>

## Connection status

| Status | Meaning | Action |
|---|---|---|
| Service not installed | The default state | Install if you need it |
| Preparing the service | The server is downloading and starting it | Wait a few minutes |
| Removing the service | The server is removing it | Wait up to one minute |
| Disconnected | The service is running without a paired number | Pair a number or remove the service |
| Preparing the connection | A session is starting | Wait a few seconds |
| QR code | The session is waiting for pairing | Scan with the phone that owns the number |
| Connected | The number can send messages | Send a test message or disconnect |
| The connection dropped | Someone removed the device or WhatsApp ended the session | Choose **Connect again**. You may need to scan a new code |
| The session is stopped | WAHA restarted without resuming the session | Choose **Connect again**. No QR code is required |
| The service no longer has the connection data | The server was restored or moved, or the volume was removed | Choose **Connect again** and scan the code |
| The QR code was not scanned in time | All six codes expired | Choose **Generate new code** |

This version notices a drop on the next visit to Settings. In the meantime, failed sends log
the reason in their call timelines. Immediate disconnect alerts were planned for a later stage.

<a name="quando-um-envio-falha"></a>

## Troubleshoot a failed send

- **The paired number is disconnected.** The agent tells the caller the message could not go
  out. The `tool_result` event records why. Reconnect from the panel.
- **The destination has no WhatsApp account.** Arcanex Voice checks the number's address with
  WhatsApp before sending. In Brazil, WhatsApp may store a number without the ninth digit. If
  WhatsApp says the number is absent, the agent tells the caller and sends nothing.
- **The address lookup failed.** Arcanex Voice sends to the supplied number and marks the destination
  unverified in the timeline. The message may fail to reach a number WhatsApp stores differently.
- **The team's WhatsApp notice failed.** The panel still shows the notice. The originating call's
  timeline records a failed task, without showing the cause in this version.

<a name="desconectar"></a>

## Disconnect a number

Open **Settings → WhatsApp → Disconnect**. The confirmation names the number. The linked device
is removed, WhatsApp notices and messages stop, and you need to scan a QR code to reconnect.

The external WhatsApp connector is locked while a number is paired. Disconnect the number
before configuring a different connector.

<a name="remover-o-serviço"></a>

## Remove the service

With no number paired, choose **Remove the WhatsApp service**. The confirmation explains that
WhatsApp messaging will stop and memory will be freed. Within a minute, the server agent stops
and removes the container. It then removes the service image (3.2 GB).

- If the panel says files remain, another service may be using the same image. The server
  retries once a minute. To retry now, run `bash install/agent.sh`.
- The panel attempts to unlink previously paired devices. On the phone, open **Linked devices**
  and remove the device if it is still listed.
- The old pairing stays unused in a Docker volume. After reinstalling, scan a QR code to pair again.

While the service downloads, a panel update request waits at most 10 minutes. A download can
run for 10 minutes per agent pass and resume on the next one.

<a name="na-vps"></a>

## Checks on the VPS

| Item | Details |
|---|---|
| Service | `waha` in `deploy/docker-compose.yml` runs only after a panel install. It stays on the internal Docker network without a published port. Its built-in panel and API documentation are disabled |
| Memory | About 323 MiB without a paired number in 0.3.0. Memory with a paired number is unmeasured. The `mem_limit` is 1280 MB |
| Disk | Measured at 3.2 GB |
| Health | Run `bash install/healthcheck.sh` and check `WhatsApp`. The uninstalled state is normal. Once installed, the check reports whether the service responds. Use the panel to see the paired number |
| Logs | `docker compose -f deploy/docker-compose.yml --profile whatsapp logs --tail 50 waha` for service logs, and `deploy/agent/agent.log` for update agent actions |
| Updates | If WAHA is installed, the updater downloads its image before changing anything. Otherwise, it skips the WAHA image |
| Backup | Pairing stays in `waha-sessions`, outside the backup. Scan the QR code again after restoring to a new VPS |
| Key | The installer generates `WAHA_API_KEY` in `deploy/.env`. No manual entry is needed |

<a name="um-número-por-instalação"></a>

## Number limit

This version allows each organization to pair one number using its installation's WAHA. Using
an existing external WAHA or connecting multiple numbers remains open. See [decision 0012](../decisions/0012-whatsapp-por-qr-code.md).
