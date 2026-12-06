---
name: deskvoice-instalar
description: 'Install Arcanex Voice on a VPS or diagnose an installation that did not finish. Use for server setup, unreachable dashboards, SIP registration, firewall ports, NAT, RTP, and calls with missing or one-way audio.'
---

# Install Arcanex Voice on a VPS

Begin by asking whether the operator already has a VPS. Give one action at a time. A successful
real-call setup requires a test call with audio in both directions. The
[first-call guide](../../../docs/guides/primeira-ligacao.md) has the complete operator walkthrough.

## Server requirements

Use a VPS with SSH access and at least 10 GB of free storage. The kit accepts Ubuntu 22.04+,
Debian 12+, AlmaLinux 9+, and Rocky Linux 9+. See [supported operating
systems](../../../install/README.md#supported-operating-systems) for the evidence and exceptions.
Upstream version 0.3.0 was installed on an 8 GB, 4 vCPU VPS and used about 380 MiB of RAM and
2.7 GB of disk at idle without WhatsApp. Minimum capacity has not been measured. Published
releases provide prebuilt images when available.

The preparatory script prints requirements and the next command:

```bash
curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/start.sh | bash
```

Ask for server details only when needed. The operator enters the trunk password, AI key, and
dashboard password locally. Use the installer and dashboard for settings. If they cannot express
the configuration, collect a diagnostic report and help the operator open an issue. Destructive
operations such as a restore require a verified absolute path and informed confirmation of the
data that will be replaced.

## Questions before installation

| Ask | Reason |
| --- | --- |
| Which OS and version is on the VPS? Is SSH administrator access available? | The installer supports specific Linux versions. `--force` continues on other environments. Upstream AlmaLinux 9 setup needed a manual Docker start on November 12, 2026. A later installer can start it, pending confirmation on a real VPS. Rocky Linux 9 remains unverified. For firewalld or enforcing SELinux, verify the first call and the dashboard's Phone line check. |
| Does anything use ports 80 or 443? | The installer can use the existing proxy and prints the target port. |
| Is a domain pointed at the VPS? | A domain enables HTTPS. Without one, the dashboard binds to `127.0.0.1` and the installer prints the SSH tunnel command. `DESKVOICE_PANEL_PUBLIC_HTTP=yes` exposes the sign-in page over unencrypted HTTP and is for deliberate testing. |
| Is a SIP trunk available, with server, credentials, phone number, and registration or IP authentication? | A simulated call works without a trunk. The carrier needs the VPS public IP for IP authentication. |
| Is a Gemini or OpenAI key available? | Simulated calls can run without credentials. A live voice engine needs its provider key. |
| Does the provider offer a firewall separate from the operating system? | The provider firewall can block RTP even when local configuration looks correct. |

For a VPS that already runs DeskcommCRM, use the existing Caddy extension and Docker network
alias. A loopback address in one container points into that container. Check the actual network
with `docker network ls | grep _caddy-sites$`. See [co-hosting guidance](../../../docs/guides/na-mesma-vps-do-crm.md).

## Network preflight

| Port | Protocol | Purpose |
| --- | --- | --- |
| 80 and 443 | TCP | Dashboard and HTTPS certificate |
| 5060 | UDP | SIP signaling |
| 10000–10200 by default (`RTP_START`–`RTP_END`) | UDP | Call audio |

```bash
ss -tulpn | grep -E ':(80|443|5060)\b'
curl -4 -s https://ifconfig.me; echo
hostname -I
```

A different public and local interface IP indicates NAT. The installer configures Asterisk to
advertise the public address. Keep both addresses for troubleshooting. Check UDP rules on the VPS
provider's firewall or the host's `DOCKER-USER` chain. The test recorded in
[UFW and Docker](../../../docs/fundacao/ufw-e-docker.md) shows that the published Docker UDP ports
bypassed ordinary UFW filtering.

## Run the installer

```bash
git clone https://github.com/s-actom/arcanex-voice.git
cd arcanex-voice
bash install/install.sh --dry-run
bash install/install.sh
```

The installer reuses current settings and credentials when rerun. It generates missing credentials,
starts services, applies migrations, creates the first owner, and prints the dashboard address.
After an interruption, fix the error shown and rerun. Use `bash install/diagnose.sh` to see the
installed version.

- When the checkout has no published release tags, the installer builds the images locally.
- If a published image cannot be downloaded, the installer reports the Docker error and a
  `docker pull` command for diagnosis. Check the network and registry before retrying.
  `--build` explicitly builds the current checkout.

## Verify the services

Run `bash install/healthcheck.sh`. The console reports `ok`, `warn`, or `fail` for each check.
Exit code `0` means no failures, `1` means an essential check failed, and `2` means only
nonessential checks failed.

| Check | What to inspect |
| --- | --- |
| Database | PostgreSQL logs and free disk space |
| Asterisk | Container logs, especially whether another service uses UDP 5060 |
| Dashboard | The `panel` log if the service fails internally. For browser-only failures, check the SSH tunnel, DNS, ports 80 and 443, or the existing proxy. |
| Update agent | If the dashboard rejected the agent URL instead of Caddy, the container may still have the old configuration. Use the restart command in the check output. |
| Voice worker and routines | Their container logs and database connectivity |
| Phone line | An unconfigured line is expected at first. For a registered line that fails, check credentials, authentication mode, and the carrier's allowed IP. |
| Voice engine | Configure an AI key in the dashboard. Provider rejection appears in the check output. |
| WhatsApp | Enable the optional service from Settings. For service errors, see `docker compose -f deploy/docker-compose.yml --profile whatsapp logs --tail 50 waha`. If its generated key is missing, run the updater. The dashboard shows whether a number is connected. |
| Ports and disk | Follow the port or disk details in the diagnostic output. |

## Configure and place a test call

Set up the trunk and number in Phone line, check the line, configure the AI key, create or configure
the agent, and assign the number. Use `deskvoice-operar` for the dashboard details. Call the number
from a phone and verify the agent hears you and you can hear it.

| Symptom | Next check |
| --- | --- |
| Busy signal, unknown number, or no connection | Trunk registration, carrier credentials, and UDP 5060 |
| Calls connect with missing or one-way audio | Public address in Asterisk and the provider's UDP RTP rules |
| The agent immediately refuses the call | Call timeline and voice engine credentials |
| The agent stops mid-call | Call timeline, provider status, and provider limits |
| The agent answers but does not complete the task | Agent instructions, enabled tools, and timeline tool events |

For silent calls, check RTP at the provider, compare the IP announced by Asterisk with the
VPS public IP, and rerun the installer if the address changed. Audio that reaches only the
caller can indicate blocked inbound RTP. Audio that reaches only the agent can indicate a bad
advertised address. If the problem persists, run `bash install/diagnose.sh` and inspect the
redacted report before sharing it.

## Back up the installation

Run `bash install/backup.sh` and keep a copy off the VPS. The command header documents scheduled
backups. Outbound calls start disabled. Read the
[outbound calling policy](../../../docs/doctrine/ligacoes-de-saida.md) before enabling them.
See [costs](../../../docs/guides/custos.md) for provider usage and measurement.
