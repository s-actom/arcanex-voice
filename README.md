<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/arcanex-voice-hero-dark.svg">
  <img src="docs/assets/brand/arcanex-voice-hero-light.svg" alt="Arcanex Voice" width="100%">
</picture>

<h1>Arcanex Voice</h1>

**Open-source infrastructure for intelligent voice agents.**

Answer SIP calls, run tools while the caller is still on the line, and bring a person in when a decision needs approval. Run the system on your own server.

[![CI](https://github.com/s-actom/arcanex-voice/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/s-actom/arcanex-voice/actions/workflows/ci.yml) · [MIT License](LICENSE) · Self-hosted

[See it in action](#see-it-in-action) · [Architecture](#architecture) · [Quick start](#quick-start) · [Documentation](#documentation)

English · [Português (Brasil)](README.pt-BR.md) · [Español](README.es.md)

</div>

## See it in action

![Arcanex Voice call dashboard showing synthetic demo activity](docs/assets/screenshots/call-dashboard.webp)

An incoming call reaches Asterisk and starts a voice-engine session. The agent can run tools, wait for a human decision, or transfer the call. The timeline shows what happened. After hang-up, a worker processes follow-up tasks.

[Product walkthrough](docs/guides/product-walkthrough.md) · [Call lifecycle](docs/architecture/call-lifecycle.md)

## Core capabilities

| Capability | What it covers |
| --- | --- |
| Real-time voice | Asterisk, SIP and RTP at the edge. Voice engines for Gemini Live, OpenAI Realtime and local simulation. |
| Agent orchestration | Configure agent instructions and tools. Inspect tool use and its results in the call timeline. |
| Human oversight | Ask for approval, apply a deadline and default response, or transfer to a person. |
| Caller context | Review caller history and memory, set retention rules, and manage follow-ups. |
| Operations | Self-host with Docker, manage multiple organizations, and review usage and cost limits from the dashboard. |

## Architecture

![Architecture diagram tracing a SIP call through Asterisk, the voice worker, external engines, the dashboard, Postgres and routines](docs/assets/diagrams/arcanex-voice-architecture.svg)

Asterisk passes call control and audio to the voice worker. The worker selects a provider and records events in PostgreSQL. The Next.js dashboard shows live events and lets operators act on approvals. A separate worker processes queued tasks after calls.

[Architecture and network boundaries](ARCHITECTURE.md)

<a name="instalar"></a>

## Quick start

For a self-hosted installation, use a supported Linux server with Docker. The installer configures the services and creates the first dashboard account.

```bash
git clone https://github.com/s-actom/arcanex-voice.git
cd arcanex-voice
bash install/install.sh
```

Open the dashboard and select **Simulate call** to try the workflow without a SIP trunk or an AI key. For a live call, configure a SIP trunk and a supported voice provider in the dashboard.

[Installation and system requirements](install/README.md) · [First call walkthrough](docs/guides/primeira-ligacao.md)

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

**Linux desktop** (Ubuntu or Debian): use the commands above and press Enter when the installer asks for a domain.

The macOS installer creates a small Linux virtual machine with [Lima](https://lima-vm.io). The Windows installer uses WSL2 and asks for administrator rights and a restart only when WSL2 is off. Both run the same Linux installer, start ARCANEX Voice when you sign in and put a shortcut on the Desktop. Run the same command again to resume after an interruption. ARCANEX Voice and Arcanex CRM can run on the same computer, and each one is removed on its own.

To remove ARCANEX Voice and all its data:

```bash
curl -fsSL https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/mac.sh | bash -s -- --uninstall
```

```powershell
irm https://raw.githubusercontent.com/s-actom/arcanex-voice/main/install/windows.ps1 -OutFile "$env:TEMP\arcanex-voice.ps1"
powershell -ExecutionPolicy Bypass -File "$env:TEMP\arcanex-voice.ps1" -Uninstall
```

| System | Status on December 10, 2026 |
| --- | --- |
| Ubuntu 22.04 and 24.04 (amd64 and arm64), Debian 12 (arm64) | Installed and used on clean machines |
| macOS 27 on Apple Silicon | Installed, used, removed and reinstalled on a real Mac |
| Windows Server 2025 (amd64, WSL2) | Installed, used, restarted, removed and reinstalled on real Windows |
| Windows 11 | The first step, turning on WSL2, was verified. The rest uses the same steps as Windows Server 2025 and is not yet verified |
| Windows 10 and macOS on Intel | Not yet verified |

## Project status

| Verified | Scope |
| --- | --- |
| Installation and updates | GitHub CI exercises a fresh Docker installation, PostgreSQL migrations and upgrades, and dashboard journeys. |
| Simulated and SIP calls | The demo uses the simulated engine. SIP routing and hang-up behavior were exercised with an isolated Asterisk fixture. |
| Live providers and optional connectors | APIs and connectors require their own credentials and operator configuration. The demo does not use a paid provider or a carrier. See the detailed evidence for per-feature coverage. |

[Capability evidence](docs/reference/capabilities.md) · [Experimental features and roadmap](ROADMAP.md)

## Documentation

- [Installation and operations](install/README.md) and [deployment reference](docs/guides/deployment-reference.md)
- [Architecture](ARCHITECTURE.md) and [call lifecycle](docs/architecture/call-lifecycle.md)
- [Security and reporting](SECURITY.md), [contributing](CONTRIBUTING.md), and [engineering conventions](AGENTS.md)
- [Legal notices and provenance](CREDITS.md)

**Stack** · TypeScript · Node.js · Next.js · PostgreSQL · Asterisk · Docker

Arcanex Voice is an independent open-source project maintained by [ARCANEX](https://github.com/s-actom). It is distributed under the [MIT License](LICENSE), which preserves the original copyright notice.
