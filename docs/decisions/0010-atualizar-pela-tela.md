<a name="0010-atualizar-pela-tela-por-um-agente-do-kit"></a>

# 0010: Dashboard updates run through an installation agent

- **Status:** Accepted
- **Date:** November 11, 2026
- **Decision maker:** The original owner requested dashboard updates under the foundation method
  (`manual/12-distribuicao.md`, "Atualizar pela tela", compliance items 12.12 to 12.15). The owner
  approved the design except for items marked **[builder]**, which can be reviewed.

<a name="contexto"></a>

## Context

If updates require terminal use, operators without infrastructure experience may postpone them
and continue running code with known defects.

DeskcommCRM's dashboard updater had four observed failures: an update took an installation
offline without rollback, an accepted request never completed and blocked later requests, the
panel reported a version that was not running for days, and the update button disappeared
without explaining an agent failure.

<a name="decisão"></a>

## Decision

The panel records the request. The installation agent executes the update on the host.

| Area | Behavior at the time of this decision | Implementation |
|---|---|---|
| Agent schedule | Run `install/agent.sh` once a minute through a systemd timer or a line in `/etc/cron.d` | `install/agent.sh`, `install_agent_schedule` in `install/_common.sh` |
| Panel response to agent | Only `{ update: true \| false, whatsapp: true \| false, whatsappCalls: true \| false }`. The `whatsapp` flag came from [0012](0012-whatsapp-por-qr-code.md). `whatsappCalls` came later with WhatsApp calling | `apps/panel/src/app/api/v1/system/agent/route.ts` |
| Target version | The agent discovers the highest final tag from the repository at most once every 10 minutes, announces it each run, and calls `update.sh --to` when approved | `discover_target` in `install/agent.sh` |
| Operator confirmation | The button and confirmation show the agent's target and its release notes. If that release is absent from the public list, display the version but leave the button unavailable. The route also rejects the request | `apps/panel/src/app/api/v1/system/update/route.ts` |
| Target change | The request records the displayed version. The panel compares it with the version announced at check-in. If the target changed, set `superseded` and return `false`. The agent still gets only a Boolean **[builder]** | `agentCheckIn` in `apps/panel/src/server/update.ts` |
| Communication deadline | Each panel request has 30 seconds. On timeout, log the communication failure, end the run, and release the lock | `with_deadline` in `install/agent.sh` |
| Agent connection | Use `docker compose exec` and call the port from inside the panel container. The route rejects proxied requests and Caddy returns 404. The proxy check is defense in depth. The token authenticates the request | `install/agent.sh`, `deploy/Caddyfile` |
| Agent identity | Installer-generated `UPDATE_AGENT_TOKEN`, compared in constant time. Compose interpolates `deploy/.env` and supplies the token only to the panel, not the voice and routines processes that read `app.env`. Send it through standard input | `apps/panel/src/server/update.ts` |
| Requester | Owner or administrator. Confirm their password again and enforce the sign-in attempt limit | `apps/panel/src/app/api/v1/system/update/route.ts` |
| One open request | Partial unique index, installation-wide | `db/migrations/20261111T190000_update_requests.sql` |
| Expiration | A request unclaimed after 15 minutes or unfinished after 30 minutes becomes `expired`, appears in the panel, and allows a new request. A late result replaces the expired state with the actual outcome | `expireStale` in `apps/panel/src/server/update.ts` |
| Interrupted agent | Persist an interrupted outcome before beginning work. Report the pending result on exit or on the next run after a kill or restart | `install/agent.sh` |
| Durable records | The database stores last contact, announced version, and last communication failure. The host rotates `deploy/agent/agent.log`. The panel reports when the agent stopped responding and retains the button | `update_agent_status`, `install/agent.sh` |
| Installation ownership | Before reporting its version, the agent checks its environment files and whether the panel was created from its directory | `install/agent.sh` |
| Running and available versions | Read `APP_VERSION` from the panel process each time. Get the latest from GitHub's public releases API with no credentials and a 10-minute memory cache | `apps/panel/src/server/releases.ts` |
| Telemetry | The release query sends no installation data | `apps/panel/src/server/releases.ts` |
| Handoff after checkout | The installed `update.sh` chooses the target, backs up, and updates the checkout before resuming with the target version's `update.sh --resume` **[builder]** | `install/update.sh`, `install/test/15-update-handoff.sh` |
| Update outcome | Derive it from exit status, stored version, and installation health. Updater messages can change across versions **[builder]** | `install/agent.sh` |
| Local builds | A `local` installation, including the original ARM path, updates from the terminal. The panel gives the reason and command | Settings |

<a name="por-que-passar-a-vez-em-vez-de-o-agente-extrair-o-atualizador-da-tag-construtor"></a>

### Why execution passes to the updater in the target checkout **[builder]**

`update.sh` sources `_common.sh`, invokes `backup.sh`, `restore.sh`, and `healthcheck.sh` from
its directory, and locates the installation there. Extracting only the script from a tag
would separate it from those dependencies. A temporary copy of the kit would require every
script to locate a different installation directory. The handoff runs the full target kit in
place while keeping the backup ahead of any change. The shared variables are
`DESKVOICE_UPDATE_FROM`, `_FROM_REF`, `_BACKUP`, and `_ENTRY_WAS_OK`, whose meanings stay stable.
Before handoff, the old updater runs `bash -n` on the target updater. If this fails, it restores
the checkout before making any other change.

<a name="o-limite-deste-mecanismo-dito-de-uma-vez"></a>

### Updating from 0.1.0

The 0.1.0 updater predates both the handoff and the agent. Update once from the terminal, then
run `bash install/update.sh` a second time. On that run the update code finds nothing to update,
generates the token, recreates the panel with it, and schedules the agent.

<a name="o-segundo-booleano-e-por-que-ele-ainda-não-é-um-comando-construtor"></a>

### The second Boolean configures the optional WAHA service **[builder]**

An idle WAHA service used about 360 MB of memory and 3.2 GB of disk, so the installation adds it
only on request. See [0012](0012-whatsapp-por-qr-code.md). The panel supplies `whatsapp` as the
desired state. The agent remains the only component with host Docker access.

| Potential input | How the design limits it |
|---|---|
| Image, tag, or digest | The kit and `deploy/docker-compose.yml` pin the image version and digest. The response has no field for an image |
| Command, service name, or address | The kit defines `waha` start and removal. The panel cannot supply a command or target |
| Unexpected response type | Only exact `true` and `false` trigger convergence. Missing or invalid values leave the service alone |
| Pairing data deletion | Removing the container leaves its volume in place |

A compromised panel could request that the pinned service consume disk and memory or go offline.
It cannot use the flag to execute a host command. The agent checks for 5 GB of free disk before
downloading the 3.2 GB image and reports `no_disk` if it skips the download. Low memory is a
warning.

<a name="a-regra-de-entrada-de-um-campo-novo-na-resposta-do-agente"></a>

### Conditions for a new agent response field

Each field adds a capability for whoever controls the panel. Require all four conditions:

| Condition | Example from `whatsapp` |
|---|---|
| a. A Boolean describing desired state | The agent converges every run. Repeating the value has no effect |
| b. The full action comes from the kit | `converge_whatsapp` in `install/agent.sh` uses the image pinned in Compose |
| c. Reversible and leaves data intact | Stop and remove the container and pinned image, keep the pairing volume, and add the service when enabled again |
| d. The agent checks cost first | Check free disk before downloading and warn for low memory |

Disallow lists of optional service names, maps, and commands. Give each service a named flag,
its own decision, and a review against these conditions. On its next report, the agent sends
`absent`, `running`, or `failed`, with `no_disk`, `pull_failed`, `start_failed`, or `remove_failed`
when relevant. Warnings are `low_memory` or `image_kept`. `no_disk` includes available and
required MB. The panel treats unknown codes as unreported and still accepts the update result.

**Compatibility was checked.** The 0.2.0 JavaScript from `git show v0.2.0:install/agent.sh` read
only `data.update` and returned `update=false` from a response with both fields. The newer panel
always sends `whatsapp`. When an older panel omits it, the newer agent leaves the service
unchanged. If an update and WhatsApp change arrive together, update first, then converge the
service when reporting the result or on the following run.

<a name="o-terceiro-campo-whatsappcalls-construtor"></a>

### The third Boolean: `whatsappCalls` **[builder]**

[The WhatsApp calling design](../specs/2026-11-12-ligacao-pelo-whatsapp.md) uses this separate flag
for WaCalls. Section 6 records the original design.

| Condition | Original implementation |
|---|---|
| a. Desired state | The agent converges once per run and does nothing if the state already matches |
| b. Kit supplies action | `converge_service wacalls` in `install/agent.sh` used a digest-pinned Compose image. `ensure_wacalls` generated keys. See [vendored WaCalls](../../deploy/wacalls/README.md) for the later local-build path |
| c. Reversible | Remove the container and its image. Keep the `wacalls-data` pairing volume |
| d. Check cost | Require 1.2 GB free, based on the former 18.5 MB compressed image, about 68 MB unpacked, and 1 GB of headroom. Warn when available memory is under the 256 MB cap |

The `whatsappCalls` report uses the same codes as `whatsapp`. The services run independently and
have separate failure logs. Older agents read only `update` and `whatsapp`. A newer agent leaves
WaCalls alone if a legacy panel omits its flag.

<a name="o-que-não-existe-e-por-quê"></a>

## Capabilities deferred in the foundation

| Capability | Reason | Available path at the time |
|---|---|---|
| Choose a version in the panel | Would turn a panel-supplied value into a host command argument | Use the announced version in the panel, or `bash install/update.sh --to VERSION` in the terminal |
| Wait for calls to end | A long call could delay updates indefinitely | Confirmation warns active calls will drop |
| Uninstall the agent from the panel | Outside scope | `systemctl disable --now deskvoice-agent.timer` and remove its two units |
| Automatic updates | Operators decide when an installation can go offline | Update only on request |
| Update a `local` or previously unsupported ARM build in the panel | No published replacement image | Terminal update |
| Multiple installations on one host | The Compose project name is fixed | One per machine. The agent verifies the owning directory |

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Give the panel the Docker socket | A compromised public-facing panel could control the host. A panel that replaces itself would have no external process to roll back |
| Send a command or version for an agent to run | Gives a write path from the panel or its database to host execution. A Boolean allows only the kit's specific, predetermined action |
| Update on a GitHub webhook or a central notification | Requires a public endpoint and a registry of installations, and removes the operator's choice of downtime |
| Call the agent route through Caddy | Exposes it publicly with only a shared token. Calling inside the container removes the public path |
| Pass the confirmed version in the affirmative response | Requires the agent to read a version from the panel. Comparing it in the panel leaves a Boolean contract |
| Put the token in `app.env` | Voice and routines also read it. A compromised worker could claim to be the agent and disrupt a pending update |
| Add a separate `panel.env` | Compose refuses a missing `env_file`, and a running 0.1.0 updater would not create it during the first upgrade. An absent interpolated `.env` value can be empty |
| Store requests in a file | The panel would lose database-backed history and the unique open-request constraint |

<a name="consequências"></a>

## Consequences

- Dashboard updates require the scheduled agent. Without systemd and cron, the panel explains
  why the operator must use the terminal.
- The agent checks in once per minute and makes a small database write per organization.
- The token protects against impersonation by other internal processes that do not receive it,
  including compromised voice or routines processes. A host administrator can read `deploy/.env`
  and already has permission to run the updater.
- Updater output and the latest communication failure can include host paths. The panel shows
  them only to owners and administrators. See [known limitations](../../SECURITY.md#known-foundation-limitations).
- At this design stage, an owner or administrator of any organization could request the
  installation-wide update, and all organizations were notified. A separate administration role
  would be needed once the panel could manage multiple organizations. See [0006](0006-organizacao-desde-o-primeiro-dia.md).
- Because the old agent starts the update, new `agent.sh` response fields and `DESKVOICE_UPDATE_*`
  variables must be optional and preserve the meaning of existing entries.
