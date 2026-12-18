# Arcanex Voice installation kit

Run the scripts over SSH on the server that will host Arcanex Voice. The installer checks the services and the dashboard address before reporting readiness.

<a id="antes-de-ter-servidor"></a>
## Before you have a server

Run the preparation guide on your Mac or Linux computer:

```bash
curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/start.sh | bash
```

It explains the server requirements and prints the command to run after connecting to your VPS.

<a id="em-uma-linha"></a>
## Installation

On the VPS:

```bash
curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/get.sh | bash
```

`get.sh` installs Git if needed, downloads Arcanex Voice into `~/arcanex-voice`, and starts the installer. It reuses an existing checkout from the same origin. Set `DESKVOICE_DIR` to choose a different directory and `DESKVOICE_REPO` to choose a different repository.

## On your own computer

ARCANEX Voice also runs on a personal computer, without a domain or a server. The dashboard opens at `http://localhost:3080` and only that computer can reach it. On a Linux desktop, the telephone ports (5060/udp and 10000-10200/udp) also answer on your local network.

**macOS 13 or later**, Apple Silicon or Intel, 6 GB of memory. Open Terminal and run:

```bash
curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/mac.sh | bash
```

**Windows 11, or Windows 10 version 2004 or later**, 6 GB of memory. Open PowerShell and run:

```powershell
irm https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/windows.ps1 -OutFile "$env:TEMP\arcanex-voice.ps1"
powershell -ExecutionPolicy Bypass -File "$env:TEMP\arcanex-voice.ps1"
```

**Linux desktop** (Ubuntu or Debian): run the installation command above and press Enter when the installer asks for a domain.

The macOS installer creates a small Linux virtual machine with [Lima](https://lima-vm.io). The Windows installer uses WSL2 and asks for administrator rights and a restart only when WSL2 is off. Both run the same Linux installer, start ARCANEX Voice when you sign in and put a shortcut on the Desktop. Run the same command again to resume after an interruption. ARCANEX Voice and Arcanex CRM can run on the same computer, and each one is removed on its own.

To remove ARCANEX Voice and all its data, on Linux, macOS and Windows, in this order:

```bash
curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/uninstall.sh | bash
```

```bash
curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/mac.sh | bash -s -- --uninstall
```

```powershell
irm https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/windows.ps1 -OutFile "$env:TEMP\arcanex-voice.ps1"
powershell -ExecutionPolicy Bypass -File "$env:TEMP\arcanex-voice.ps1" -Uninstall
```

| System | Status on December 10, 2026 |
| --- | --- |
| Ubuntu 22.04 and 24.04 (amd64 and arm64, including Ubuntu Desktop), Debian 12 (arm64) | Installed and used on clean machines. Removed and reinstalled on Ubuntu Desktop |
| macOS 27 on Apple Silicon | Installed, used, removed and reinstalled on a real Mac |
| Windows Server 2025 (amd64, WSL2) | Installed, used, restarted, removed and reinstalled on real Windows |
| Windows 11 | The first step, turning on WSL2, was verified. The rest uses the same steps as Windows Server 2025 and is not yet verified |
| Windows 10 and macOS on Intel | Not yet verified |

<a id="sistemas-aceitos"></a>
## Supported operating systems

Ubuntu 22.04+, Debian 12+, AlmaLinux 9+, and Rocky Linux 9+ are accepted. On other systems, the installer stops before making changes unless you set `--force`. Use a VPS with at least 10 GB of free disk space. Installation was verified on a VPS with 8 GB of RAM and 4 vCPUs. The minimum RAM for installation has yet to be measured.

- **Ubuntu** was used for the original installation verification.
- **AlmaLinux 9.8** was installed on November 12, 2026 after starting Docker manually. The 0.13.0 installer started Docker automatically in the same environment on November 15, with dashboard access and WhatsApp pairing intact. The same VPS updated from 0.9.0 to 0.13.0 using `install/update.sh`.
- **Rocky Linux 9** is accepted because it is in the same distribution family as AlmaLinux. A real installation has yet to be verified.
- **RHEL** is unsupported. The installer has not been verified with its package subscription requirements.

If Docker is unavailable, the installer offers to install it using Docker's script. When Docker is using SELinux in `Enforcing` mode the installer warns and continues. That configuration has yet to be verified. For `firewalld` and `ufw`, see the [Docker port and firewall measurements](../docs/fundacao/ufw-e-docker.md).

<a id="ordem-de-uso"></a>
## Common operations

```bash
# Install on the VPS over SSH
git clone https://github.com/s-actom/arcanex-voice.git
cd arcanex-voice
bash install/install.sh

# Check service health
bash install/healthcheck.sh

# Create a backup
bash install/backup.sh

# Update from the terminal, or use Settings → Version and updates in the dashboard
bash install/update.sh

# Collect a diagnostic report when asking for help
bash install/diagnose.sh
```

Configure the voice engine key, SIP trunk and phone number, and agent in the dashboard.

<a id="o-que-cada-script-faz"></a>
## Script reference

| Script | Purpose |
|---|---|
| `start.sh` | Prints server requirements and the next command on your computer. |
| `get.sh` | Downloads the checkout and starts the installer. |
| `install.sh` | Checks the machine and network, installs the services, creates the first account, and verifies dashboard access. |
| `healthcheck.sh` | Reports each service separately. Use `--json` for monitoring. |
| `backup.sh` | Saves the database, environment files, and generated Asterisk configuration after verifying the dump. |
| `restore.sh` | Replaces the database after checking row counts against the backup manifest. Type `RESTORE` to confirm. |
| `update.sh` | Backs up before updating, and rolls back if essential checks fail. |
| `agent.sh` | Polls for dashboard update requests and optional WhatsApp service changes. |
| `docker-user.sh` | Manages persistent rules for ports published by Docker. |
| `diagnose.sh` | Writes a diagnostic report with secret values redacted. |
| `reset-password.sh` | Resets a user password and invalidates their sessions. |
| `grant-installation-admin.sh` | Restores installation administrator access from the VPS. |
| `test/run.sh` | Runs the installer tests with local substitutes for external systems. |

### `install.sh`

```bash
bash install/install.sh                         # prompt for settings
bash install/install.sh --dry-run               # show what would change
bash install/install.sh --yes                   # read answers from environment variables
bash install/install.sh --yes --answers answers.env
bash install/install.sh --build                 # build images from this checkout
```

Set answers as environment variables or `KEY=value` lines in the answers file. Remove the answers file after installation if it contains a password.

| Setting | Purpose |
|---|---|
| `DESKVOICE_DOMAIN` | Dashboard domain for HTTPS. If empty, access is local to the VPS by default. |
| `DESKVOICE_PANEL_LOCAL_ONLY=yes` | Restore local-only access on installations exposed by HTTP without a domain. |
| `DESKVOICE_PANEL_PUBLIC_HTTP=yes` | Publish the dashboard over unencrypted HTTP without a domain. Use this only for testing. |
| `DESKVOICE_PANEL_PORT` | Local dashboard port when applicable. Defaults to 3080 or the next available port. |
| `DESKVOICE_ORG_NAME` | Organization name. |
| `DESKVOICE_OWNER_NAME`, `DESKVOICE_OWNER_EMAIL`, `DESKVOICE_OWNER_PASSWORD` | Details for the first owner account. The password needs at least 10 characters. |
| `DESKVOICE_PUBLIC_IP` | Public IP address to use if automatic detection fails. |
| `DESKVOICE_APPLY_UFW=yes` | Apply optional `ufw` rules without prompting. This has no effect if `ufw` is inactive. |
| `DESKVOICE_DOCKER_USER_DROP` | Space-separated Docker port specifications to block externally (for example `5060/udp 10000:10200/udp`). |
| `DESKVOICE_PROXY_NETWORK` | Network for a proxy running in Docker. Leave unset to keep the saved network, or set `off` to remove it. |
| `DESKVOICE_RTP_START`, `DESKVOICE_RTP_END` | Audio port range. Defaults to 10000 through 10200. |
| `DESKVOICE_VERSION` | Specific published release, such as `0.3.0`. Cannot be combined with `--build`. |
| `DESKVOICE_ADOPT=yes` or `--adopt` | Adopt an existing installation whose original directory is gone. See [Moved installation](#moved-installation). |

Both dashboard exposure options accept exactly lowercase `yes` and require an empty domain. Leave them unset to use the default. `DESKVOICE_PANEL_PORT` applies when the dashboard uses a local port.

<a id="o-instalador-só-diz-pronto-depois-de-entrar"></a>
#### How the installer verifies dashboard access

It requests the health route through the published port, then signs in through Caddy with the newly created owner credentials. It verifies the session and signs out. The password travels on stdin. The installer reports the failing check if the local port does not answer or the new account cannot sign in.

When the public HTTPS address is unreachable but Caddy responds locally, the installer completes with a warning and shows what to check. On a subsequent run with an existing owner, sign-in is checked only if you supply that account's password through `--yes`.

<a id="que-versão-é-instalada"></a>
#### Release selection

The installer finds the newest final `vX.Y.Z` tag, downloads that version's images, and saves `DESKVOICE_VERSION=X.Y.Z` in `deploy/.env`. If a published version's images cannot be pulled, it reports the Docker error and command to retry. If the project has no release yet, or you supply `--build`, it builds the images locally and records `local`. If release discovery fails, check Git connectivity or supply `DESKVOICE_VERSION`.

To change an installation that already has a version recorded, use `update.sh`. A legacy installation recorded as `stable` or `local` can switch to a published version when one is available. The image namespace is defined in [deploy/images.env](../deploy/images.env).

<a id="updatesh-quem-atualiza-é-o-atualizador-da-versão-de-destino"></a>
### Updating

The installed updater chooses the target, creates a verified backup, checks out the target code, and checks that the target updater loads. It hands off to the target release's `update.sh` so its configuration changes and migrations run. If it cannot load, the previous checkout is restored before anything else changes.

After a successful update, the script can remove old unused app images while keeping the previous version for an offline rollback. Images still in use remain with a warning. A locally built image is removed when a published image replaces it. The updater can also remove pinned third-party images the new version no longer uses.

An older application image may need an older database. In particular, downgrading an inherited 0.28.0 installation to 0.27.0 requires the backup taken **before** the upgrade. The backup created by the downgrade already contains the newer schema. Locate the pre-upgrade backup by its manifest:

```bash
grep -l '^version=0.27.0$' backups/*/manifest.txt | sort | tail -n 1 | xargs dirname
```

Follow the 0.28.0 instructions in the [upstream changelog archive](../docs/history/historico-de-releases.pt-BR.md). Retention can rotate the pre-upgrade backup out, and restoring it loses data written after it was taken.

An update from inherited version 0.1.0 needs a second run of `bash install/update.sh` to generate the update agent token, recreate the dashboard, and install the schedule. That release predates updater handoff.

<a id="agentsh-a-atualização-pela-tela"></a>
### Updating from the dashboard

Installation administrators can request updates under **Settings → Version and updates**. In a single-organization installation this includes the owner and administrator. If nobody has installation administrator access, run `bash install/grant-installation-admin.sh you@example.com` from the VPS. It records the action in the installation audit log.

```bash
bash install/agent.sh                      # run one poll
sudo bash install/agent.sh --install       # install or repair the schedule
bash install/agent.sh --install --dry-run  # show what would change
```

The dashboard records a boolean request. The host agent discovers the highest published final version itself, reports the target for confirmation, and checks the repository at most once every 10 minutes. The agent talks to the dashboard from inside its container with a 30-second deadline. Check failures in `deploy/agent/agent.log` and full update output in `deploy/agent/last-update.log`. An undelivered result waits in `deploy/agent/pending-result`. Verify the schedule and last contact at **Update agent** in the health report.

The installer schedules `deskvoice-agent.timer` to run as the owner of the checkout once a minute with a random delay of up to 15 seconds. Without systemd it uses `/etc/cron.d/deskvoice-agent`. Without either scheduler, run updates from the terminal.

The same poll reports whether to enable the optional WhatsApp services. The agent starts only the requested service and keeps its pairing volume when disabling it. WAHA needs 5 GB of free Docker storage to download. Available memory below 1280 MB triggers a warning. Each pull can run for up to 10 minutes. After a failed pull the agent waits 10 minutes before retrying. It also retries removal of an unused image if Docker reports that another container uses it.

When an administrator enables WhatsApp calls, the update agent builds WaCalls locally from the source included in this repository. Reserve at least 5 GiB of free space where Docker stores its images. The build downloads pinned base images and locked Go and npm dependencies. The running service requires no WaCalls registry access. Updates and restores prepare the image before changing the database when the service is enabled. [WaCalls source and build details](../deploy/wacalls/README.md)

<a id="moved-installation"></a>
#### Moved installation

The install kit checks which directory owns the fixed Compose project. This prevents a second checkout from modifying containers belonging to the first, even when they are stopped. If the original directory still exists, run commands from there.

If the original directory is gone, copy `deploy/.env`, `deploy/app.env`, and `deploy/migrate.env` from the original checkout or backup. Run `DESKVOICE_ADOPT=yes bash install/install.sh` in the new directory. It recreates the containers with the same data volumes and points any existing `DOCKER-USER` service at the new directory. The old environment files preserve the credentials the database already uses.

#### Generated configuration

| File | Purpose |
|---|---|
| `deploy/.env` | Values for Compose, including the version, domain, audio ports, update agent token, and optional service credentials. Each service receives only the values it needs. |
| `deploy/app.env` | Application connections, encryption key, internal Asterisk credentials, and public address for the dashboard, voice, and routines. |
| `deploy/migrate.env` | Database owner connection and application-role passwords, used for migrations and first-user creation. |
| `deploy/docker-compose.override.yml` | Caddy web port bindings and the optional external proxy network. The dashboard and browser audio use the same address. |

Run the installer again if the IP address or domain changes. It regenerates the configuration without replacing existing secrets. Caddy is the only service that publishes a web port.

### `healthcheck.sh`

The terminal report uses `ok`, `warn`, and `fail`. JSON retains `ok`, `aviso`, and `falha` for compatibility. The exit code is `0` when there are no failures, `1` when an essential check fails, and `2` when only non-essential checks fail.

- **Web entry point** checks the dashboard and `/voice-ws` through Arcanex Voice Caddy. It does not reach an external proxy you configured in front of Caddy.
- **Update agent** reports the schedule and dashboard contact. Caddy should block the agent route with an empty HTTP 404 response. If the dashboard produces the 404, Caddy may be serving an older file. Use the restart command in the health report.
- **Dashboard to database** verifies the application's connection; Postgres accepting connections alone does not establish that the dashboard can sign in.
- **Dashboard sign-in** requests a sign-in with a fresh nonexistent account. HTTP 401 verifies rejection, HTTP 5xx fails the check, and HTTP 429 reports the check as inconclusive. The probe creates no user and stores no password.
- **Routines queue** checks the database queue separately from the routines container. A queue fault does not trigger an automatic rollback; pending summaries and notifications wait in the database. A stopped routines container fails an essential check.
- **WhatsApp** and **WhatsApp calls** report service availability. An uninstalled optional service is healthy. Connected numbers are shown in **Settings → WhatsApp**.
- **Asterisk log** measures the container's log directory. Current logging uses Docker's rolling limit of five files at 10 MB per file. The report warns if an uncapped log from an older release reaches 1 GB and shows how to truncate it after you have kept any history you need.

Asterisk can reload changed configuration without interrupting active calls. The install and update scripts restart it when it cannot read the replacement file or a change affects startup-only configuration such as `modules.conf`.

A call rejected before entering the dialplan may produce an Asterisk NOTICE such as `No matching endpoint found`, which is absent from the default log. With VPS access, use a temporary notice log to inspect one attempt:

```bash
docker compose -f deploy/docker-compose.yml exec asterisk asterisk -rx "logger add channel /tmp/recusas.log notice"
# Place the call again.
docker compose -f deploy/docker-compose.yml exec asterisk grep "No matching endpoint" /tmp/recusas.log
docker compose -f deploy/docker-compose.yml exec asterisk asterisk -rx "logger remove channel /tmp/recusas.log"
docker compose -f deploy/docker-compose.yml exec asterisk rm -f /tmp/recusas.log
```

The temporary file has no size limit and receives unrelated SIP traffic. Stop it after the check. A restart removes the temporary channel but leaves its file.

<a id="backupsh-e-restoresh"></a>
### Backup and restore

```bash
bash install/backup.sh                         # keep the latest 14
bash install/backup.sh --keep 30
bash install/restore.sh latest
bash install/restore.sh backups/20261110-030000
bash install/restore.sh latest --with-config   # restore configuration on a new VPS
```

Backups are verified by restoring into a temporary database and checking row counts. Restore compares counts before and after replacing the database. Type `RESTORE` after the prompt names the target. For automation, `--yes` skips the prompt.

On a new VPS, run the installer again after restoring with `--with-config` so it detects the new public IP and regenerates Asterisk configuration. Use `crontab -e` with `0 3 * * * cd /path/to/arcanex-voice && bash install/backup.sh` for a daily backup at 03:00. Copy `backups/` off the VPS periodically.

Backups exclude WhatsApp pairing volumes and call recordings. Restoring to a different machine requires scanning the pairing QR code again. Call transcripts are restored, but the audio is absent unless you backed up the recordings volume separately. The application's recording retention policy does not apply to copies you make.

<a id="os-problemas-mais-prováveis"></a>
## Troubleshooting

<a id="1-a-ligação-conecta-e-fica-muda"></a>
### 1. Calls connect without audio

1. Run `bash install/healthcheck.sh` and check **Local UDP ports**.
2. Check the VPS provider's firewall. Open `5060/udp` and the configured RTP range (default `10000-10200/udp`) to the traffic you need. Docker publishes these ports outside the filtering applied by `ufw`. See the [provider and host firewall measurements](../docs/fundacao/ufw-e-docker.md).
3. If the public IP has changed, rerun `bash install/install.sh` to regenerate the address Asterisk advertises.
4. Place another call and watch the **Calls** page to verify audio.

`install/docker-user.sh` configures persistent rules for externally routed traffic into Docker bridges. It replaces recognized legacy rules and checks for duplicates. With no ports, `apply` removes the kit's rules and their scheduler. The kit leaves ports open by default. Blocking `5060/udp` can prevent your carrier from delivering SIP calls. The rules have no verified IPv6 coverage.

Applying the rule loads `br_netfilter` until reboot. Impact on non-Docker bridges such as libvirt or LXD was not measured. If unloading is necessary, `rmmod br_netfilter` or a reboot removes the module. In the recorded test, `modprobe -r br_netfilter` took Docker networks down until Docker restarted.

<a id="2-as-portas-80-e-443-já-estão-ocupadas"></a>
### 2. Ports 80 and 443 are already in use

The installer keeps the dashboard and browser audio on one local port starting at 3080. Rerun it to print the proxy settings for the existing port.

Forward the entire domain to that destination. With Nginx, pass the `Upgrade` and `Connection` headers and set `proxy_http_version 1.1` for WebSocket. Forward `X-Forwarded-For` so sign-in rate limiting can distinguish clients. Remove any separate `/voice-ws` rule.

A proxy in another Docker container needs a network path to Arcanex Voice Caddy. See the [shared VPS guide](../docs/guides/na-mesma-vps-do-crm.md) for a worked example. If `5060/udp` is occupied, use `sudo ss -lunp | grep :5060` to identify the process.

<a id="3-ainda-não-tenho-domínio"></a>
### 3. No domain yet

The default dashboard address is local to the VPS. Open a tunnel from your computer and visit `http://localhost:3080` while the tunnel is connected. Use the specific port and SSH address printed by the installer.

```bash
ssh -L 3080:127.0.0.1:3080 user@vps-address
```

The same tunnel carries browser audio. The browser allows microphone access at `localhost`. Once you have a domain, point its A record at the VPS and run:

```bash
DESKVOICE_DOMAIN=voice.example.com bash install/install.sh
```

For temporary public access without HTTPS, you can explicitly opt in with `DESKVOICE_PANEL_PUBLIC_HTTP=yes`. Passwords travel in plain text. The installer preserves an existing public HTTP setting until you request local-only access:

```bash
DESKVOICE_PANEL_LOCAL_ONLY=yes bash install/install.sh
```

<a id="4-a-atualização-voltou-sozinha"></a>
### 4. An update rolled back

If an essential check fails after updating, the updater switches back to the original version and restores the pre-update backup. The output shows the failure and backup path. Send the `bash install/diagnose.sh` report with the target version when asking for help.

If rollback itself failed, generate the report before making further changes. Your data is in the reported backup. An image-download failure occurs before the updater changes the installed version or database.

<a id="5-esqueci-a-senha-do-painel"></a>
### 5. Reset a dashboard password

```bash
bash install/reset-password.sh you@example.com
```

From the VPS, enter the new password twice. The script ends existing sessions and verifies the new credentials through the dashboard if possible. It leaves the installation unchanged if the account is missing. If the dashboard is rate-limiting this email address, the script changes the password and asks you to wait before signing in. The limit can last 15 minutes by source address or up to an hour per email address.

<a id="6-a-checagem-diz-controle-da-telefonia-falha"></a>
### 6. The telephony control check fails

The voice worker cannot reach Asterisk. Rerun `bash install/install.sh` so it can regenerate the configuration with the correct permissions. If the error persists, inspect `docker compose -f deploy/docker-compose.yml logs --tail 50 asterisk`.

<a id="7-o-painel-abre-e-falar-com-o-agente-não-conecta"></a>
### 7. The dashboard opens but Talk to the agent cannot connect

Run `bash install/healthcheck.sh` and check **Web entry point**. If it fails, follow the fix printed on that line. If it passes, check that your external proxy forwards WebSocket requests for `/voice-ws` to the same port as the dashboard. With SSH, forward only the dashboard port printed by the installer.

<a id="8-o-instalador-ou-a-atualização-não-conseguiu-baixar-as-imagens"></a>
### 8. The installer or updater could not pull images

Try the `docker pull` command printed in the error. Check VPS access to `ghcr.io` or wait for images for a newly published version. If the pull returns `denied` or `unauthorized`, report a package visibility problem.

The optional WAHA image comes from Docker Hub and uses about 3.2 GB. Check its availability, pull rate limit, and free space with `df -h`. The updater leaves the installed version unchanged while required images are missing.

<a id="testes-do-kit"></a>
## Installer tests

```bash
bash install/test/run.sh          # all tests
bash install/test/run.sh backup   # test files with "backup" in the name
```

The tests use temporary directories and commands that simulate Docker and Git without internet access. The bootstrap test clones a temporary local Git repository.
