import { decryptSecret, type OrgQuery } from "@deskvoice/core";
import { z } from "zod";
import { safeFetch, type SafeFetchOptions, type SafeResponse } from "../net/safe-fetch";
import { readSetting } from "../settings";
import type { WebhookEvent } from "./webhook-events";
import { WEBHOOK_DEFAULT_TIMEOUT_SECONDS, WEBHOOK_MAX_TIMEOUT_SECONDS, WEBHOOK_MIN_TIMEOUT_SECONDS } from "./webhook-timeout";

export * from "./webhook-events";
export * from "./webhook-timeout";

export const ALLOWED_WEBHOOKS_KEY = "webhooks.allowed";

// Stored in `settings`. When present, `token` is encrypted with `encryptSecret`. If
// `timeoutSeconds` is missing, as on any list stored before it was added, use the default. Missing
// `events` means the default behavior of no deliveries outside the call. Ignore event types this
// version does not know, such as ones stored by a newer version, so `call_webhook` can still read
// the list.
const stored = z.array(
  z.object({
    name: z.string().min(1),
    url: z.url(),
    token: z.string().min(1).optional(),
    timeoutSeconds: z.number().int().min(WEBHOOK_MIN_TIMEOUT_SECONDS).max(WEBHOOK_MAX_TIMEOUT_SECONDS).optional(),
    events: z.array(z.string()).optional(),
  }),
);

export interface RegisteredWebhook {
  name: string;
  url: string;
  /** Decrypted value. */
  token?: string;
  /** Quanto esperar a resposta, em segundos. Ausente vale `WEBHOOK_DEFAULT_TIMEOUT_SECONDS`. */
  timeoutSeconds?: number;
  /** Events the webhook subscribes to (`WEBHOOK_EVENTS`). Missing means none. */
  events?: string[];
}

/** Webhooks registered by the operator. These are the only destinations the product calls. */
export async function loadAllowedWebhooks(q: OrgQuery, secretKey: Buffer): Promise<RegisteredWebhook[]> {
  const value = await readSetting(q, ALLOWED_WEBHOOKS_KEY);
  if (value === null) return [];
  const parsed = stored.safeParse(value);
  if (!parsed.success) throw new Error(`Setting ${ALLOWED_WEBHOOKS_KEY} is malformed: expected [{ name, url, token?, timeoutSeconds?, events? }]`);
  return parsed.data.map((hook) => ({ ...hook, token: hook.token === undefined ? undefined : decryptSecret(hook.token, secretKey) }));
}

/**
 * Names of webhooks subscribed to the event, in list order. It does not decrypt tokens, so callers
 * can enqueue deliveries inside another routine's transaction. Malformed stored lists yield no
 * subscriptions without throwing or rolling back the call summary or analysis.
 */
export async function webhooksWanting(q: OrgQuery, event: WebhookEvent): Promise<string[]> {
  const parsed = stored.safeParse(await readSetting(q, ALLOWED_WEBHOOKS_KEY));
  if (!parsed.success) return [];
  return parsed.data.filter((hook) => hook.events?.includes(event) === true).map((hook) => hook.name);
}

/**
 * `postToWebhook` uses the webhook's stored timeout, then the timeout from `net` in tests, then the
 * default.
 */
export function webhookTimeoutMs(hook: Pick<RegisteredWebhook, "timeoutSeconds">, net: Pick<SafeFetchOptions, "timeoutMs"> = {}): number {
  if (hook.timeoutSeconds !== undefined) return hook.timeoutSeconds * 1000;
  return net.timeoutMs ?? WEBHOOK_DEFAULT_TIMEOUT_SECONDS * 1000;
}

/**
 * `idempotencyKey` goes in the `Idempotency-Key` header. It prevents duplicates only if the
 * receiving system honors the header. Other receivers ignore it.
 */
export function postToWebhook(hook: RegisteredWebhook, payload: unknown, net: SafeFetchOptions = {}, idempotencyKey?: string): Promise<SafeResponse> {
  return safeFetch(
    hook.url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(hook.token !== undefined && { Authorization: `Bearer ${hook.token}` }),
        ...(idempotencyKey !== undefined && { "Idempotency-Key": idempotencyKey }),
      },
      body: JSON.stringify(payload),
    },
    { ...net, timeoutMs: webhookTimeoutMs(hook, net) },
  );
}
