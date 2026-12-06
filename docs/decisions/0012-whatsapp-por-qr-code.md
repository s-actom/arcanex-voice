<a name="0012-whatsapp-por-qr-code-com-o-waha-na-instalação-de-quem-pedir"></a>

# 0012: Pair WhatsApp by QR code with an optional local WAHA service

- **Status:** Proposed. The defaults below applied while the owner choices remained open.
- **Date:** November 11, 2026
- **Decision maker:** The original owner requested QR-code pairing for agent notifications, as
  in DeskcommCRM. Items marked **[owner]** give the default pending a decision under
  `GOVERNANCE.md`. The author made the design choices marked **[builder]**.
- **Origin:** DeskcommCRM's `waha` service and client (`docker-compose.prod.yml` and
  `lib/waha/client.ts`) informed the design. This project did not copy the code. See `CREDITS.md`.

<a name="contexto"></a>

## Context

WhatsApp messages originally went through a DeskcommCRM or custom webhook connector configured
in `whatsapp.connector`. No real connector had exercised that path. An operator running this
project on its own needed another way to send notifications.

This first stage adds an on-demand service, WAHA client, `waha` connector, QR-code pairing, and
a test message. Immediate webhook-based disconnection alerts and reconnection, notification
recipients and escalation chains, and delivery receipts were deferred.

External facts recorded on November 11, 2026:

| Observation | Evidence |
|---|---|
| `devlikeapro/waha:noweb-2026.10.1` was amd64-only, digest `sha256:0d64cce1…85d0c`. The ARM equivalent was `noweb-arm-2026.10.1`, digest `sha256:fce6ae58…7c2c9` | Docker Hub API and `docker buildx imagetools inspect`. Both digests were single-platform indexes |
| The image included Node and `curl`, exposed 3000, and set `WHATSAPP_DEFAULT_ENGINE=NOWEB` | Image configuration from the registry |
| WAHA recommended `WAHA_API_KEY=sha512:<hash>`. Its client sent the actual key in `X-Api-Key` | WAHA security documentation |
| `WAHA_WORKER_RESTART_SESSIONS` defaults to resuming sessions that were running. `WHATSAPP_RESTART_ALL_SESSIONS` starts stopped sessions too | WAHA configuration and session documentation |
| Session states, QR-code timing (60 seconds first, then 20 seconds, up to 6 codes), `check-exists`, and `sendText` were documented. The `sendText` response shape was undocumented | WAHA documentation |

On November 11, 2026, the project measured a temporary container on an 8 GB VPS using the
pinned image without a session:

| Measurement | Result |
|---|---|
| Image download | 18 seconds |
| Disk | 3.19 GB. The registry listed 757 MB compressed |
| Startup | 6 seconds |
| Memory at startup | 431 MiB |
| Idle memory after 2.5 minutes | 363 MiB, with CPU close to zero |
| `/ping` without a key | 200 |
| `/api/sessions` without a key | 401 |
| Whole upstream system idle for comparison | About 320 MiB |

The project had yet to measure memory with a connected number, scan a real QR code, or send a
real message. Application tests used a mock WAHA server.

<a name="decisão-dono-1-quantos-números"></a>

## Owner decision 1: Number of WhatsApp sessions

| Option | Behavior | Cost |
|---|---|---|
| A. One number per organization | All agent messages and team notices go through one WAHA session | Operators cannot separate team and customer numbers |
| B. Multiple numbers | Route each type of message to a session | Adds number selection, routing rules, unmeasured memory per session, and greater exposure to blocking |

Recommend A because one number supports the requested notifications. Use it until the owner
replies. This can be reversed by changing the unique organization index on `whatsapp_sessions`,
which already has its own `id` column.

<a name="decisão-dono-2-onde-mora-o-waha"></a>

## Owner decision 2: Where WAHA runs

| Option | Behavior | Cost |
|---|---|---|
| A. On the installation, on request | Run `waha` in a Compose profile on its internal network. The installer generates the key. Start it only after an operator requests it | About 360 MB idle memory and 3.2 GB disk for installations that enable it |
| B. External WAHA | Operator enters an existing server's address and key | Sends a key to an operator-entered address, which `safeFetch` restricts on internal networks, and could stop another system's session |

Recommend A. The fixed client address is `http://waha:3000`. If an operator already has a WAHA
service, they can keep using the `webhook` connector instead.

The original proposal started WAHA for every installation, even before pairing. The measured
idle memory (363 MiB versus about 320 MiB for the rest of the system) and 3.19 GB image storage
changed the decision. On-demand installation avoids consuming those resources when unused.

<a name="decisão-dono-3-mensagem-para-quem-ligou-pelo-número-conectado"></a>

## Owner decision 3: Messages to the caller from the paired number

| Option | Behavior | Cost |
|---|---|---|
| A. Keep existing sending rules | `send_whatsapp` requires human confirmation, limits sends to five per call, and permits only the caller's or team's number | A new contact increases the chance that the unofficial client will be blocked |
| B. Team notifications only | Send only team notices through the paired number | Removes the ability to send useful call information to the caller |
| C. Remove confirmation for a paired business number | Allow direct sends without human confirmation | Increases blocking and spoofed caller-number risks |

Recommend A, with the risk called out in the panel and [pairing guide](../guides/whatsapp-por-qr-code.md).
Use A until the owner replies. The tool's sending behavior stays the same.

<a name="o-que-vale-enquanto-isso-construtor"></a>

## Implementation decisions **[builder]**

| Area | Behavior at the time of this decision | Implementation |
|---|---|---|
| Engine | Use browserless NOWEB. The documentation described GOWS as a future replacement and gave no preferred engine. DeskcommCRM had operational measurements for NOWEB | `deploy/docker-compose.yml` |
| Image | Pin tag and digest. Compose defaults to amd64. For ARM, set `WAHA_IMAGE` to the corresponding `noweb-arm-*` tag. The kit tests matching versions | `deploy/docker-compose.yml`, `WAHA_IMAGE_ARM64` in `install/_common.sh`, `install/test/17-whatsapp.sh` |
| On-demand service | Use `profiles: ["whatsapp"]`. A fresh install or update without WhatsApp does not pull or start it. The panel shows its cost and an install button for owners and administrators | `deploy/docker-compose.yml`, `whatsapp-panel.tsx` |
| Start or stop | The panel stores `whatsapp_sessions.service_wanted`. The agent reads the second Boolean at check-in, pulls and starts `waha` when requested, or stops and removes its container when disabled. Keep the pairing volume. See [0010](0010-atualizar-pela-tela.md) | `converge_whatsapp` in `install/agent.sh`, `agentCheckIn` in `apps/panel/src/server/update.ts` |
| Host flag | The agent sets `DESKVOICE_WHATSAPP=on` in `deploy/.env`. Kit commands add `--profile whatsapp`. Updates recreate the enabled service and health checks include it | `whatsapp_enabled` and `dc` in `install/_common.sh` |
| Panel service state | Agent reports `absent`, `running`, or `failed`, with `pull_failed`, `start_failed`, or `remove_failed`. The panel combines the state and request to show absent, preparing, running, failed, or removing. Preparing is inferred before the next running report | `readStored` in `apps/panel/src/server/whatsapp.ts` |
| Resource check | Require 5 GB free where Docker stores its images: 3.19 GB unpacked, about 0.76 GB compressed layers during download, and 1 GB of headroom for database health. Below it, skip the pull and report `no_disk` with current and required space. If available memory is below 1280 MB, proceed and report `low_memory` | `WAHA_DISK_NEEDED_MB` in `install/_common.sh`, `converge_whatsapp` |
| Pull failure | Log and retry after 10 minutes to avoid downloading gigabytes every minute | `install/agent.sh` |
| Slow pull | Hold the agent lock during the pull, with a 10-minute deadline. On timeout, check the panel again so an update can be collected within its 15-minute window. Docker keeps downloaded layers. Timeout leaves the panel preparing, without a failure | `WA_PULL_DEADLINE` in `install/agent.sh` |
| Agent absent or silent | The panel explains the condition and gives `bash install/agent.sh` for one run | `whatsapp-panel.tsx` |
| Remove service | Show the button only when there is no connection. Confirm reclaimed memory and disk and ask the operator to check the linked device on the phone. The route rejects an active or pending connection | `changeService` |
| Image removal | Remove only the pinned `devlikeapro/waha@sha256:…` specified by Compose. If another container uses it, report `image_kept` and retry every run. Do not remove the pairing volume or prune unrelated images | `remove_whatsapp_image` in `install/agent.sh` |
| Remaining pairing | On removal, the panel makes a best-effort sign-out. After reinstall, if the database says disconnected but WAHA restores a pairing, the panel clears it. Restoring a database from before pairing has the same effect and requires a new QR scan | `changeService` and `observe` in `apps/panel/src/server/whatsapp.ts` |
| Create the session | An idle service creates no session. Use **Connect** to initialize it. While disconnected, check that no session is running | `apps/panel/src/server/whatsapp.ts` |
| Memory cap | `mem_limit: 1280m`, from DeskcommCRM's observed 893 MiB peak. This project measured 363 MiB idle and had no connected measurement | `deploy/docker-compose.yml` |
| Destination lookup fallback | The November 11 NOWEB docs required its store for listing contacts, chats, and messages, and did not state that `check-exists` needed it. Leave the store disabled to avoid retaining contacts and months of messages. If `check-exists` returns a 4xx or 5xx for the route itself other than a rejected key, send to the original E.164 number and record that verification did not occur in `tool_result` or `notifications.error`. Unexpected responses and timeouts still fail | `sendViaWaha` |
| Key handling | Always generate `WAHA_API_KEY` in `deploy/.env` so on-demand setup need not recreate panel, voice, or routines. Compose delivers it to those services for pairing, tools, and notice delivery. WAHA receives only `sha512:<hash>` | `ensure_waha` in `install/_common.sh` |
| Upgrading | Generate the key without pulling or starting WAHA when it is off. When enabled, pull its image before changing the installation. Failure leaves the database alone | `install/update.sh` |
| WAHA address | Fixed in code. `baseUrl` is for tests. Reads discard a saved `url` for a `waha` connector. The generic settings route will not write the `waha` type | `packages/tools/src/connectors/waha.ts`, `whatsapp.ts` |
| Connector data | A third `whatsapp.connector` option, `{ "type": "waha" }`, with no URL or token. Pairing adds it and disconnect removes it. Settings reject changing or deleting it while a number is connected | `apps/panel/src/server/settings.ts` |
| Replace an external connector | **Connect** confirms with the name of the connector being replaced. If no one scans the code, sending stays unavailable until pairing or reconfiguration | `connect` in `apps/panel/src/server/whatsapp.ts` |
| Send a message | Require `WORKING` without attempting reconnect, look up the canonical destination with `check-exists`, and refuse a number without WhatsApp before sending | `sendViaWaha` |
| WAHA webhooks | None. The panel compares the current and stored states on lookup and issues notices when they change. It sees a disconnect when someone next opens the screen | `record` in `apps/panel/src/server/whatsapp.ts` |
| QR-code polling | Every 5 seconds while waiting for a code or a scan and only while the tab is visible. The code can expire after 20 seconds | `whatsapp-panel.tsx` |
| Reconnect | For `FAILED`, stop, sign out, and start so an invalid pairing can get a new code. For `STOPPED`, restart and retain the pairing | `connect` |
| Disconnect | Sign out to remove the linked device and then stop the session. Name the phone number in the confirmation | `disconnect` |
| Backup | Leave `waha-sessions` out because it holds live credentials. An old copy in `backups/` would not restore the linked device. On a new server, report missing session data and require QR setup again | `install/backup.sh`, pairing guide |
| Test message | Send to the signed-in user's saved WhatsApp number through the same path as tool messages. The server chooses fixed text in the language selected by the panel | `sendTest` |
| Roles | Require `owner` or `admin` for all WhatsApp routes, including QR-code reads | `apps/panel/src/app/api/v1/whatsapp/` |

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Set a WAHA address through the environment or panel | Environment flags cannot be required for operator settings. Panel configuration is option B above |
| Put the key in `app.env` | `migrate` reads that file without needing WAHA |
| Serve the QR code through a dedicated image route | Adds another authorization surface. Use `data:` inside the already protected status response |
| Start WAHA on every installation | Consumes about double the idle memory and adds 3 GB of disk on an installation that may never use it |
| Enable the Compose profile manually | The operator uses the panel. The host command is a recovery path when the agent is unavailable |
| Ask the agent to start an arbitrary service or image | Would give the panel a choice of commands. The pinned service has a dedicated Boolean, as described in 0010 |
| Enable the NOWEB store to support `check-exists` | Docs did not confirm the requirement, and the store retains contacts and months of messages the system does not use |
| Use `WHATSAPP_RESTART_ALL_SESSIONS=True` | Restarts sessions the operator deliberately stopped |
| Delete the WAHA session on disconnect | An unpaired stopped session uses no engine. Deleting it would add an unnecessary request |
| Add connection changes to `call_events` | Status changes are not tied to calls. Use panel notifications |
| Store state only in WAHA | The panel could not identify status changes or when the connection started |

<a name="consequências"></a>

## Consequences

- Enabling WAHA adds a container and a Docker Hub image. The measured cost was about 360 MB idle
  memory and 3.2 GB disk. A registry failure can block an update for installations with WAHA
  enabled. The updater stops before making changes.
- The update agent response gained a second Boolean and the ability to start or remove `waha`.
  See [0010](0010-atualizar-pela-tela.md) and [the security policy](../../SECURITY.md) for boundaries.
- With neither systemd nor cron, the service can be managed by invoking the agent manually.
  The panel gives the command if it cannot reach the scheduled agent.
- The unofficial WhatsApp client may lead to account restrictions or a ban. The panel, guide,
  and security policy explain this risk.
- Panel, voice, and routines now have a key that controls the paired number. See the security
  policy for the consequences of a compromised process.
- Before releasing this design, the project still needed to install WAHA through the real VPS
  agent, measure memory with a paired number, scan a QR code, and send a test message.
