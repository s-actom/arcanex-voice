// Dependency-free so the panel can import the vocabulary of events a webhook can subscribe to.

/**
 * Events a registered webhook can subscribe to (`events` in `webhooks.allowed`). Missing or empty
 * means no events, so the agent invokes the webhook only during a call (`call_webhook`), as before.
 * `call.report` delivers a report for each call after the summary and the outcome and analysis are
 * ready.
 */
export const WEBHOOK_EVENTS = ["call.report"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
