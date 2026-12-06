/**
 * Maximum characters the model can write into free-text fields in tools that notify the team,
 * request approval, create follow-ups, or transfer calls. This text can reach the database,
 * timeline, and team WhatsApp. Without a cap, one input could fill all three. Reject overlong input
 * without truncation so the model hears the limit and can rewrite. Timeline argument logging
 * (`tool_called`) has its own cap, `TOOL_CALLED_ARGS_MAX`.
 */
export const TEXT_MAX = {
  notifyMessage: 1000,
  approvalQuestion: 300,
  approvalContext: 1000,
  taskDetails: 2000,
  transferReason: 300,
  transferSummary: 2000,
  endCallReason: 300,
} as const;

/**
 * Maximum characters of the arguments' `JSON.stringify` that `tool_called` records. Above that
 * limit, record only `{ omitted: "too_long", chars }`, without any original text, even when the
 * tool is unknown or disabled. Set the limit above the largest valid argument among tools that cap
 * every text field, allowing for the worst-case JSON escape (`\uXXXX`, 6 characters for each input
 * character). Currently the largest is `transfer_to_human` ((300 + 2000) × 6, about 13,830). Fields
 * that intentionally have no limit (`call_webhook.name` and `payload`, `send_whatsapp.to`) get the
 * marker when they exceed it.
 */
export const TOOL_CALLED_ARGS_MAX = 16000;

/** Refusal text for the model within the "Invalid arguments for …" message from `runTool`. */
export function tooLong(max: number): string {
  return `text is too long. The maximum is ${max} characters. Nothing was done or truncated. Summarize and try again`;
}
