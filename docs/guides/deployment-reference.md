# Deployment reference

<a name="instalar"></a>

## Install

<a name="na-sua-vps"></a>

### On your VPS

SSH into the server and run one line:

```bash
curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/get.sh | bash
```

It downloads Arcanex Voice into `~/arcanex-voice` and opens the installer. Prefer to read before you run?
The same result, step by step:

```bash
git clone https://github.com/s-actom/arcanex-voice.git && cd arcanex-voice && bash install/install.sh
```

The installer checks the machine and the network, asks a few questions (domain, company name,
your name, e-mail and password), generates every secret, starts the services, creates the first
user and shows the panel address. If Docker is missing, it asks and installs it. You do not edit
environment variables by hand. Running it again breaks nothing.

Use the panel to configure the SIP trunk, number, AI key, and agent. You can enable all features
from the panel. See the [first-call guide](../../docs/guides/primeira-ligacao.md) for a complete walkthrough.

| What you need | Notes |
|---|---|
| A VPS running Ubuntu 22.04 or newer (Debian 12+, AlmaLinux 9+ and Rocky Linux 9+ are also accepted; what was proven on each one is in [`install/README.md`](../../install/README.md#supported-operating-systems)) | Use a Linux distribution supported by the installer. On memory, only what was measured: the upstream 0.3.0 release was installed on a VPS with 8 GB of memory and 4 vCPUs. At idle, it used about 380 MiB of memory and 2.7 GB of disk with WhatsApp disabled. The smallest size the install fits in has not been measured yet. The published images are for x86_64 (amd64) processors and, starting with 0.12.0, also for 64-bit ARM (arm64), with the same command; there is no proof on a real ARM machine yet ([why](../../docs/decisions/0017-imagens-para-amd64-e-arm64.md)). On ARM, the installer checks whether the version has the image: if it does not, it stops and says so, and the install builds on the machine itself, with `--build` |
| A domain pointing to the VPS | Optional for testing. Without a domain there is no HTTPS: the panel stays inside the VPS and you reach it through an SSH tunnel (the installer shows the command) |
| A SIP trunk with a number | From the telephony carrier of your choice. Authentication by registration or by IP; by IP, with one or more numeric addresses or blocks from the carrier, up to /16 on IPv4 and /32 on IPv6 |
| A voice AI key | Gemini (Google) or OpenAI. You pay the provider directly |

<a name="instalando-com-um-assistente-de-ia"></a>

### Installing with an AI assistant

Using Claude Code, Codex, Cursor or another coding assistant? Paste this into it:

```text
Help me install Arcanex Voice: https://github.com/s-actom/arcanex-voice
Read the repository's AGENTS.md and follow the arcanex-voice-install skill.
```

The assistant checks whether you have a VPS and explains the requirements if you need one.
It then walks through the operating system, ports, domain, SIP trunk, and AI key until the first
call. Enter passwords and keys in the installer or panel.

Prefer a command to a conversation? On your own computer (macOS or Linux), before you have a
server:

```bash
curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/start.sh | bash
```

The command prints the requirements and the next step. It does not install software or collect data.

<a name="ver-uma-chamada-sem-chave-nem-tronco"></a>

### See a call with no key and no trunk

The repository ships a simulated voice engine. It runs a whole call, with greeting, tool,
approval request, transfer and post-call task, without an AI key and without a carrier. On your
computer:

```bash
git clone https://github.com/s-actom/arcanex-voice.git && cd arcanex-voice
pnpm install && pnpm demo   # needs Docker: starts a throwaway Postgres and removes it on exit
```

<a name="custos"></a>

## Costs

The software is free. There is no paid version and no locked feature. You pay three things, all
directly to the supplier:

1. **The VPS.**
2. **Telephony.** It depends on the trunk you contract.
3. **Voice AI.** With direct voice engines, the estimate is in the range of a few US cents per
   minute, depending on the model.

These are estimates, and prices change. The panel shows the measured cost of every call, and
each agent has a cost ceiling per call. See [`docs/guides/custos.md`](../../docs/guides/custos.md).

<a name="ligações-de-saída"></a>

## Outbound calls

The agent can place calls. **The feature ships turned off.** The owner of the installation
turns it on from the screen, after declaring the purpose, and from then on these apply:

- a daily cap of calls per line;
- a do-not-call list;
- a time window;
- a limit of attempts per person;
- a recording notice at the start of the call.

The reason: in Brazil, the regulator (Anatel) blocks lines with a pattern of mass short calls,
and telemarketing regulation is changing. Arcanex Voice was not built for mass dialing and does not
accept contributions that make it easier. Whoever operates the installation is responsible for
how it is used. If you operate outside Brazil, check the rules of your own country. See
[`docs/guides/conformidade-brasil.md`](../../docs/guides/conformidade-brasil.md).

<a name="contatos-que-a-instalação-faz-sozinha"></a>

## Contacts the install makes on its own

Arcanex Voice has no telemetry: no usage, call or install data goes to the project. These are all
the outside contacts the install makes without you asking:

| Who | With whom | When | What it sends |
|---|---|---|---|
| Panel | GitHub's public releases API (`api.github.com/repos/s-actom/arcanex-voice/releases`) | When someone opens Administer the installation → Update or confirms an update. The answer is kept for 10 minutes (1 minute if the lookup failed) | A read request with no credential and no body, with two fixed headers, the same on every install: `accept: application/vnd.github+json` and `user-agent: deskvoice-panel`. No version, address or identifier of the install |
| Update agent | The repository on GitHub, through `git fetch --tags` | The agent runs every minute and looks up versions at most every 10 minutes, when the install is on a published version and came from a clone of the repository | git's request to fetch the tags, with no credential. git identifies itself with its own version (`git/2.x`); nothing about the install goes along |
| Caddy, only with a domain | The certificate authority Caddy uses (Let's Encrypt, by default) | On install and then, on its own, to renew the certificate before it expires | The domain, to prove it points to the VPS. Arcanex Voice sets no e-mail in that request |

When you ask for it, the install also talks to the outside:

- **Installing and updating** (from the terminal or the screen) downloads the code from GitHub and
  the images: Arcanex Voice's on `ghcr.io` (panel, voice and routines) and third-party ones on Docker
  Hub (Postgres, Caddy, Asterisk). Docker identifies itself as in any image download (its version,
  the kernel's and the architecture); Arcanex Voice adds nothing.
- **Installing without giving the IP** (`DESKVOICE_PUBLIC_IP`): the installer finds the VPS public
  IP by asking `api.ipify.org`, `ifconfig.me` and `icanhazip.com`, one at a time, until one
  answers. The request carries nothing; the service sees the VPS IP, which is the answer.
  `install/diagnose.sh` makes the same lookup.
- **Installing without Docker:** after asking, the installer downloads the official script from
  `get.docker.com`.
- **Installing WhatsApp from the screen:** the agent downloads the WAHA image from Docker Hub, and
  tries again every 10 minutes if the download fails.
- **Building on the machine itself** (`--build`): downloads the Node base from Docker Hub, pnpm and
  the packages from the npm registry.

In use, Arcanex Voice talks to what you configured: the voice AI provider (Google or OpenAI) during
calls, with your key; the SIP trunk carrier; WhatsApp, through WAHA, if you connected it; and the
addresses of the tools and webhooks you registered. With the call outcome or the call analysis turned on (Settings →
Outcome, analysis and transcription, off by default), the routines process also sends the text transcript to
the same provider, after the call, through its text API (`/chat/completions` on OpenAI,
`:generateContent` on Google), or to the OpenAI-compatible endpoint you set up for it. Since 0.44.0, a webhook with "Receive the report of every call"
ticked (unticked by default) receives, after each call, the outcome, the summary and the analysis; it does not
receive the caller's phone number, the transcript or the recording. But the summary and the analysis tell what
was said: if the caller spoke a number or other data aloud, it goes along. What leaves is not deleted at the
destination when the caller asks for erasure. Since 0.57.0, with "Send the call summary to the CRM" on (off by default), the connector's DeskcommCRM
receives, after each call with a summary, the phone number on the other end (the caller, or whoever received the call the agent made), the direction, the time, the duration and
the summary, as an internal note; it does not receive the transcript or the recording, and the note is not
deleted in the CRM either when that person asks for erasure here.

<a name="suporte-e-responsabilidades"></a>

## Support and responsibilities

- **Questions and ideas:** [GitHub Discussions](https://github.com/s-actom/arcanex-voice/discussions).
- **Bugs:** [open an issue](https://github.com/s-actom/arcanex-voice/issues).
- **Vulnerabilities:** private report, as described in [`SECURITY.md`](../../SECURITY.md). Never in a public issue.

What is yours, because this is a self-hosted installation:

- **The VPS and the data.** Firewall, system updates and off-machine backups are up to you.
- **The keys and the contracts.** The accounts with the AI provider and the carrier are yours,
  and so are the bills.
- **The use.** Recording, personal data and outbound calls have legal rules. The project
  delivers the controls and does not offer legal advice.

The software is provided as is, without warranty, under the terms of the MIT license.
