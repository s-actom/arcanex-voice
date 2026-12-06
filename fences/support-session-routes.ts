/**
 * Classify each POST, PUT, PATCH, and DELETE route in the panel for installation support sessions
 * (`users.kind = 'support'`, R8 section 3.6).
 *
 * Use `forbid` if an action creates credentials, invitations, or access that persist after the
 * support session, or if it changes the team or account. If unsure, use `forbid`. The route passes
 * `support: false` to `handle`, `handlePublic`, `handleInstallation`, or `requireRole` and returns
 * 403 `support_session_forbidden` before making any writes.
 *
 * `support-session-routes-are-classified.test.ts` checks that this table covers all routes.
 * `apps/panel/src/app/api/v1/support-session.db.test.ts` calls each `forbid` route with a support
 * session and with a team `admin`. CI rejects routes missing from this table. Every `team/**` route
 * must be `forbid`.
 *
 * `route` is the path under `apps/panel/src/app/api/v1/`, without `/route.ts`.
 */
export type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";

export interface SupportSessionRoute {
  route: string;
  method: WriteMethod;
  rule: "forbid" | "allow";
  reason: string;
}

const forbid = (route: string, method: WriteMethod, reason: string): SupportSessionRoute => ({ route, method, rule: "forbid", reason });
const allow = (route: string, method: WriteMethod, reason: string): SupportSessionRoute => ({ route, method, rule: "allow", reason });

export const SUPPORT_SESSION_ROUTES: SupportSessionRoute[] = [
  // Team and invitations. Support memberships cannot invite anyone or change the team (section 3.6).
  forbid("team/invites", "POST", "An invitation grants access that outlasts the support session."),
  forbid("team/invites/[id]", "DELETE", "This changes the team invitations. All team/** routes reject support sessions."),
  forbid("team/users/[id]", "PATCH", "This changes a team member’s role or activates them."),
  forbid("team/users/[id]", "DELETE", "This removes a team member."),
  forbid("invites/[token]/accept", "POST", "Accepting an invitation creates a membership and session that outlast support access."),

  // Account and session.
  forbid("auth/password", "POST", "This changes the installation administrator’s account password."),
  forbid("auth/me", "PATCH", "Support memberships must keep their phone and WhatsApp fields empty."),
  forbid("auth/switch", "POST", "This switches the session to another organization. Use `auth/support/end` to leave support access."),
  allow("auth/support/end", "POST", "This ends support access for the current session and returns it to the account organization."),
  allow("auth/login", "POST", "Sign-in needs no session and selects only a `member` membership."),
  allow("auth/logout", "POST", "This closes the current session without creating access."),

  // The installation area acts on behalf of the account. `handleInstallation` rejects support
  // sessions on all routes, including reads. This table lists the write routes.
  forbid("installation/organizations/[id]/invite", "POST", "Support memberships cannot issue invitations, including through the installation area."),
  forbid("installation/organizations", "POST", "Creating the organization sends an owner invitation that grants persistent access."),
  forbid("installation/organizations/[id]", "PATCH", "The installation area acts on behalf of the account outside the support session."),
  forbid("installation/organizations/[id]/suspension", "POST", "Suspension is performed by the installation administrator’s account outside the support session."),
  forbid("installation/organizations/[id]/suspension", "DELETE", "Reactivation is performed by the installation administrator’s account outside the support session."),
  forbid("installation/organizations/[id]/support", "POST", "A support session cannot open another. The installation area acts on behalf of the account."),
  forbid("installation/organizations/[id]/limits", "PUT", "The installation administrator’s account changes the organization limit outside the support session."),
  forbid("installation/defaults/limits", "PUT", "The installation administrator’s account changes the limits for all new organizations outside the support session."),
  forbid("installation/defaults/organization", "PUT", "The installation administrator’s account changes the time zone and language for all new organizations outside the support session."),
  forbid("installation/admins", "POST", "This grants an account a persistent installation role."),
  forbid("installation/admins/[id]", "DELETE", "This changes who administers the installation."),

  // Installation server.
  forbid("system/update", "POST", "This requests an installation-wide update using the account password, so support access is denied by default."),
  allow("system/agent", "POST", "The update agent authenticates with its secret and has no user session."),

  // External destinations that can continue receiving data after the session.
  forbid("calls/[id]/share", "POST", "The public call link remains accessible after the support session ends."),
  allow("calls/[id]/share", "DELETE", "This revokes the public link without granting access."),
  forbid("settings/[key]", "PUT", "Some settings point to external destinations, such as a connector, hooks, or the classification endpoint."),
  // MCP servers (item 8, slice 8b) follow the same rule as webhook settings (`PUT settings/[key]`).
  forbid("mcp-servers/discover", "POST", "This sends a supplied secret to an external destination."),
  forbid("mcp-servers/[slug]", "PUT", "This stores a credential and destination that outlast the support session."),
  forbid("mcp-servers/[slug]/refresh", "POST", "This uses the stored secret with the external server."),
  forbid("mcp-servers/[slug]", "DELETE", "This unregisters the server and removes its tools from every agent in the organization."),
  forbid("whatsapp/connect", "POST", "Pairing a number by QR code creates an outbound channel that outlasts the support session."),
  allow("whatsapp/disconnect", "POST", "This disconnects the channel without granting access."),
  forbid("whatsapp/service", "POST", "This enables WhatsApp across the installation, so support access is denied by default."),
  allow("whatsapp/test", "POST", "This sends a test message over the existing channel."),
  allow("whatsapp/crm-check", "POST", "This only reads the configured CRM connector using its stored token. It creates no credential or access and writes nothing."),
  forbid("whatsapp-calls/connect", "POST", "Pairing a number by QR code creates a channel that outlasts the support session."),
  allow("whatsapp-calls/disconnect", "POST", "This disconnects the channel without granting access."),
  forbid("whatsapp-calls/service", "POST", "This enables WhatsApp calling across the installation, so support access is denied by default."),
  allow("whatsapp-calls", "PATCH", "This selects an existing organization agent without creating a destination."),

  // Provider keys. Saving a key is `forbid`. Checking or removing it creates no new destination.
  forbid("brains/[brain]/key", "PUT", "This can route organization data or calls to a destination that outlasts the support session."),
  allow("brains/[brain]/key", "DELETE", "This deletes the provider key without granting access."),
  allow("brains/[brain]/models/refresh", "POST", "This reloads the provider’s model list."),
  forbid("synthesizers/[synthesizer]/key", "PUT", "This can route organization data or calls to a destination that outlasts the support session."),
  allow("synthesizers/[synthesizer]/key", "POST", "This checks the provider key."),
  allow("synthesizers/[synthesizer]/key", "DELETE", "This deletes the provider key without granting access."),
  forbid("transcribers/[transcriber]/consent", "PUT", "This can route organization data or calls to a destination that outlasts the support session."),
  allow("transcribers/[transcriber]/consent", "DELETE", "This withdraws consent to send data without granting access."),
  forbid("speech-filter/[model]/key", "PUT", "This can route organization data or calls to a destination that outlasts the support session."),
  allow("speech-filter/[model]/key", "DELETE", "This deletes the provider key without granting access."),
  allow("speech-filter", "PUT", "This configures the organization’s speech filter."),
  allow("engines/[engine]/key-check", "POST", "This verifies the engine key without keeping any access."),

  // Support can configure and operate the organization. Creating or editing an agent or trunk is
  // `forbid` because it can route calls to a destination that outlasts the session.
  forbid("agents", "POST", "This can route organization data or calls to a destination that outlasts the support session."),
  forbid("agents/[id]", "PATCH", "This can route organization data or calls to a destination that outlasts the support session."),
  allow("agents/[id]", "DELETE", "This configures the organization’s agent."),
  allow("agents/[id]/tests", "POST", "An agent test runs a written conversation without external destinations or new access."),
  allow("agents/[id]/tests/[testId]", "PATCH", "An agent test runs a written conversation without external destinations or new access."),
  allow("agents/[id]/tests/[testId]", "DELETE", "This deletes an agent test without granting access."),
  allow("agents/[id]/tests/[testId]/run", "POST", "This runs a text-based agent test without running tools or sending anything out."),
  allow("analysts", "POST", "This configures an analyst for the organization."),
  allow("analysts/[id]", "PATCH", "This configures an analyst for the organization."),
  allow("analysts/[id]", "DELETE", "This configures an analyst for the organization."),
  allow("approvals/[id]/decide", "POST", "This decides a pending request without granting access."),
  allow("caller-notes/[id]", "DELETE", "This deletes a note without granting access."),
  allow("calls/[id]/recording/pause", "POST", "This pauses recording for an ongoing call."),
  allow("calls/[id]/transcription", "POST", "This requests a call transcript."),
  allow("calls/outbound", "POST", "This makes a call under the organization’s outbound policy."),
  allow("calls/simulate", "POST", "This simulates a call to test the agent."),
  allow("calls/web", "POST", "This starts a browser test call that ends when the page closes."),
  allow("do-not-call", "POST", "This adds a number to the do-not-call list."),
  allow("do-not-call", "DELETE", "This removes a number from the do-not-call list."),
  allow("follow-ups/[id]", "PATCH", "This edits a follow-up. Only a `member` can be assigned (slice 5a)."),
  allow("follow-ups/[id]/close", "POST", "This closes a follow-up."),
  allow("ivr-menus", "POST", "This configures the organization’s keypad menu."),
  allow("ivr-menus/[id]", "PATCH", "This configures the organization’s keypad menu."),
  allow("ivr-menus/[id]", "DELETE", "This configures the organization’s keypad menu."),
  allow("ivr-menus/[id]/options", "PUT", "This configures the organization’s keypad menu."),
  allow("ivr-menus/[id]/audio", "PUT", "This manages the organization’s keypad menu announcement."),
  allow("notifications/[id]/read", "POST", "This marks a notification as read."),
  forbid("outbound-policy", "PUT", "The organization’s outbound policy remains in effect after the support session ends."),
  allow("phone-numbers", "POST", "This configures a phone number for the organization."),
  allow("phone-numbers/[id]", "PATCH", "This configures a phone number for the organization."),
  allow("phone-numbers/[id]", "DELETE", "This configures a phone number for the organization."),
  forbid("trunks", "POST", "This can route organization data or calls to a destination that outlasts the support session."),
  forbid("trunks/[id]", "PATCH", "This can route organization data or calls to a destination that outlasts the support session."),
  allow("trunks/[id]", "DELETE", "This configures telephony for the organization."),
  allow("trunks/[id]/check", "POST", "This checks the trunk without storing access."),
  allow("trunks/[id]/inbound-filter", "PATCH", "This configures inbound filtering for the organization’s trunk."),

  // Privacy. Return data in the response without publishing it.
  allow("privacy/export", "POST", "This returns the data in the response without storing a link or file."),
  allow("privacy/erasure/preview", "POST", "This previews the data that would be erased."),
  allow("privacy/erasure", "POST", "This erases data without granting access."),
  allow("privacy/forget", "POST", "This erases caller data without granting access."),
  allow("privacy/caller-memory", "PUT", "This configures privacy for the organization."),
  allow("privacy/caller-notes-retention", "PUT", "This sets the organization’s caller-note retention period."),
  allow("privacy/recording", "PUT", "This configures recording for the organization."),
  allow("privacy/retention", "PUT", "This sets the organization’s retention period."),
];
