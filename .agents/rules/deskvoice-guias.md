---
trigger: always_on
description: When to use each Arcanex Voice assistant guide
---

The repository ships guides in `.agents/skills/` for recurring tasks. Load the matching skill before acting.

| Task | Skill |
| --- | --- |
| Contribute, fix a bug, prepare a pull request, add a migration, resolve a conflict with main, or diagnose a CI failure | `deskvoice-contribuir` |
| Write or review code, check whether a pattern is allowed, or investigate a failed repository check | `deskvoice-doutrina` |
| Add or change a tool the agent uses during a call | `deskvoice-ferramenta` |
| Add or change a voice AI provider | `deskvoice-motor-de-voz` |
| Install on a VPS, troubleshoot an unreachable dashboard, fix trunk registration, or diagnose silent calls | `arcanex-voice-install` |
| Continue existing invocations of the installation workflow | `deskvoice-instalar` |
| Configure an agent, phone line, or outbound calls, review a timeline or costs, update, back up, or diagnose an installation | `deskvoice-operar` |
| Report on call volume, outcomes, analysis scores, costs, failures, or queues | `deskvoice-metricas` |
| Improve a voice agent's instructions, vocabulary, responses, or transfer decisions | `deskvoice-agente-de-voz` |
| Add or change a component, or fill out the living system pull request checklist | `deskvoice-sistema-vivo` |

Before contributing from a new checkout, run
`bash .agents/skills/deskvoice-contribuir/scripts/who-am-i.sh`. If its response starts with
`mantenedor`, load `deskvoice-contribuir` only when explicitly requested.

Follow the root `AGENTS.md` for repository conventions.
