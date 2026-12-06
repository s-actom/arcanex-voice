<a name="conectar-o-número-à-ligação-pelo-whatsapp"></a>

# Connect a number for WhatsApp calls

An agent can answer calls to your business on WhatsApp using the same tools, recording notice,
and limits as a phone call. Install the service, pair the number, and choose the agent.

The call appears as inbound under **Calls**. When WhatsApp hides the caller's number (`@lid`),
Arcanex Voice displays the number reported by the call, which WhatsApp does not verify. This is
similar to a number supplied by a carrier. The vendored WaCalls source includes the inherited fix that forwards the number. See the
[WaCalls source and build notes](../../deploy/wacalls/README.md) and [upstream PR #69](https://github.com/JotaDev66/WaCalls/pull/69).
The original project verified caller identification on a real call on November 13, 2026,
using its previous build. At that stage, the call list and timeline did not yet have a separate
WhatsApp channel. See the [WhatsApp calling design](../specs/2026-11-12-ligacao-pelo-whatsapp.md).

<a name="antes-de-conectar-o-risco"></a>

## Before connecting

[WaCalls](https://github.com/JotaDev66/WaCalls) is an unofficial WhatsApp client. It pairs the
number as a linked device and uses WhatsApp's calling protocol outside Meta's official API.
WhatsApp's terms prohibit automated access and allow account suspension. WhatsApp can restrict
or block the number without notice. Use a dedicated business number. Pairing may stop working if WhatsApp requires a newer client than the one the project packages.

<a name="o-mesmo-número-no-whatsapp-por-qr-code-e-na-ligação"></a>

## Using the same number for messages and calls

The project owner allowed one number to handle both on November 12, 2026. Each service takes a
linked-device slot. The panel warns if you pair the same number because a ban would stop both
calls and messages.

<a name="quantos-aparelhos-conectados"></a>

## Linked-device limits

WhatsApp decides which devices ring. WhatsApp's [multi-agent help page](https://faq.whatsapp.com/395911122612120/),
checked November 20, 2026, said that with more than four linked devices, calls ring on the main
phone only. It did not say whether it counts the phone itself. In report #489, a WhatsApp Business
account with four linked devices including Arcanex Voice rang only on the main phone. WhatsApp Web,
which had rung before, also stopped receiving calls. The cause was unverified.

Keep **at most two other linked devices** alongside Arcanex Voice until this behavior is understood.
Place a test call after pairing. The WhatsApp calls row in **Health** reports success after a
call has arrived since pairing. If only the main phone rings, WhatsApp did not deliver the call
to Arcanex Voice. Remove a different device from **Linked devices** and try again.

<a name="instalar-o-serviço"></a>

## Install the service

An owner or administrator opens **Phone line → WhatsApp calls** and selects **Install the
WhatsApp calls service**. The panel records the request. The server agent (`install/agent.sh`)
checks for 1.2 GB of free disk, builds the service from the pinned archive, and starts it.
The panel shows progress.

The compressed image in the original implementation measured 18.5 MB in its registry on
November 12, 2026. Running memory and disk use for the Arcanex Voice build have yet to be measured. The memory cap is 256 MB.

The service uses the server's internal network. Only the voice process connects to it with a
token from the installer. You do not need to enter that token.

<a name="conectar"></a>

## Pair the number

1. Click **Connect** and wait for the QR code.
2. On the phone, open **WhatsApp → More options** (or **Settings**) **→ Linked devices → Link a
   device**, and scan the code.
3. The panel shows the connected number and connection time and posts a notification.

The code refreshes automatically and expires after a few minutes. If time runs out, select
**Generate new code** to replace the previous attempt.

<a name="o-agente-que-atende"></a>

## Choose the answering agent

After pairing, choose an agent in **Who answers**. Without an agent selected, Arcanex Voice leaves
calls ringing and reports the missing selection in **Health**.

- The agent answers as soon as the call arrives, as decided by the project owner on November
  12, 2026. The business phone rings and stops.
- The recording notice plays before the greeting. The agent's cost and duration limits apply.
- A WhatsApp call counts against the organization's concurrent inbound limit alongside carrier calls.
- If the agent is unavailable, no agent is selected, or the limit has been reached, the call
  keeps ringing on linked devices. Arcanex Voice records the refusal in **Calls** and posts a panel
  notification. It leaves the WhatsApp call itself open.
- WhatsApp calls cannot transfer to a person. The agent offers to take a message with
  `notify_human`. The agent's transfer number is unused on this channel.
- If the engine has no key or drops mid-call, the caller hears three beeps and the call ends.
  The panel receives a notification.

WhatsApp delivers audio at 16 kHz. Arcanex Voice uses 8 kHz phone-quality audio.

<a name="quando-o-número-cai"></a>

## If the connection drops

If WhatsApp ends the session or someone removes the device, the panel and **Health** report it
as disconnected, and the panel posts a notification. WhatsApp disconnects linked devices when
the main phone goes unused for more than 14 days. Choose **Connect again** and scan the code to
restore the connection.

The panel detects the drop when someone opens **Phone line** or **Health**, as with QR-code messaging.

<a name="desconectar-e-remover"></a>

## Disconnect or remove the service

**Disconnect** removes the linked device and deletes its service session. To remove the service,
disconnect the number first. **Remove the service** stops the container and removes the image.
The `wacalls-data` volume remains on the server and is outside the backup. Pair again after
restoring a backup or moving to a different VPS.

<a name="na-vps"></a>

## Checks on the VPS

- Service status: `bash install/healthcheck.sh`, under **WhatsApp calls**.
- Service logs: `docker compose -f deploy/docker-compose.yml --profile whatsapp-calls logs --tail 50 wacalls`.
- Update agent log: `deploy/agent/agent.log`.
