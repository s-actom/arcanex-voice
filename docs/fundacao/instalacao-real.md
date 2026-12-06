<a name="instalação-real"></a>

# Real installation

> The conformance audit created this record on 2026-11-11 using the owner's account and PR #3. The
> author of this record was not present for the installation.

<a name="o-que-foi-feito"></a>

## What was done

| Field | Value |
|---|---|
| Date | 2026-11-11 |
| Machine | The partner's HostGator test VPS, running Ubuntu 22.04 according to PR #3. It was shared with other services and not freshly provisioned. |
| Installation path | The README's one-line command (`install/get.sh`). |
| Mode | Unattended (`--yes`), with answers supplied by `DESKVOICE_*` environment variables. |
| Provider key | None supplied during installation. |

<a name="o-que-a-instalação-achou"></a>

## Findings from the installation

| Defect | Effect | Fix |
|---|---|---|
| Asterisk configuration files bind-mounted from the repository inherited the permissions of the user who cloned it. With restrictive defaults (umask 077), Asterisk could read neither the dialplan nor its control interface. | The installer reported that services were responding even though no calls could be answered. | PR #3 writes everything Asterisk reads under `deploy/asterisk/generated` with explicit permissions. |
| The health check did not verify connectivity from the voice worker to Asterisk. | The permissions defect had no health indication. | PR #3 added the "Controle da telefonia" row to `install/healthcheck.sh`. |

Evidência: <https://github.com/DeskLabs-OpenSource/DeskVoice/pull/3>.

<a name="o-que-não-foi-provado"></a>

## What remained unverified

- Installation on a freshly provisioned server.
- Installation using interactive prompts.
- Installation on a VPS from another provider.
- Installer verification of browser sign-in with the newly created owner.
- Backup, restore, and update on that machine.
- Carrier calling.
- A browser call made through a browser.

<a name="o-que-não-foi-medido"></a>

## What was not measured

- Idle memory and disk use together with server size (conformance item 3.4).

<a name="o-que-aconteceu-depois-do-merge-das-correções"></a>

## After the fixes merged

The session that operated the installation recorded these observations from the machine. The
repository has no preserved captures for this stage. The commands below show what was checked.

| Time (UTC, 2026-11-11) | Action | Observation |
|---|---|---|
| 13:48, after PR #3 | Ran `git pull` and `bash install/install.sh --yes` again on the same installation. | The installer recognized the prior install, kept the dashboard local, and added no owner. `bash install/healthcheck.sh` reported "Controle da telefonia: ok, o processo de voz está conectado ao Asterisk". The Asterisk user could read all five configuration files, `dialplan show from-trunk` listed three entries, and the control interface was active. |
| 14:09 | Simulated call through the installed dashboard's routes. | `completed` with 24 events, recording notice before greeting, and a summary saved by the routines worker. |
| 14:44, after PR #4 | Ran `git pull` and the installer again. | Dashboard at `127.0.0.1:3080` and browser voice at `127.0.0.1:3081`. Neither responded from the public internet. |
| 14:45 | Voice conversation using OpenAI Realtime via a test client that acted as the browser and sent prerecorded speech. | Recognized and transcribed Portuguese speech and invoked `notify_human`. Duration was 67 s and estimated cost was 33 US cents. |

| Around 17:10, after PR #7 | Backed up, ran `git pull`, and reran the installer for the two-port setup. | The installation switched to a single entry point. Only Caddy published a port (`127.0.0.1:3080`); dashboard and voice no longer published their own. `healthcheck.sh` reported "Entrada única: ok". Data was preserved. |
| Around 17:20 | Voice conversation through the single entry point, using the same test client over an SSH tunnel to that port. | It played the recording notice and greeting and answered Portuguese speech. Cost was 17 US cents. The test client was not retained in the repository. |
| 19:10, after release 0.1.0 | Ran `git pull` with `main` at the tag commit and `bash install/update.sh --yes` on an installation tracking `stable` and built locally on the VPS. | First update between versions. Verified the backup, pulled all three `0.1.0` images without logging into the registry, applied migrations, started services, and exited 0. Result: `DESKVOICE_VERSION=0.1.0`, no copied image address in `.env`, all containers on published images, PostgreSQL 17.11, Caddy 2.11.9, all health rows OK, and the agent, user, and nine calls preserved. Compose 5.1.4. |
| Around 19:20 | Dry-ran the one-line command (`get.sh`) with `--yes --dry-run` in a separate folder on the same VPS. | The clone stayed on `v0.1.0`. The installer recognized 0.1.0 as the latest published release and said it would pull its images without building. The live installation was untouched. |

Rerunning the installer had now been exercised three times with existing data. The list above gives
the remaining unverified behavior.

Correction to the permission finding: the machine did not default to `umask 077`. The installer's
invocation imposed it to protect a password file, and the installer inherited it. A hardened server
could behave the same way, but the result does not establish the partner VPS default.

<a name="ordem-dos-fatos"></a>

## Timeline

The repository became public at 12:09 UTC on 2026-11-11, and the fix landed at 13:47 UTC. The live
installation followed publication (conformance item 13.5).

<a name="o-que-continua-sem-prova-depois-da-010"></a>

## What remained unverified after 0.1.0

- Live one-line fresh install from a published release on a clean server. Only a dry run and an
  update had been exercised. After 0.2.0, a fresh install from 0.1.0 ran on a second shared VPS,
  described under the next section. A clean server was still unverified.
- Voice conversation after updating to 0.1.0.
- Automatic rollback by `update.sh` on a VPS.
- Installation on ARM. Releases without an ARM image require local builds. From the first release
  with an ARM image ([0017](../decisions/0017-imagens-para-amd64-e-arm64.md)), installation can pull
  it. Nobody had installed on a real ARM server.

<a name="depois-da-020-2026-11-11"></a>

## After 0.2.0 (2026-11-11)

This section records the account of the person who ran the installs and the release. Its author was
not on the machines and the repository retains no capture.

<a name="instalação-do-zero-numa-segunda-vps-contra-a-010"></a>

### Fresh installation from 0.1.0 on a second VPS

| Field | Value |
|---|---|
| Machine | Second shared test VPS: Ubuntu 22.04, x86_64, 8 GB. |
| Installation path | One-line command (`install/get.sh`) against release 0.1.0. |
| Duration | 67 seconds from `curl` until all services responded. |
| Observation | The checkout stayed on its tag. All three images pulled without registry login and all health rows were OK. |
| Memory | About 320 MiB across six containers with the system idle and no call. Minimum machine size was not measured. |

Installation defect: this machine had ports 80 and 443 free and no domain. The
`DESKVOICE_PANEL_LOCAL_ONLY` setting was silently ignored and its value `1` was not validated for
this mode. Caddy published `0.0.0.0:80` and the installer announced `http://<IP>`. The setting
applied only when another proxy owned those ports. The branch `fix/instalador-confere-o-que-anuncia`
applies the option in every mode, fails on an invalid or ineffective value, and defaults to
local-only without a domain. Only the mocked kit tests covered the fix. See
[`nao-exercitado.md`](nao-exercitado.md).

<a name="memória-e-disco-na-030-vps-teste-2026-11-12"></a>

### Memory and disk from 0.3.0 (vps-teste, 2026-11-12)

The update operator measured with `docker stats --no-stream` and `docker system df -v`. The
repository does not retain the output.

| Field | Value |
|---|---|
| Machine | x86_64 test VPS with 8 GB. Other systems on the same machine were excluded. |
| Time | 11:49 UTC, eight minutes after `update.sh --to 0.3.0` started the services. The system was idle with no call, line, or engine configured. |
| Memory without WhatsApp | About 380 MiB across six containers: voice 109, routines 99, database 66, dashboard 58, Caddy 32, and Asterisk 15. |
| WhatsApp memory | About 323 MiB for the installed service without a connected number. |
| Disk space for one version | About 2.7 GB of unique storage, counting shared layers once. Three DeskVoice images: dashboard 95 MB, voice 943 MB, routines 942 MB, plus a shared 239 MB base. PostgreSQL 411 MB, Asterisk 79 MB, and Caddy and database storage (67 MB). WhatsApp adds 3.2 GB when installed. |
| Accumulation | Older images remain on disk. This server held 0.1.0, 0.2.0, and a locally built release, at roughly 2 GB unique each. The published voice and routines images do not share layers from the same build stage because separate CI jobs build them. |

The roughly 320 MiB measurement from 11/11 came from 0.2.0 on another machine with six containers.
The difference was not investigated.

<a name="a-versão-020"></a>

### Release 0.2.0

| What ran | Observation |
|---|---|
| First phase of `release.yml` | The workflow ran for the first time and opened the release PR. |
| Release PR checks | PR-event checks remained in `action_required`. The successful `ready` check attached to the commit came from `ci` explicitly dispatched on the branch. |
| Publication | Fully automated. Packages stayed public and the workflow created the release. |

<a name="a-ponte-da-010-nas-duas-vps-de-teste"></a>

### The 0.1.0 bridge on both test VPSs

Both machines ran `bash install/update.sh --yes` twice, as the 0.2.0 notes require when updating
from 0.1.0.

| Run | Observation |
|---|---|
| 1 | Backup, published 0.2.0 images, and the new migration. |
| 2 | Recreated the dashboard and scheduled the systemd timer. The agent reached the dashboard in under two minutes, and health reported "Agente de atualização: ok". |

Bridge defect: the dashboard produced the single-entry-point route's 404 (JSON), not Caddy, because
Caddy had not restarted and still used the old Caddyfile. Restarting Caddy manually made it return
the 404 with an empty body. Both responses blocked the route, but the proxy layer was missing the
block. The same branch restarts Caddy on the second pass when the mounted Caddyfile differs from
disk, and warns in health when the dashboard returns the refusal. Only mocked Docker tests covered
the fix.

<a name="o-que-continua-sem-prova-depois-da-020"></a>

### What remained unverified after 0.2.0

- The update agent receiving dashboard approval and updating.
- `update.sh` handing over with `--resume`. The bridge does not exercise that capability because
  0.1.0 did not have it.
- Automatic rollback by `update.sh` on a VPS.
- The update screen in a browser.
- Voice calls after updates.
- A clean install on a dedicated server. The second VPS was shared too.


<a name="na-vps-da-parceira-com-almalinux-2026-11-12"></a>

## Partner VPS on AlmaLinux (2026-11-12)

HostGator, the infrastructure partner, provided a VPS dedicated to DeskVoice without other systems.
The project maintainer's session operated it over SSH. Full outputs are in
[`registros/2026-11-12-vps-parceira/`](registros/2026-11-12-vps-parceira/), with the address
replaced by `<IP-da-VPS>`.

| Field | Value |
|---|---|
| Machine before any operations | AlmaLinux 9.8, x86_64, 4 vCPU, 12 GB memory, 295 GB disk (3.7 GB used). It already had `docker-ce` 29.9.3, git, and Compose v5, but Docker was stopped. No `ufw`, inactive `firewalld`, SELinux Disabled ([`0-maquina-antes.txt`](registros/2026-11-12-vps-parceira/0-maquina-antes.txt)). |
| Why AlmaLinux | The project owner reported that HostGator customers can select an OS and receive Ubuntu, while the partner delivered this machine already provisioned with AlmaLinux. The owner decided DeskVoice should support AlmaLinux as well. |

| Run | Observation |
|---|---|
| 1. README one-line command, `curl … get.sh \| bash -s -- --yes` | `get.sh` cloned at 0.3.0. Installation stopped at step 1 with "Este sistema (almalinux 9.8) não é Ubuntu 22.04+ nem Debian 12+". Nothing installed ([`1-linha-unica.txt`](registros/2026-11-12-vps-parceira/1-linha-unica.txt)). |
| 2. `bash install/install.sh --force --yes` | Stopped when the user could not reach Docker because it was not running ([`2-force-docker-parado.txt`](registros/2026-11-12-vps-parceira/2-force-docker-parado.txt)). |
| Manual step | The session ran `systemctl enable --now docker`, recorded separately from all installer runs. |
| 3a. Retried `--force --yes` | Steps 1 and 2 passed: Docker and Compose, version 0.3.0, public IP on the interface, and ports free. The run stopped at the prompts because there was no terminal and `DESKVOICE_ORG_NAME` was empty ([`3a-force-sem-respostas.txt`](registros/2026-11-12-vps-parceira/3a-force-sem-respostas.txt)). |
| 3b. `--force --yes` with `DESKVOICE_ORG_NAME` and `DESKVOICE_OWNER_*` | Complete install from the published 0.3.0 images. Applied migrations, created the owner, reached healthy services, scheduled the agent, and verified the single entry point and login. The dashboard was local at `127.0.0.1:3080` because there was no domain ([`3b-force-com-respostas.txt`](registros/2026-11-12-vps-parceira/3b-force-com-respostas.txt)). The server generated the owner password and did not print it. |
| Health | `install/healthcheck.sh` exited 0. Expected warnings were no line or voice engine and the update agent not yet reaching the dashboard during the first minute ([`4-healthcheck.txt`](registros/2026-11-12-vps-parceira/4-healthcheck.txt)). |

Scope of the evidence:

- Published 0.3.0 ran on this partner AlmaLinux 9.8 VPS after the operator started Docker and ran
  the installer with `--force`.
- The unattended one-liner stopped at step 1 on this OS. A separate PR to recognize AlmaLinux and
  start Docker when stopped would need retesting on such a machine.
- Active `firewalld` and enforcing SELinux were not exercised since neither was active.
- Calls were not exercised because no line or engine was configured.

<a name="primeira-atualização-pela-tela-030--040-na-vps-da-parceira-2026-11-12"></a>

## First update from the dashboard, 0.3.0 to 0.4.0, on the partner VPS (2026-11-12)

Published 0.3.0 was running on the same dedicated VPS. The maintainers used an automated browser
over an SSH tunnel to click in the dashboard and only read server state during the update. Captures
and output are in
[`registros/2026-11-12-atualizacao-pela-tela/`](registros/2026-11-12-atualizacao-pela-tela/).

| Time (-03) | Observation |
|---|---|
| 11:45 | Settings under "Versão e atualização" showed "Em execução 0.3.0", "Mais recente publicada 0.4.0", and "Este servidor não encontrou versão publicada mais nova que a instalada", without a button ([`1-antes-sem-botao.jpg`](registros/2026-11-12-atualizacao-pela-tela/1-antes-sem-botao.jpg)). The server agent checks tags every 10 minutes and the 11:38 check had just missed `v0.4.0`, so the screen contradicted itself. |
| 11:48 | The agent found the tag on its next check. The dashboard showed "O que muda da 0.3.0 para a 0.4.0" and "Atualizar para a 0.4.0" ([`2-botao-depois-da-consulta.jpg`](registros/2026-11-12-atualizacao-pela-tela/2-botao-depois-da-consulta.jpg)). |
| 11:49 | The in-page confirmation named both versions, warned of downtime, and requested the password again ([`3-confirmacao-com-senha.jpg`](registros/2026-11-12-atualizacao-pela-tela/3-confirmacao-com-senha.jpg)). It then displayed "Pedido registrado em 12 de nov., 11:49. O agente do servidor começa a atualização em até um minuto" ([`4-pedido-registrado.jpg`](registros/2026-11-12-atualizacao-pela-tela/4-pedido-registrado.jpg)). |
| 11:49:15 to 11:50:21 | `agent.log` recorded "pedido de atualização aceito; versão instalada: 0.3.0", followed 66 s later by "atualização terminou: succeeded (de 0.3.0 para 0.4.0; update.sh saiu com 0)" ([`agent.log.txt`](registros/2026-11-12-atualizacao-pela-tela/agent.log.txt)). |
| 11:59 | The dashboard showed "A atualização terminou em 12 de nov., 11:50: o servidor está na versão 0.4.0" with updater output ([`5-terminou.jpg`](registros/2026-11-12-atualizacao-pela-tela/5-terminou.jpg), [`6-saida-do-atualizador-na-tela.txt`](registros/2026-11-12-atualizacao-pela-tela/6-saida-do-atualizador-na-tela.txt)). |

Read-only verification from the terminal afterward:

- **Version:** checkout at `v0.4.0` and `.env` set to `DESKVOICE_VERSION=0.4.0`. Dashboard, voice,
  and routines used published `0.4.0` images.
- **Asterisk:** did not restart, with uptime of 1 h 28 min. Version 0.4.0 changes none of its
  configuration files.
- **Health:** `healthcheck.sh` exited 0 with expected warnings because no line or voice engine was
  configured.
- **Backup:** `backups/20261112-114915`.
- **Images:** retained 0.4.0 and previous release 0.3.0. There were no older images eligible for
  cleanup.

Verified on this server:

- The full dashboard button path: request with password, agent acceptance, `update.sh` running
  backup, migrations and health checks, and status shown back in the dashboard.
- The update between published versions completed unattended.

Remaining gaps:

- **Handoff with `--resume`.** The dashboard showed only the end of the output. It omitted any
  evidence that the 0.3.0 updater handed off to 0.4.0, and the full output was not stored on the
  server.
- **An old image removed by real `docker rmi`.** This server had no eligible image.
- **Automatic rollback.** The update succeeded.
- **Disk space before and after.** The operator had not run `docker system df` before clicking.

Findings handled in a separate PR:

- **Contradictory status during the 10-minute polling window.**
- **Stale memory estimate in WhatsApp settings.** The dashboard said "O DeskVoice inteiro, sem ele,
  usa cerca de 320 MB".
- **Output masking replaced `routines` with `***`.** The masker mistook `@deskvoice/routines@0.0.0`
  for an email address.

<a name="instalador-duas-vezes-backup-e-restauração-troca-de-senha-2026-11-12"></a>

## Installer rerun, backup and restore, and password change (2026-11-12)

The partner VPS ran 0.4.0 after the dashboard upgrade, with no line or engine. Full outputs are in
[`registros/2026-11-12-provas-destrutivas/`](registros/2026-11-12-provas-destrutivas/) with the
address redacted. "N-…-contagens.txt" files report counts of organizations, users, calls, and call
events.

| Check | Observation |
|---|---|
| Two consecutive installer runs on the same release (11.3) | Both `install.sh --yes` runs exited 0. The three environment files retained identical `sha256` hashes, so no secrets were recreated. Container IDs stayed the same and row counts remained (1, 1, 1, 25). Both runs showed "Login NÃO testado: o usuário dono já existia e eu não tenho a senha dele", as documented. |
| Backup (11.8) | `backup.sh` restored the dump to a scratch database, counted 20 tables, and then printed "Backup concluído e conferido". |
| Restore with no intervening changes | `restore.sh latest --yes` printed "Restaurado… com as contagens conferidas" and exited 0. Counts matched the prior state. |
| Restore after new data | A dashboard simulation after backup brought the database to 2 calls and 50 events. `restore.sh` with the earlier backup returned to 1 call and 25 events and exited 0 ([`5-antes-da-restauracao.txt`](registros/2026-11-12-provas-destrutivas/5-antes-da-restauracao.txt)). |
| Password change through the kit (6.5) | `reset-password.sh` took the new password from the environment, with "Senha… trocada. Sessões encerradas: 1" and "Senha trocada e conferida: entrei pela tela de entrada com a senha nova". Searching output with `grep` found no occurrence of the new password. |
| Health | `healthcheck.sh` exited 0 after every phase. |

Remaining gaps:

- **Restore to another server** (`--with-config`) was not exercised.
- **Restore after a new migration** was not exercised. Backup and restore used the same release.
- **Large database performance.** The dump was 84 KB.

<a name="segunda-atualização-pela-tela-040--050-com-a-passagem-de-vez-e-a-limpeza-2026-11-12"></a>

## Second dashboard update, 0.4.0 to 0.5.0, with updater handoff and cleanup (2026-11-12)

Same VPS and dashboard button. No server terminal intervention during the update. Disk and images
were inspected read-only before and after. Outputs are in
[`registros/2026-11-12-atualizacao-0.5.0/`](registros/2026-11-12-atualizacao-0.5.0/).

| Item | Before | After |
|---|---|---|
| Version | 0.4.0 | 0.5.0 |
| DeskVoice images | 0.4.0 and 0.3.0 | 0.5.0 and 0.4.0 |
| `docker system df`, images | 3.857 GB (1.98 GB reclaimable) | 2.915 GB (96 MB reclaimable) |

- **Updater handoff verified with `--resume`.** The dashboard output includes "O atualizador da
  versão 0.5.0 assumiu a atualização a partir da 0.4.0". Only the target updater prints that after
  taking over
  ([`saida-do-atualizador-na-tela.txt`](registros/2026-11-12-atualizacao-0.5.0/saida-do-atualizador-na-tela.txt)).
- **Image cleanup verified with real `docker rmi`.** "Imagens de versões antigas do DeskVoice
  removidas" referred to the three 0.3.0 images. "A imagem da versão 0.4.0 fica, para voltar a ela
  sem internet." The image inventory afterward confirmed both
  ([`1-imagens-depois.txt`](registros/2026-11-12-atualizacao-0.5.0/1-imagens-depois.txt)).
- **Timing:** `agent.log` recorded acceptance at 16:04:06Z and "succeeded (de 0.4.0 para 0.5.0)" at
  16:05:04Z, a duration of 58 s.
- **Dashboard:** finished with "Este servidor está na versão publicada mais recente", without the
  contradictory status seen on 0.4.0. The WhatsApp block now showed the measured memory values of
  323 MiB and 380 MiB.
- **No `last-update.log`, as expected.** The 0.4.0 agent ran the update and did not store that file.
  The dashboard did not link to it.
- **Health:** `healthcheck.sh` exited 0.

Remaining gaps:

- **`last-update.log`:** the next update from 0.5.0 would create it.
- **Updated masking on real output:** the dashboard excerpt begins after the `routines` line.
- **Automatic rollback on a real machine:** neither update failed.

<a name="ensaio-da-volta-automática-numa-máquina-real-2026-11-12"></a>

## Automatic rollback rehearsal on a live machine (2026-11-12)

The maintainers conducted the rehearsal on the partner VPS through the terminal using
[`registros/2026-11-12-ensaio-da-volta/ensaio-volta.sh.txt`](registros/2026-11-12-ensaio-da-volta/ensaio-volta.sh.txt).
There was no faulty published version. The rehearsal induced a dashboard container failure during
the update to 0.5.0. They set a 60 s health deadline (`DESKVOICE_HEALTH_TIMEOUT=60`), but Compose
failed during startup, so rollback began before the health wait.

| Step | Observation |
|---|---|
| 1. Downgrade from 0.5.0 to 0.4.0 (`update.sh --to 0.4.0`) | Exited 0 with a backup, three 0.4.0 images and responding services. The database retained the 0.5.0 migration (`output_kept` column) and worked with 0.4.0. Downgrade was unsupported and succeeded here because the migration only added a column. |
| 2. Update to 0.5.0 while inducing a dashboard startup failure | At 16:08:26Z the 0.5.0 dashboard stopped while startup was in progress. Compose reported "dependency panel failed to start" and the updater reported "Os serviços da versão 0.5.0 não subiram". It showed failing dashboard health, printed "Voltando para a versão 0.4.0", restored code, images, and the just-created database backup ("contagens conferidas"), then reported "A atualização para 0.5.0 não deu certo e foi desfeita: você está de volta na versão 0.4.0… e tudo respondendo". It exited 1 as expected on rollback ([`2-subir-com-falha.txt`](registros/2026-11-12-ensaio-da-volta/2-subir-com-falha.txt)). |
| After rollback | Version 0.4.0 and all three 0.4.0 images running. Counts matched the prior 1 call and 25 events. `healthcheck.sh` exited 0. |
| 3. Update again without the injected failure | Exited 0 with "O atualizador da versão 0.5.0 assumiu a atualização a partir da 0.4.0". The machine returned to 0.5.0 with health exit 0. |

Verified:

- Full rollback on a real machine after the "os serviços não subiram" path. It restored code,
  `rollback` image tags, and the database, brought services back, and reported the result correctly.
- **The health deadline trigger remains unverified.** The rehearsal did not exhaust `wait_healthy`
  with services still up, though that path uses the same rollback code.

Remaining gaps:

- **Naturally failing published release.** The rehearsal induced a container failure. A failing
  migration was not exercised.
- **Rollback initiated from the dashboard.** The rehearsal ran in the terminal. The dashboard state
  corresponding to "voltou" was not observed.
- **Downgrade support.** This case succeeded because of the migration's additive form.

<a name="a-060-na-vps-da-parceira-atualização-gravação-e-o-serviço-da-ligação-pelo-whatsapp-2026-11-12"></a>

## Release 0.6.0 on the partner VPS: update, recording, and WhatsApp calling service (2026-11-12)

The browser extension disconnected, so the maintainers used the dashboard API with an owner session.
The update button "Atualizar" and Settings panels use these same endpoints. The prior two updates
exercised clicking in a browser. Outputs are in
[`registros/2026-11-12-0.6.0/`](registros/2026-11-12-0.6.0/).

| Item | Observation |
|---|---|
| Updated 0.5.0 to 0.6.0 (POST `/system/update` with the password) | Requested at 22:04:09Z, "succeeded" at 22:04:57Z, taking 48 s ([`agent.log.txt`](registros/2026-11-12-0.6.0/agent.log.txt)). Applied `organization_events` and `whatsapp_call_sessions`, created `deskvoice_recordings`, removed 0.4.0 images, and kept 0.5.0. `healthcheck.sh` exited 0 and included "Ligação pelo WhatsApp". It ran before the service launch, so the row said "não instalado" ([`2-saude.txt`](registros/2026-11-12-0.6.0/2-saude.txt)). |
| Full output retained (12.21) | The update created `deploy/agent/last-update.log` in mode 600 with `outputKept: true` on its request. The new masking left `@deskvoice/routines@0.0.0` intact. The saved output includes "O atualizador da versão 0.6.0 assumiu a atualização a partir da 0.5.0" ([`last-update.log.txt`](registros/2026-11-12-0.6.0/last-update.log.txt)). |
| Recording enabled on a simulated call | During the call, audio wrote to disk (`.wav.part`, 1.7 MB). The final file was 2.4 MB, stereo PCM16 at 8 kHz, and available from the dashboard call route. Voice memory stayed between 118.4 and 120.1 MiB ([`gravacao-medida.txt`](registros/2026-11-12-0.6.0/gravacao-medida.txt)). The WAV was 75 s versus a 64 s call because the simulator did not wait for queued playout (#111). The separate live defect when a caller hangs up with audio queued was fixed in #110. |
| WhatsApp calling service (POST `/whatsapp-calls/service`) | The update agent launched `deskvoice-wacalls-1` in 2 s, without publishing a port. It used 8.4 MiB idle. |
| Pair the number (POST `/whatsapp-calls/connect`) | WaCalls created session `deskvoice_<id da organização>`, and the dashboard showed an SVG QR code within 6 s. The real QR Code event arrived, resolving the unverified point from #106. Nobody scanned it, so it expired and the dashboard showed `qr_expired`. |

The test WaCalls container, volume, and UDP port 7881 were removed at 22:05:41Z before enabling the
product service. At 22:05:12Z, `agent.log` had shown "a imagem do serviço de ligação pelo WhatsApp
não saiu do disco… outra coisa a usa". The updater tried to remove an unused service image, but
`docker rmi` refused because the rehearsal container still referenced it. The guard worked.

Remaining gaps:

- **Pairing a real phone number.** Nobody scanned the QR code.
- **Browser button on this release.** The operators used the API.
- **Recording human speech.** The operators did not listen to the WAV.

<a name="processadores-e-memória-das-máquinas-de-prova-medido-em-2026-11-13"></a>

## CPU and memory on test machines (measured 2026-11-13)

The setup guides refer to "VPS de 8 GB e 4 vCPU". Earlier sections reported only memory. The
maintainers measured through SSH with `nproc` and `free -m` at 00:20 UTC:

| Machine | vCPU | Total memory |
|---|---|---|
| `hg-vps` (first live install) | 4 | 7940 MiB |
| `vps-teste` (second VPS) | 4 | 7940 MiB |
| Dedicated partner VPS (AlmaLinux) | 4 | 11699 MiB (section "Na VPS da parceira") |

"8 GB" is the advertised size. The OS reports 7940 MiB.

<a name="primeira-passagem-entre-agentes-com-motor-de-voz-real-na-vps-da-parceira-2026-11-16"></a>

## First agent handoff with a real voice engine on the partner VPS (2026-11-16)

Until then, agent handoff (0.17.0) and per-agent cost (0.18.0) had only been tested with simulation.
At 14:39 UTC (11:39 BRT), this run used 0.19.1 through browser calling without a browser, carrier,
or WhatsApp connection. A script inside the voice container requested the invite from the same
internal API used by the dashboard and sent three macOS synthesized utterances over the call
WebSocket (mono PCM16 at 8 kHz in 20 ms frames), with silence in between. Outputs are in
[`registros/2026-11-16-passagem/`](registros/2026-11-16-passagem/), with IDs replaced by labels.

Created two agents for the test only, both on OpenAI Realtime (`gpt-realtime-2.1`) with caps of 40
cents and 150 s. Reception's only destination was Finance, which had the label "Teste de passagem".
Existing agents were left alone.

| Item | Observation |
|---|---|
| Handoff | Handoff succeeded on the second attempt. On the first, the model called `transfer_to_agent` with "Prova Financeiro (Teste de passagem)", copying name and label from the list. The tool refused. The transcript then shows "Entendi, vou ajustar o destino e encaminhar corretamente"; the operators did not listen to the audio. The second attempt used only the name and emitted `agent_handoff` with reason and summary. #333 addressed the refusal. |
| After handoff | Finance opened with the handoff phrase, gave the requested amount, and called `end_call` after the caller said goodbye. Its speech was attributed to its own `agentId`. |
| Duration and outcome | 63 s, `completed`, reason `end_call` |
| Cost | `call_ended` reports 9 US cents. After completion, the `usage_ledger` grouped by `agent_id` had 7 entries with none unattributed. Three reception entries totalled 5 cents and four finance entries totalled 4. Rows store the difference of two rounded totals, so a row can show 0 cents and still record tokens ([`extrato.txt`](registros/2026-11-16-passagem/extrato.txt)). |
| Recording | `recording_saved`, 2.0 MB |
| Routines | `summarize_call` and `review_call` both finished as `done`. |

Remaining gaps:

- **Per-agent cost in the dashboard.** Totals were checked in the database only.
- **Fixed-rule supervisor.** It skips calls without a number, including browser calls.
- **Handoff over carrier or WhatsApp.** Agent handoff leaves the transport in place across all three
  paths. This run used only the browser call transport.
- **The dashboard and browser.** The test requested its invite from the voice worker's internal API
  without a dashboard session or `/api/v1/calls/web`. No browser opened a microphone.
- **Human speech.** Inputs were synthetic and noise-free.
- **The #333 fix in a live call.** The test preceded that change.

<a name="a-mesma-passagem-refeita-com-a-0192-2026-11-16"></a>

## Repeating the handoff with 0.19.2 (2026-11-16)

At 15:20 UTC after the partner VPS updated to 0.19.2 with #333, the operators repeated the test with
the same browser-call script, direct invite from the internal voice API, agents, three synthetic
utterances, and engine. Outputs are in
[`registros/2026-11-16-passagem-0.19.2/`](registros/2026-11-16-passagem-0.19.2/) with IDs replaced
by labels. Running `panel`, `voice`, and `routines` images reported `0.19.2`. Voice container
startup was at 15:19:22 UTC, before the call at 15:20:00
([`versao.txt`](registros/2026-11-16-passagem-0.19.2/versao.txt)).

| Item | Observation |
|---|---|
| Handoff | First attempt: one `transfer_to_agent` with `ok: true`, followed by `agent_handoff`. |
| After handoff | Finance gave the amount and ended with `end_call`. The transcript shows two farewells, one from the model before the tool and the one requested by the tool. |
| Duration and outcome | 59 s, `completed`, reason `end_call` |
| Cost | `call_ended` reports 9 US cents. The ledger has six entries with none unattributed. Two reception entries total 4 cents and four finance entries total 5. |
| Routines and recording | `summarize_call` and `review_call` finished as `done`. `recording_saved` reports 1.9 MB. |

Two notes apply to both runs. Duration comes from `ended_at - started_at` on the `calls` row. The
`"seconds": 0` field in `call_ended` is measured engine usage, and OpenAI Realtime reports tokens
rather than seconds. The amount quoted by Finance was supplied in its instructions, identical in
both runs ([`instrucoes.txt`](registros/2026-11-16-passagem-0.19.2/instrucoes.txt)).

Further gaps beyond those already listed:

- **The specific #333 branch on this call.** The `transfer_to_agent` arguments are personal text and
  not recorded. The model may have used name and role together, which the fix covers, or only name.
  The regression test is in `agent-handoff.db.test.ts`. This call shows only that its handoff
  succeeded on the first attempt.
- **Repeatability of first-attempt handoff.** There was one call per release.
