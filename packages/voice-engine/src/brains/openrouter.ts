/**
 * OpenRouter brain: lists text models available to the key with list prices, requests JSON output,
 * and streams conversations with tools (`chat`, R5 slice 2).
 *
 * Official documentation consulted on 2026-11-16:
 * - https://openrouter.ai/docs/api-reference/api-keys/get-current-key: `GET /api/v1/key` with
 *   `Authorization: Bearer`. Returns 200 with `{ data: { label, limit, usage, ... } }` or 401
 *   for an absent or invalid key. Use this to verify the key because the public model list would
 *   return 200 even with a rejected key.
 * - https://openrouter.ai/docs/api-reference/models/get-models: `GET /api/v1/models` returns `data[]`
 *   with `id`, `name`, nullable integer `context_length`, `architecture.input_modalities` and
 *   `output_modalities`, string `pricing.prompt` and `pricing.completion` in "USD per token", and
 *   optional `input_cache_read`. `output_modalities` defaults to `text`. Pagination uses `offset`
 *   and `limit`, default 500 and maximum 1000. The documentation says "When both offset and limit
 *   are omitted, the full list is returned", but the example has 150 models and non-null `links.next`.
 *   Request `limit=1000` and advance `offset` until a short page, a page without a new ID, or 20 pages.
 * - https://openrouter.ai/docs/api-reference/chat-completion: `POST /api/v1/chat/completions`,
 *   `response_format: { type: "json_schema", json_schema: { name, schema } }`, `choices[].message.content`,
 *   `usage.prompt_tokens`, `completion_tokens`, and `prompt_tokens_details.cached_tokens`.
 * - The chat completion page, consulted again on 2026-11-17 for `chat`, marks
 *   `stream_options.include_usage` "Deprecated: This field has no effect. Full usage details are
 *   always included." `chat` omits it because it does nothing and a deprecated field could cause
 *   request refusal.
 * - https://openrouter.ai/docs/api-reference/streaming (2026-11-17): ignore SSE comments such as
 *   `: OPENROUTER PROCESSING`. Usage comes in an extra chunk before `[DONE]` that repeats the
 *   `finish_reason`. Errors after a 200 appear at the chunk top level with `finish_reason: "error"`.
 *   Cancellation aborts the connection. Only some providers stop billing on cancellation.
 * - https://openrouter.ai/docs/api-reference/errors: 400 parameter, 401 invalid or disabled key,
 *   402 no credit, 403 moderation or policy guard, 408 timeout, 429 rate limit, and 502 or 503 model
 *   or provider unavailable. Mid-generation failures can return 200 with `error` in the body.
 *
 * Addresses and headers match the design (section 3.2). Send the key with the list request as in
 * the design. The documentation describes global authentication.
 *
 * The initial review made no authenticated live requests. It did not confirm whether `limit` and
 * `offset` paginate `/api/v1/models`, whether the list changes with provider, region, or data
 * restrictions, or how negative published prices (`-1`) for routing models apply. Treat negative
 * values as unknown rates.
 *
 * In addition to `prompt`, `completion`, and `input_cache_read`, `pricing` can report `request`
 * fees, web search, images, or cache writes. Any nonzero additional fee leaves the model unpriced
 * because `BrainPrice` counts only tokens and would otherwise understate the bill.
 */
import { z } from "zod";
import type { Brain, BrainFailure, BrainModel, BrainPrice } from "../brain";
import { LIST_TIMEOUT_MS, brainFailureByStatus, chatCompletionJson, chatStream, chatUsageOf, parseEach, requestJson } from "../brain-http";

const API_URL = "https://openrouter.ai/api/v1";
const MODELS_URL = `${API_URL}/models`;
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;

/**
 * Convert dollars per token expressed as text to cents per million tokens: × 100 × 1 000 000.
 * Return `undefined` for malformed, negative, or non-finite values and leave the model unpriced.
 * Use zero only when the provider publishes zero.
 */
export function centsPerMillionOf(dollarsPerToken: string | undefined): number | undefined {
  if (dollarsPerToken === undefined || !/^\d+(\.\d+)?(e-?\d+)?$/i.test(dollarsPerToken.trim())) return undefined;
  const value = Number(dollarsPerToken) * 1e8;
  if (!Number.isFinite(value) || value < 0) return undefined;
  // Floating-point conversion can introduce noise such as 5.000000000000001. Twelve significant
  // digits are enough for the price.
  return Number(value.toPrecision(12));
}

const modelItem = z.object({
  id: z.string().min(1),
  name: z.string().nullish(),
  context_length: z.number().int().positive().nullish(),
  architecture: z.object({ input_modalities: z.array(z.string()), output_modalities: z.array(z.string()) }),
  pricing: z.object({ prompt: z.string(), completion: z.string(), input_cache_read: z.string().nullish() }).passthrough(),
});

/** Os componentes que o `BrainPrice` sabe cobrar. Qualquer outro diferente de zero cobra fora dele. */
const PRICED_BY_TOKEN = new Set(["prompt", "completion", "input_cache_read"]);

/**
 * Published zero can be `"0"`, `"0.0"`, or numeric 0. Missing and null values incur no fee either.
 * Treat other values as fees.
 */
const isZeroOrAbsent = (value: unknown): boolean =>
  value === undefined || value === null || value === 0 || (typeof value === "string" && /^0+(\.0+)?$/.test(value.trim()));

/**
 * Additional fees beyond tokens, such as `request`, web search, images, and cache writes, would
 * make token-only pricing too low. Leave the model unpriced rather than show a partial cost as
 * complete.
 */
const chargesBeyondTokens = (pricing: Record<string, unknown>): boolean =>
  Object.entries(pricing).some(([key, value]) => !PRICED_BY_TOKEN.has(key) && !isZeroOrAbsent(value));
const modelPage = z.object({ data: z.array(z.unknown()) });
const withId = z.object({ id: z.string() });
const keyInfo = z.object({ data: z.object({}).passthrough() });

const readModel =
  (today: string) =>
  (item: unknown): BrainModel | null => {
    const parsed = modelItem.safeParse(item);
    if (!parsed.success) return null;
    const { id, name, context_length, architecture, pricing } = parsed.data;
    // Require text input and output. Image-only, audio-only, and embedding models cannot chat.
    if (!architecture.input_modalities.includes("text") || !architecture.output_modalities.includes("text")) return null;
    const input = centsPerMillionOf(pricing.prompt);
    const output = centsPerMillionOf(pricing.completion);
    const cached = centsPerMillionOf(pricing.input_cache_read ?? undefined);
    const price: BrainPrice | undefined =
      input === undefined || output === undefined || chargesBeyondTokens(pricing)
        ? undefined
        : {
            centsPerMillionInputTokens: input,
            centsPerMillionOutputTokens: output,
            ...(cached === undefined ? {} : { centsPerMillionCachedInputTokens: cached }),
            source: MODELS_URL,
            checkedOn: today,
          };
    return {
      id,
      label: name && name.trim() !== "" ? name : id,
      ...(context_length ? { contextTokens: context_length } : {}),
      ...(price ? { price } : {}),
    };
  };

/**
 * Get the code from the status without reading provider text. A request returning 403 was blocked
 * by moderation or an account policy. Telling the operator to check the key would point them to the
 * wrong place.
 */
const failureOf = (status: number): BrainFailure => brainFailureByStatus(status);
const completionFailureOf = (status: number): BrainFailure => (status === 403 ? "unexpected_response" : brainFailureByStatus(status));

const brain: Brain = {
  id: "openrouter",
  label: "OpenRouter",
  keyUrl: "https://openrouter.ai/settings/keys",

  async listModels(apiKey, options) {
    const headers = { Authorization: `Bearer ${apiKey}` };
    const timeoutMs = options.timeoutMs ?? LIST_TIMEOUT_MS;
    // Verify the key first because `/models` is public and would return 200 even for a rejected
    // key.
    const key = await requestJson(`${API_URL}/key`, { method: "GET", headers }, { fetch: options.fetch, timeoutMs });
    if (!key.ok) return { ok: false, failure: key.status === null ? "unreachable" : failureOf(key.status), status: key.status };
    if (!keyInfo.safeParse(key.body).success) return { ok: false, failure: "unexpected_response", status: key.status };

    const items: unknown[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = `${MODELS_URL}?output_modalities=text&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`;
      const response = await requestJson(url, { method: "GET", headers }, { fetch: options.fetch, timeoutMs });
      if (!response.ok) {
        return { ok: false, failure: response.status === null ? "unreachable" : failureOf(response.status), status: response.status };
      }
      const parsed = modelPage.safeParse(response.body);
      if (!parsed.success) return { ok: false, failure: "unexpected_response", status: response.status };
      // A page without a new ID means the server is repeating the entire list instead of
      // paginating. Stop. Exclude items without text IDs here, and validate remaining fields per
      // model later.
      const fresh = parsed.data.data.filter((item) => {
        const id = withId.safeParse(item).data?.id;
        if (id === undefined || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      if (fresh.length === 0) break;
      items.push(...fresh);
      if (parsed.data.data.length < PAGE_SIZE) break;
    }
    const models = parseEach(items, readModel(options.today)).sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, models };
  },

  completeJson(apiKey, request, options) {
    return chatCompletionJson(`${API_URL}/chat/completions`, apiKey, request, { fetch: options.fetch, failureOf: completionFailureOf });
  },

  chat(apiKey, request, options) {
    return chatStream(`${API_URL}/chat/completions`, apiKey, request, {
      fetch: options.fetch,
      failureOf: completionFailureOf,
      includeUsage: false,
      usageOf: chatUsageOf,
      maxTokensField: "max_tokens",
    });
  },
};

export default brain;
