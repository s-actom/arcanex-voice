<a name="atualizar-o-deskvoice"></a>

# Update Arcanex Voice

Updating from the panel or terminal runs the same steps on the server. Arcanex Voice verifies a
backup, installs the new version, migrates the database, and checks service health. If the new
version does not respond, Arcanex Voice rolls back automatically. The system is offline for a few
minutes and **active calls drop**. Choose a time without calls.

Read the release notes before updating. An **Action required** section lists steps to take
before or right after the update. Older notes call this section **Requer atenção**.

<a name="pela-tela"></a>

## Update from the panel

Open **Administer the installation → Update** and find the **Version and update** section.

1. Check **Running on this server** and **Latest published**. The panel reads the running
   version directly and shows release notes between the installed and proposed versions.
2. An owner or administrator clicks **Update to** and confirms with their password. Check the
   exact source and target versions in the prompt. The request authorizes that target only.
3. The server agent starts within one minute. The panel goes offline during the change and
   returns automatically.
4. Read the result. The update finished, no change was needed, the server returned to its prior
   version, or the update failed. For rollback or failure, the panel shows the end of the updater
   output with passwords masked. The full log uses the same masking and is readable only by the
   file owner at `deploy/agent/last-update.log`. The two previous logs have suffixes `.1` and `.2`.

Operators can view the section. Requesting an update requires an owner or administrator.

<a name="o-que-a-tela-pode-mostrar-no-lugar-do-botão"></a>

### When the update button is unavailable

| What the panel says | Meaning | What to do |
|---|---|---|
| The update agent has not talked to the panel yet | The agent may be missing, as on first updates from 0.1.0, or may have just been installed | From the checkout directory on the VPS, run `bash install/update.sh` (or `sudo bash install/agent.sh --install`) to install the agent |
| The update agent has not responded since … | The agent stopped or cannot reach the panel | Check `deploy/agent/agent.log` on the server. The button stays available. A request waits for the agent for up to 15 minutes |
| This server runs version `local` | The images were built on the host with `--build`, or the ARM host used a release without an ARM image | Update from the terminal with `git pull && bash install/install.sh --build` |
| The published versions could not be checked | The panel cannot reach the public release list | The running version is still accurate. The panel checks again in one minute. You can also update from the terminal |
| The target version exists but its notes are unavailable | The server sees a release whose release page is unavailable or whose lookup failed | Wait a few minutes and read the notes when the button returns |
| A newer release superseded your request | The server found a different target after your confirmation | No update ran. Read the new release notes and request the update again |
| The request expired | The agent did not take it within 15 minutes, or started and did not report back within 30 minutes | You can submit a new request. If the previous one started, first run `bash install/healthcheck.sh` |

<a name="como-funciona-e-por-quê"></a>

### How the update agent works

The panel runs in a container without access to the host's Docker socket. It records the update
request. The installer schedules `install/agent.sh` to run once a minute, announce the installed
version, and read a Boolean response from the panel. The server selects a target from the
published versions and tells the panel before showing the confirmation. The panel records the
version you approved. If the server sees a newer target at execution time, the panel closes the
pending request and tells the agent to stop.

The panel reads the public release list and notes from GitHub without sending the installation's
version, address, or identifier. GitHub sees the server's IP address as it would for any request.
See the [panel update decision](../decisions/0010-atualizar-pela-tela.md) for alternatives considered.

<a name="pelo-terminal"></a>

## Update from the terminal

```bash
# Update to the latest published release.
bash install/update.sh

# Or update to a specific release.
bash install/update.sh --to 0.3.0
```

This is the same updater the panel runs. See the [installation guide](../../install/README.md)
for common problems and recovery steps.

<a name="quem-está-na-010"></a>

## Update from 0.1.0

Release 0.1.0 predates the update agent. The first update runs that release's updater, which does
not know how to install the agent. Run the updater again afterward:

```bash
# First run: update Arcanex Voice.
bash install/update.sh

# Second run: install the agent and pass its secret to the panel.
bash install/update.sh
```

The second run restarts the panel for a few seconds. After that, you can update from the panel.
