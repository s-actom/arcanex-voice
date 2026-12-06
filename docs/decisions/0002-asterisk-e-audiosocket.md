<a name="0002-asterisk-na-borda-áudio-por-audiosocket"></a>

# 0002: Asterisk at the edge, with AudioSocket for audio

- **Status:** Accepted
- **Date:** November 10, 2026
- **Decision maker:** Original project owner

<a name="contexto"></a>

## Context

The phone system needs SIP signaling and RTP audio for the carrier, and a real-time audio path
to the process that talks to the voice model.

Many Brazilian trunks authenticate with `REGISTER`, so the phone system has to register with
the carrier. Node and TypeScript keep the project accessible to the same contributors throughout.
A small VPS also limits how many services the project can operate.

<a name="decisão"></a>

## Decision

Use Asterisk 20 for SIP and RTP. The voice process controls it over ARI. AudioSocket carries
mono PCM16 at 8 kHz over TCP. Keep voice models behind `VoiceEngine` and let each engine convert
between the common bridge format and the provider format.

The AudioSocket bridge was ported from the implementation already tested in DeskcommCRM.

<a name="alternativas-descartadas"></a>

## Alternatives considered

### LiveKit

LiveKit provides real-time media, SIP, and a voice agent ecosystem. At the time of this decision
it did not support a trunk that authenticates by `REGISTER`, and the main voice agent SDK was
Python. It would also require running another media service on the VPS.

### Pipecat

Pipecat provides a real-time voice agent framework. It would add Python to the stack and still
require a separate SIP edge to talk to carriers.

<a name="receber-mídia-direto-no-node-sem-central"></a>

### Direct media in Node

Building the edge in Node would require implementing trunk registration, codec negotiation,
NAT traversal, and transfer, which Asterisk already provides.

<a name="consequências"></a>

## Consequences

Registration and IP trunks are supported. The audio protocol is small. Asterisk provides
transfer, DTMF, and hang-up. A new voice model only needs an engine file.

Telephony still limits audio to 8 kHz, and conversion takes processing. The panel generates
Asterisk configuration so operators can set up a line without editing it. NAT and RTP remain
hard to validate, and the installer reports what it can check. Asterisk runs as a separate
GPLv2 service over network interfaces. See the [third-party notices](../../CREDITS.md). ARI
stays on the internal network because it can control calls. See the [security policy](../../SECURITY.md).

Review this decision if an alternative offers registration-based trunks and a first-class Node path.
