/**
 * OpenAI brain: lists text models available to the key, requests JSON output, and streams
 * conversations with tools (`chat`, R5 slice 2).
 *
 * Official documentation consulted on 2026-11-16:
 * - https://developers.openai.com/api/reference/resources/models/methods/list: `GET /v1/models` with
 *   `Authorization: Bearer`. Returns `object: "list"` and `data[]` with `id`, `created`,
 *   `object: "model"`, `owned_by`, and optional `shutdown_date`. It has no pagination or modality
 *   field, so the text filter excludes families by name as specified in the design.
 * - https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create:
 *   `POST /v1/chat/completions` with `response_format: { type: "json_schema", json_schema: { name, strict, schema } }`.
 *   `choices[].message.content` can be null. Usage includes `usage.prompt_tokens`,
 *   `usage.completion_tokens`, and optional `usage.prompt_tokens_details.cached_tokens`.
 * - https://developers.openai.com/api/docs/guides/error-codes: 401 invalid or revoked key,
 *   403 unsupported country, 429 rate limit or no credit based on `error.code`, and 5xx provider
 *   errors. Shares the `openai-realtime.ts` mapping checked there on 2026-11-12.
 * - https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events
 *   (2026-11-17 for `chat`): `delta.tool_calls[]` with `index`, `id`, `type`, and optional
 *   `function.name` and `function.arguments`. `usage` is null until the last chunk.
 * - The `POST /v1/chat/completions` reference, consulted again on 2026-11-17, documents
 *   `stream_options.include_usage`: "If set, an additional chunk will be streamed before the
 *   `data: [DONE]` message. The `usage` field on this chunk shows the token usage statistics for
 *   the entire request, and the `choices` field will always be an empty array". `chat` sends it
 *   because the stream otherwise omits usage.
 * - https://developers.openai.com/api/docs/pricing: "Standard" tab, text token prices.
 *
 * Addresses and headers match the design (section 3.2).
 *
 * The initial review made no authenticated live requests. It did not confirm whether a project key
 * lists only models it can reach or whether every listed model after filtering supports
 * `/chat/completions` with `json_schema`. Older text completion models such as `davinci-002` do not,
 * but the design's filter does not exclude them.
 */
import { z } from "zod";
import type { Brain, BrainFailure, BrainModel, BrainPrice } from "../brain";
import { LIST_TIMEOUT_MS, brainFailureByStatus, chatCompletionJson, chatStream, chatUsageOf, parseEach, requestJson } from "../brain-http";

const API_URL = "https://api.openai.com/v1";
const PRICING_SOURCE = "https://developers.openai.com/api/docs/pricing";
const PRICING_CHECKED_ON = "2026-11-16";

/**
 * Model families that do not support text conversation (R4 design, section 3.1). The API publishes
 * no modalities, so filter by model name. New text models appear automatically, and a new non-text
 * family will appear until someone adds its name here.
 */
const NOT_TEXT = ["embedding", "whisper", "tts", "dall-e", "moderation", "-realtime", "-transcribe", "-audio", "image"];

export const isTextModel = (id: string): boolean => {
  const lower = id.toLowerCase();
  return !NOT_TEXT.some((family) => lower.includes(family));
};

const price = (input: number, cachedInput: number | undefined, output: number): BrainPrice => ({
  centsPerMillionInputTokens: input,
  centsPerMillionOutputTokens: output,
  ...(cachedInput === undefined ? {} : { centsPerMillionCachedInputTokens: cachedInput }),
  source: PRICING_SOURCE,
  checkedOn: PRICING_CHECKED_ON,
});

/**
 * Prices by model in cents per million tokens for input, cached input, and output. Read from the
 * "Standard" tab on 2026-11-16. This table does not determine which models appear. API-listed
 * models not in the table appear without a price. Intentionally omit pricing the brain cannot fully
 * calculate: cache-write rates (`gpt-6-*`, `gpt-6.1-*`, and `gpt-5.6-*`, since `/chat/completions`
 * usage does not break out writes) and prices that change beyond 272,000 context tokens (`gpt-5.5`,
 * `gpt-5.4`, and their `-pro` variants). If no cache rate is published (the `-pro` models), charge
 * cached input at the regular rate.
 */
const PRICES = new Map<string, BrainPrice>([
  ["gpt-5.4-mini", price(75, 7.5, 450)],
  ["gpt-5.4-nano", price(20, 2, 125)],
  ["gpt-5.2", price(175, 17.5, 1400)],
  ["gpt-5.2-pro", price(2100, undefined, 16800)],
  ["gpt-5.1", price(125, 12.5, 1000)],
  ["gpt-5", price(125, 12.5, 1000)],
  ["gpt-5-mini", price(25, 2.5, 200)],
  ["gpt-5-nano", price(5, 0.5, 40)],
  ["gpt-5-pro", price(1500, undefined, 12000)],
  ["gpt-4.1", price(200, 50, 800)],
  ["gpt-4.1-mini", price(40, 10, 160)],
  ["gpt-4o", price(250, 125, 1000)],
  ["gpt-4o-mini", price(15, 7.5, 60)],
  ["o3-pro", price(2000, undefined, 8000)],
  ["o3", price(200, 50, 800)],
]);

/** Price by exact model ID. A dated ID such as `gpt-4o-2024-08-06` does not inherit the alias price. */
export const priceOf = (id: string): BrainPrice | undefined => PRICES.get(id);

const modelItem = z.object({ id: z.string().min(1), object: z.literal("model") });
const modelList = z.object({ object: z.literal("list"), data: z.array(z.unknown()) });

const readModel = (item: unknown): BrainModel | null => {
  const parsed = modelItem.safeParse(item);
  if (!parsed.success || !isTextModel(parsed.data.id)) return null;
  const { id } = parsed.data;
  const known = priceOf(id);
  return { id, label: id, ...(known ? { price: known } : {}) };
};

// A 429 can indicate exhausted credit or a spend cap rather than a temporary rate limit. These
// codes and `insufficient_quota` identify cases where retrying does not help.
const BILLING_CODES = new Set([
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "insufficient_quota",
]);
const providerError = z.object({ error: z.object({ code: z.string().nullish(), type: z.string().nullish() }) });

/** Error code from the body. Never read `error.message`. */
export const failureOf = (status: number, body: unknown): BrainFailure => {
  const error = providerError.safeParse(body).data?.error;
  if (status === 429 && (BILLING_CODES.has(error?.code ?? "") || BILLING_CODES.has(error?.type ?? ""))) return "no_credit";
  if (status === 403 && error?.code === "unsupported_country_region_territory") return "region_unavailable";
  return brainFailureByStatus(status);
};

const brain: Brain = {
  id: "openai",
  label: "OpenAI",
  keyUrl: "https://platform.openai.com/api-keys",

  async listModels(apiKey, options) {
    const response = await requestJson(
      `${API_URL}/models`,
      { method: "GET", headers: { Authorization: `Bearer ${apiKey}` } },
      { fetch: options.fetch, timeoutMs: options.timeoutMs ?? LIST_TIMEOUT_MS },
    );
    if (!response.ok) {
      return { ok: false, failure: response.status === null ? "unreachable" : failureOf(response.status, response.body), status: response.status };
    }
    const list = modelList.safeParse(response.body);
    if (!list.success) return { ok: false, failure: "unexpected_response", status: response.status };
    const models = parseEach(list.data.data, readModel).sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, models };
  },

  completeJson(apiKey, request, options) {
    return chatCompletionJson(`${API_URL}/chat/completions`, apiKey, request, { fetch: options.fetch, failureOf });
  },

  chat(apiKey, request, options) {
    return chatStream(`${API_URL}/chat/completions`, apiKey, request, { fetch: options.fetch, failureOf, includeUsage: true, usageOf: chatUsageOf, maxTokensField: "max_completion_tokens" });
  },
};

export default brain;
