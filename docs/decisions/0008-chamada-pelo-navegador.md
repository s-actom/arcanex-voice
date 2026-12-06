<a name="0008-chamada-pelo-navegador"></a>

# 0008: Calls from the browser

- **Status:** Accepted
- **Date:** November 11, 2026
- **Decision maker:** The original owner requested a voice conversation in the panel without a
  phone line. The foundation author chose the implementation, subject to owner review.

<a name="contexto"></a>

## Context

A phone number can take days to approve. The simulated engine follows a script, so an operator
needed another way to hear and converse with a real agent before connecting a line.

<a name="decisão"></a>

## Decision

- Reuse the call session with the same tools, recording notice, approvals, cost and duration
  limits, and post-call summary. Browser audio uses WebSocket in place of Asterisk. The call
  appears in history with `channel: "web"`.
- Any signed-in role, including operator, can start a browser call. Usage limits control spend.
- The panel opens a call for an authenticated session. The voice process returns a 32-byte,
  single-use token valid for 60 seconds, stored in memory and scoped to the call. The WebSocket
  uses the token instead of a cookie and accepts any origin.
- Cap browser calls at three concurrent sessions per organization, including calls waiting to
  connect. The per-call cost cap alone did not constrain simultaneous spend.
- Reject the simulated engine before opening the microphone and tell the operator to switch engines.
- Keep the voice port internal. At this stage the plan used `/voice-ws` on the same origin when
  project Caddy was present, or a separate loopback port through an existing proxy or an SSH tunnel.
- Use the telephony audio format at 8 kHz.

<a name="emenda-de-2026-11-11-uma-origem-só"></a>

### Amendment on November 11, 2026: one origin

The second-loopback-port option used dashboard port 3080 and voice port 3081 with
`VOICE_WEB_PUBLIC_PORT`. It was superseded on the same day. The owner had forwarded only the
dashboard port over SSH and got the original error "a conexão com o serviço de voz caiu, confira sua internet".
Two ports complicated tunnels, proxy configuration, and firewalls.

- **One Caddy entry point for dashboard and voice.** Project Caddy always runs. It listens on 80
  and 443 when free, or one local HTTP port when an existing proxy owns them.
- **One browser origin.** The browser always uses `/voice-ws` on the dashboard origin.
  Reinstallation removes `VOICE_WEB_PUBLIC_PORT` from `app.env`. Both backend services stay internal.
- **Visitor address used for sign-in limits.** When Caddy is the front entry point, it discards
  incoming `X-Forwarded-For` and the dashboard counts one hop. Behind an operator proxy, Caddy
  trusts private-network neighbors and the panel counts two hops. The original design recorded
  a limitation if an operator proxy forwards a visitor header without adding the actual address,
  or a local process calls the single entry point directly. Any container on the internal network
  is a private neighbor. Users on an SSH tunnel share one source address, and five failed
  sign-ins can temporarily affect others on the tunnel.
- **Health checks cover the project's Caddy.** The **Single entry point** row checks both paths
  through project Caddy. An operator's outer proxy remains outside that check. The row is not
  critical to starting services, but an updater rolls back if it was healthy before and fails after.
- **Report the actual failure.** If the connection fails before the conversation, tell the
  operator that voice was unreachable on the same address and point to WebSocket forwarding
  and `bash install/healthcheck.sh`.

The upstream project ran tests with a real Caddy and repository Caddyfile, with HTTP and WebSocket
mock servers, and with a second Caddy as the operator's proxy. Nginx, Traefik, and a real
VPS reinstall were unverified at the time.

<a name="alternativas-descartadas"></a>

## Alternatives considered

| Alternative | Reason for declining |
|---|---|
| Connect the browser directly to the AI provider | May improve audio quality but would duplicate tools, approval, cost tracking, and history for each provider |
| Relay audio through panel routes | Panel routes do not hold a continuous audio connection |
| Put the token in the first message instead of the URL | Would keep it out of proxy logs. Kept as a possible improvement because the token lasts 60 seconds and is single-use |
| Limit access to owners and administrators | Operators also need to test their agents |

<a name="consequências"></a>

## Consequences

Browsers require HTTPS or `localhost` for the microphone. Public HTTP by IP requires an SSH
tunnel for this screen. Use headphones to prevent microphone feedback from interrupting the
agent. The original known limits included a token in the WebSocket URL, no dedicated agent audio
queue cap, and no verification of `/voice-ws` through an operator's proxy. This decision record
predates real browser and provider-engine proof.
