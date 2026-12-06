import type { ZodType } from "zod";
import type { KeyCheck, KeyCheckOptions, KeyCheckResult } from "./types";

const DEFAULT_TIMEOUT_MS = 10_000;

const scheduleTimeout = (fn: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(fn, delayMs);
  return () => clearTimeout(timer);
};

export interface KeyCheckRequest {
  url: string;
  headers: Record<string, string>;
  model: string;
  /** O corpo de um 200 que prova o acesso ao modelo. Fora dele, `unexpected_response`. */
  accepted: ZodType;
  /** Provider-specific HTTP error mapping. `undefined` falls back to general status rules. */
  classify?: (status: number, body: unknown) => KeyCheckResult | undefined;
}

export function byStatus(status: number): KeyCheckResult {
  if (status === 401 || status === 403) return "rejected";
  if (status === 404) return "model_unavailable";
  if (status === 402) return "no_credit";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "provider_error";
  return "unexpected_response";
}

/**
 * Timed `GET` mapped to the closed vocabulary. Return only the result code and never log the key or
 * provider body.
 */
export async function checkKeyOverHttp(request: KeyCheckRequest, options: KeyCheckOptions): Promise<KeyCheck> {
  const controller = new AbortController();
  const cancel = (options.schedule ?? scheduleTimeout)(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const done = (result: KeyCheckResult): KeyCheck => ({ result, model: request.model });
  try {
    let response: Response;
    let body: unknown;
    try {
      response = await (options.fetch ?? fetch)(request.url, { method: "GET", headers: request.headers, signal: controller.signal });
      const text = await response.text();
      try {
        body = JSON.parse(text);
      } catch {
        // A non-JSON response such as a proxy error page leaves the body empty.
        body = undefined;
      }
    } catch {
      // A timeout, DNS failure, or refused connection all mean the provider did not respond for
      // this check.
      return done("unreachable");
    }
    if (response.ok) return done(request.accepted.safeParse(body).success ? "accepted" : "unexpected_response");
    return done(request.classify?.(response.status, body) ?? byStatus(response.status));
  } finally {
    cancel();
  }
}
