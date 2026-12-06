import { createHash } from "node:crypto";
import { z } from "zod";
import { loadAllowedWebhooks, postToWebhook } from "../connectors/webhook";
import { defineTool } from "../define-tool";
import { configSecretKey, type ToolDeps } from "../deps";
import { SafeFetchTimeoutError } from "../net/safe-fetch";

/** JSON with object keys sorted at every level so the same input produces the same text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Idempotency key derived from the call, integration, and data. A retry after an unknown result
 * sends the same key, so receivers that honor it avoid duplicates.
 */
export function webhookIdempotencyKey(callId: string, name: string, payload: Record<string, unknown>): string {
  return createHash("sha256").update(`${callId}\n${name}\n${canonicalJson(payload)}`).digest("hex");
}

/**
 * What the model hears when the integration times out. Promise that someone will check only if that
 * can be arranged through a follow-up (`create_task`) or a team notification (`notify_human`) and
 * the engine has that tool in the current segment. Without either tool, do not promise a response.
 */
export function unknownMessage(name: string, offeredTools: ReadonlySet<string> = new Set()): string {
  const head = `Integration "${name}" timed out. The request may have been recorded. Do not retry without confirming with the caller.`;
  if (offeredTools.has("create_task")) {
    return `${head} Use create_task to ask the team to check whether integration "${name}" recorded the request. Tell the caller the team will check and get back to them.`;
  }
  if (offeredTools.has("notify_human")) {
    return `${head} Use notify_human to tell the team that integration "${name}" timed out and needs checking. Tell the caller the team will check.`;
  }
  return `${head} Tell the caller you could not confirm and they can call back later to check. Nobody was notified, so do not promise a callback.`;
}

export function createCallWebhook(deps: ToolDeps = {}) {
  return defineTool({
    name: "call_webhook",
    description:
      "Calls a configured integration and returns its response, for example to look up an order or open a ticket. Use only when your instructions name the integration. Pass the exact name from your instructions and never pass an address. If the integration times out, follow the tool result and do not retry on your own.",
    inputSchema: z.object({
      name: z.string().min(1).describe("The integration name exactly as listed in your instructions."),
      payload: z.record(z.string(), z.unknown()).default({}).describe("The integration payload in the format described in your instructions."),
    }),
    async run(input, ctx) {
      const hooks = await loadAllowedWebhooks(ctx.q, (deps.secretKey ?? configSecretKey)());
      const hook = hooks.find((candidate) => candidate.name === input.name);
      if (!hook) {
        // Report only that the name is unknown. The agent was not given the registered integration
        // list and the caller does not need it.
        return {
          ok: false,
          noEffect: true,
          message: `No integration named "${input.name}" was found. Nothing was called. Do not try another name on your own.`,
        };
      }
      const key = webhookIdempotencyKey(ctx.callId, hook.name, input.payload);
      let response;
      try {
        // Append the actual `callId` last so a model cannot override it with a `callId` in the
        // payload.
        response = await postToWebhook(hook, { ...input.payload, callId: ctx.callId }, deps, key);
      } catch (error) {
        if (!(error instanceof SafeFetchTimeoutError)) throw error;
        // A timeout leaves the outcome unknown because the request may have been recorded. The
        // model must not retry blindly.
        return { ok: false, outcome: "unknown", message: unknownMessage(hook.name, ctx.offeredTools) };
      }
      const data = { status: response.status, body: response.body, truncated: response.truncated };
      if (!response.ok) {
        return { ok: false, message: `Integration "${hook.name}" returned an error (HTTP ${response.status}). Tell the caller the system is unavailable and offer another way to help.`, data };
      }
      return { ok: true, message: `Integration "${hook.name}" responded. Use the result in data.body to continue the conversation.`, data };
    },
  });
}

export default createCallWebhook();
