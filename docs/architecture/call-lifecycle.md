# Call lifecycle

<a name="como-funciona"></a>

## How it works

```
        SIP trunk (carrier)
               │ SIP + RTP (UDP)
        ┌──────▼──────┐
        │  Asterisk   │  telephony edge; never talks HTTP to the internet
        └──┬───────┬──┘
   ARI (WS)│       │AudioSocket (TCP, PCM16 8 kHz)
        ┌──▼───────▼──┐        ┌──────────────────┐
        │  apps/voice │◄──────►│ voice engine     │ Gemini Live / OpenAI Realtime / simulated
        │             │        └──────────────────┘
        │  tools      │──► notify a human, ask for approval, transfer, webhook, WhatsApp
        └──────┬──────┘
               │ events + tasks
        ┌──────▼──────┐   LISTEN/NOTIFY   ┌──────────────┐
        │  Postgres   │◄─────────────────►│ apps/routines │ post-call tasks
        └──────▲──────┘                   └──────────────┘
               │
        ┌──────┴──────┐
        │  apps/panel │  Next.js: panel + API; published by Caddy
        └─────────────┘
```

The carrier delivers the call to Asterisk. Asterisk hands control and audio to the voice
process, which talks to the AI model and runs the tools the agent asks for. Everything that
happens becomes an event in Postgres, and the panel builds the call timeline from those events.
When the call ends, a third process carries on with the work.

Stack: Node 22, TypeScript, pnpm, Next.js, Postgres 17 inside the VPS, Asterisk 20, Docker
Compose and Caddy. The path of a call, step by step, is in [`ARCHITECTURE.md`](../../ARCHITECTURE.md).
