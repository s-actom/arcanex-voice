<a name="do-zero-à-primeira-ligação"></a>

# Make your first call with Arcanex Voice

First, run a simulated call on your computer without an AI key or carrier. Then install
Arcanex Voice on a VPS and let an agent answer a real call to your number.

If a step does not match the panel in your release, open an issue so we can correct the guide.

<a name="etapa-1-a-chamada-simulada"></a>

## Step 1: Run a simulated call

The simulated engine follows a script. The agent greets the caller, listens, requests approval,
receives a decision, transfers the call, and ends it. This exercises the call workflow without
contacting a carrier or charging a provider account.

You need Node 22, pnpm, and Docker. The demo starts a temporary Postgres instance and removes
it when it exits.

```bash
git clone https://github.com/s-actom/arcanex-voice.git && cd arcanex-voice
pnpm install && pnpm demo
```

Check the timeline for call start, answer, recording notice, speech, tool use, an approval
request and decision, transfer, and hang-up. The call waits for approval and resumes after the
decision. At hang-up, Arcanex Voice records the cost and queues a summary task.

<a name="etapa-2-instalar-na-vps"></a>

## Step 2: Install on a VPS

<a name="o-que-ter-em-mãos"></a>

### Prerequisites

| Item | Details |
|---|---|
| A VPS running Ubuntu 22.04 or newer | Debian 12+, AlmaLinux 9+, and Rocky Linux 9+ are also supported. On November 12, 2026, an AlmaLinux 9 install succeeded after Docker was started manually. The installer now starts Docker; that step has yet to be verified on a real AlmaLinux host. The project has not tested a Rocky Linux 9 install. See the [operating system test results](../../install/README.md#supported-operating-systems) |
| Disk and memory | Keep 10 GB of free disk space. Installation was tested on a VPS with 8 GB RAM and 4 vCPUs. Idle Arcanex Voice used about 380 MiB RAM and 2.7 GB disk in 0.3.0 without WhatsApp. The minimum size has yet to be measured |
| A compatible architecture | Releases publish x86_64 (`amd64`) images and, from the first ARM release, 64-bit ARM (`arm64`) images. The installer checks for an ARM image. If no image exists for that release, use `--build` to build on the VPS. The installer offers to install Docker if it is missing |
| A domain pointing to the VPS IP address | Optional for testing. Without a domain, the panel runs inside the VPS without HTTPS, and you connect through an SSH tunnel. Use a domain for a live installation |
| SSH access | Get the server address, port, and credentials from your hosting provider |
| A SIP trunk and phone number | Get the server address, username, password, and authentication method (registration or IP) from your carrier |
| A voice AI key | Get a Gemini key from Google or an OpenAI key |

Use these steps on any supported VPS with Docker.

Allow incoming traffic on ports 80 and 443 for the panel, UDP 5060 for SIP signaling, and the
RTP audio range (UDP 10000 through 10200 by default). Open the ports in the hosting provider's
firewall too if it has one. The installer cannot change that firewall for you.

<a name="1-entre-na-vps"></a>

### 1. Connect to the VPS

In a terminal on your computer, replace `PORT` and `VPS_IP` with the server's details:

```bash
ssh -p PORT root@VPS_IP
```

The terminal hides your keystrokes while you enter the password.

<a name="2-rode-o-instalador"></a>

### 2. Run the installer

```bash
git clone https://github.com/s-actom/arcanex-voice.git && cd arcanex-voice && bash install/install.sh
```

The installer reports progress through five steps:

1. **Check the host.** It checks the operating system, memory, disk, and Docker.
2. **Check the network.** It compares the public and interface IP addresses, checks telephony
   ports, and names any ports to open at the hosting provider. If another proxy owns ports 80
   and 443, the installer binds the panel to a local port and prints instructions for that proxy.
3. **Collect the settings.** Enter the panel domain, company name, your name and email address,
   and a password of at least 10 characters. Your email address is the sign-in name.
4. **Install.** Arcanex Voice generates secrets and Asterisk configuration, pulls the images from
   the latest published release, records the version, starts the database, applies migrations,
   creates the organization and owner account, and starts the remaining services. Published
   images arrive prebuilt.
5. **Verify sign-in.** The installer checks that the published port responds and signs in with
   the email and password you supplied. It prints the panel address and next steps if it can
   sign in, or tells you how to resolve a failure. If the domain does not point to the VPS yet,
   the install still succeeds. The panel address opens once the DNS record propagates.

The installer generates the secrets and writes the configuration. You can run it again to resume
without changing an existing secret. To preview the steps without applying them, run
`bash install/install.sh --dry-run`.

<a name="3-entre-no-painel"></a>

### 3. Sign in to the panel

Open the address the installer printed. Use the email address and password you entered.

Without a domain, open `http://localhost:3080` through the SSH tunnel. Run the installer’s
`ssh -L ...` command on your own computer and leave that terminal open while you use the panel.
The tunnel keeps the panel's HTTP sign-in off the public internet. When your domain points to the
VPS, run `bash install/install.sh` again and enter the domain to make the panel available over HTTPS.

<a name="4-informe-a-chave-de-ia"></a>

### 4. Add and test the AI key

In **Settings → Artificial intelligence**, paste your Gemini or OpenAI key in the voice engine
settings. The panel stores it encrypted.

Saving runs a test. Click **Test the key** to repeat it. The test fetches model metadata, so it
opens no voice session and incurs no voice charge. It can identify a rejected key, a key without
model access, exhausted credit or budget, a request limit, or an unreachable provider. Acceptance
alone does not confirm available credit. The provider checks that when the call starts. Arcanex Voice
saves the test result, and the health panel and `install/healthcheck.sh` report a rejected key as a failure.

<a name="5-cadastre-a-linha"></a>

### 5. Register the phone line

In **Phone line**, enter your carrier's trunk details and phone number. The panel generates the
Asterisk configuration from the form. Run the trunk check on the same screen to see whether
Asterisk can reach the carrier and what it reports if the check fails.

<a name="6-crie-o-agente"></a>

### 6. Create an agent

In **Agents**, set the agent's name and role, instructions, greeting, voice engine, available
tools, maximum call length, per-call cost limit, and transfer number. The instructions should
say what the agent handles and when to transfer to a person. Start with one job and transfer
calls that need something else.

<a name="7-ligue-o-número-ao-agente"></a>

### 7. Route the number to the agent

In **Phone line**, select the agent for the number.

For a **keypad menu**, create a menu on the same screen. Set the name and spoken language,
upload a WAV, MP3, or M4A announcement up to 60 seconds long, and assign keys. The browser
converts the recording. A key can route to an AI agent, transfer to a person at a phone number,
or hang up. The panel requires at least one key that transfers to a person, which serves as the
fallback if the caller makes no selection or an error occurs.

Set the number to use a keypad menu and select a menu with an announcement. A menu with no AI
agent route works without an AI key. The timeline records the selected option and elapsed time,
and only records a key when it matches an option. Submenus, extensions, business hours, WhatsApp
call menus, and announcements generated from text are outside this guide's supported flow.

<a name="8-ligue"></a>

### 8. Place a call

Call the number from your phone. Keep **Calls** open in the panel to see it live. After hanging
up, open the timeline and check speech, tool use, cost, and the summary.

<a name="se-a-primeira-ligação-não-der-certo"></a>

## Troubleshoot your first call

The health check reports the panel, database, Asterisk, trunk registration, and voice engine
configuration individually.

| Symptom | First check |
|---|---|
| The call fails to connect or gets a busy signal | Run the trunk check in **Phone line**. Confirm the username, password, and authentication method with the carrier |
| The call connects without audio | Check RTP through the hosting firewall and confirm the public and interface addresses |
| The call is refused immediately | Read the refusal reason in the timeline. Check whether the voice engine key is missing or invalid |
| The agent stops talking mid-call | Check the engine error in the timeline and the AI provider's account and usage limit |
| The agent talks but does not take the expected action | Check the agent's instructions and tool list, then see which tools it tried to call in the timeline |

For help from a coding assistant, open the repository in it and ask about installation or
troubleshooting. Use `arcanex-voice-install` for installation and `deskvoice-operar` for operations.

<a name="depois-da-primeira-ligação"></a>

## After your first call

- Estimate ongoing [costs](custos.md).
- Read the [Brazil compliance guide](conformidade-brasil.md) before enabling outbound calls.
- Back up the installation and store a copy outside the VPS.
- To connect an agent to your own system, follow [Adding a tool](adicionar-uma-ferramenta.md).
