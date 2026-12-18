<a name="0019-um-link-temporário-entrega-a-quem-ligou-a-gravação-da-própria-chamada"></a>

# 0019: Temporary links for caller recording downloads

- **Status:** Accepted, effective when the implementation PR merged into `main`
- **Date:** November 15, 2026
- **Decision maker:** The original project owner approved option A for PR #176, since it exposed
  the first route delivering data without sign-in. The reply was "Pode seguir com sua recomendação em todos docs de decisao abertos".

<a name="contexto"></a>

## Context

When callers asked for recordings, staff downloaded audio in the panel and sent it outside the
system. That handoff had no expiration, download cap, or delivery log. The privacy export already
provided text data. Audio was excluded under [0014](0014-direitos-de-quem-ligou-pela-tela.md) and
[0016](0016-gravacao-desligada-de-fabrica.md).

[Issue #174](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/174) described three paths.
um contribuidor implemented the first in PR #176, the first route delivering content without a
session. In PR #234, the same contributor proposed a fourth option with a challenge sent to
the phone number from the call.

<a name="decisão"></a>

## Decision

An owner or administrator creates a link on the call screen that delivers its audio to anyone
who has the address, without sign-in.

1. **Expiration and cap.** A link lasts 72 hours and allows 10 downloads. Expiration, exhaustion,
   and revocation show the same unavailable page.
2. **Counting downloads.** Opening the page costs no download, including previews and reloads.
   Downloading the audio counts once. Checking and incrementing the count are atomic, including
   concurrent requests.
3. **Address.** Show the link once on creation and store only the token hash. Build the URL
   from the installation's configured public address rather than the incoming request address.
   Without a domain, the panel is local and the link is unavailable to external callers.
   Warn in the panel. See [0011](0011-sem-dominio-o-painel-nao-vai-para-a-internet.md).
4. **Download page.** Show the call start and end, expiry, remaining downloads, and a download
   button, in Brazilian Portuguese, English, or Spanish. Omit the caller's number and name,
   transcripts, and summary.
5. **Revocation.** The call screen lists active links and their expiry and usage. After
   confirmation it revokes all active links for that call.
6. **Erasure and retention.** An erased call cannot issue a link. Existing links stop serving
   it. A recording removed by retention also displays the unavailable page.
7. **Audit trail.** Write creation, revocation, and each download to `organization_events` and
   display the entries under **Settings → Privacy**.
8. **Warning.** Tell the creator that anyone with the URL can download the audio, including the
   agent's voice. The operator decides who receives it and through which channel.

The original token design, table, public route, and initial tests came from um contribuidor's PR #176.

<a name="alternativas"></a>

## Alternatives

| Alternative | Behavior | Reason for declining |
|---|---|---|
| B. Include audio in export | Send a `.zip` containing NDJSON and `.wav` files | Email and WhatsApp produce permanent copies with no download log or revocation |
| C. Send through the product's WhatsApp channel | Send audio to the number from the call | Same drawbacks as B, and the number must use WhatsApp |
| D. Prove control of the number (PR #234) | Ask for a code sent to the number shown on the call | Adds a step for callers and operators, excludes landlines without WhatsApp, and proves control of the displayed number rather than identity. A already provides expiry, usage limits, an audit trail, and revocation |
| Count opening the page as a download | Every page view spends one use | Previews and reloads consume uses that were intended for the caller's downloads |

<a name="consequências"></a>

## Consequences

- This became the first route delivering content without sign-in. It provides a baseline for
  other public routes: a uniform failure response, a configured base URL, and an audit log for deliveries.
- A link is a bearer credential. Operators see the warning when creating it.
- An email or messaging link scanner that follows the actual download consumes a use, because
  the download is a `GET`. Viewing only the landing page consumes none. Delivery is outside the product.
- A proxy in front of Caddy can log the link's path. See the [compliance guide](../guides/conformidade-brasil.md).
- Privacy shows the latest 50 audit events. A heavily used link can occupy several entries.
- An update leaves the route unable to serve anything until an operator creates a link.

<a name="quando-revisar"></a>

## Review triggers

Revisit when requiring proof of caller identity or proposing another public route. The
original review deadline was May 15, 2027.
