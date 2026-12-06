// Dependency-free so the panel can import these values in the browser without pulling in networking
// code.

/** How long to wait for a webhook with no stored timeout. Keeps the existing default. */
export const WEBHOOK_DEFAULT_TIMEOUT_SECONDS = 10;
/** Shortest timeout the operator can save. */
export const WEBHOOK_MIN_TIMEOUT_SECONDS = 1;
/** Upper limit while the caller waits on the line for the webhook response. */
export const WEBHOOK_MAX_TIMEOUT_SECONDS = 30;
