# ARCANEX Voice background

Arcanex Voice adapts the MIT-licensed ARCANEX Voice project. This page preserves the historical context from the original project documentation. For contributors and third-party notices, see [Credits](../../CREDITS.md).

<a name="relação-com-o-deskcommcrm"></a>

## Relationship with ARCANEX CRM

Arcanex Voice and ARCANEX CRM share their origins.

- **ARCANEX CRM retains its calls module.**
- **Arcanex Voice is an independent system in which telephony is the center.** You do not need
  ARCANEX CRM to use Arcanex Voice, or the other way around.
- **Later on, the ARCANEX CRM module becomes a connector to Arcanex Voice.** This is roadmap, with no
  date.
- **Those who use both can already link a few ends, through the ARCANEX CRM connector.** WhatsApp
  sent during the call can go out through the CRM (since 0.53.0), and each call's summary can become an
  internal note in the conversation of the number on the other end (since 0.57.0). Both come off by default.

The reasoning is in
[`docs/decisions/0001-fronteira-com-o-deskcomm.md`](../../docs/decisions/0001-fronteira-com-o-deskcomm.md).
