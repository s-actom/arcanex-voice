/**
 * DeepSeek brain: lists text models available to the key, requests JSON output, and streams
 * conversations with tools (`chat`, R5 slice 2).
 *
 * Official documentation consulted on 2026-11-16:
 * - https://api-docs.deepseek.com/: base address `https://api.deepseek.com`, `Authorization: Bearer`.
 * - https://api-docs.deepseek.com/api/list-models: `GET /models` returns `object: "list"` and `data[]`
 *   with `id`, `object: "model"`, and `owned_by`. Optional fields are `name`, `context_window`,
 *   `input_modalities` (`text`, `image`), and `output_modalities` (`text`). There is no pagination.
 * - https://api-docs.deepseek.com/api/create-chat-completion: `POST /chat/completions`.
 *   `response_format` accepts only `text` or `json_object`, and the prompt must ask for JSON.
 *   `choices[].message.content` can be null. `usage.prompt_tokens` sums `prompt_cache_hit_tokens`
 *   and `prompt_cache_miss_tokens`. The schema puts those fields under `prompt_tokens_details`,
 *   and the example puts them directly in `usage`. Also supports `prompt_tokens_details.cached_tokens`.
 * - The chat completion page was checked again on 2026-11-17 for streaming `chat`.
 *   `stream_options` "Must be set together with `stream: true`". For `include_usage`, "If set to
 *   `true`, all chunks in the stream will include a `usage` field, whose value is `null` on every
 *   chunk except the last one". The last chunk before `[DONE]` has usage for the request, with or
 *   without the option. `delta.tool_calls[]` includes `index`, and each call's first chunk includes
 *   `id`, `type`, and `function`. `delta.reasoning_content` is reasoning mode only.
 * - https://api-docs.deepseek.com/quick_start/error_codes: 400 format, 401 bad key, 402 no balance,
 *   422 parameter, 429 rate limit, 500 server error, 503 overload.
 * - https://api-docs.deepseek.com/quick_start/pricing: pricing.
 *
 * Addresses and headers match the design (section 3.2).
 *
 * No stable rate is listed here. DeepSeek doubles rates at peak times (01:00 to 04:00 and 06:00 to
 * 10:00 UTC, Monday through Friday outside Chinese holidays) and halves them otherwise. The rate
 * depends on when the request runs, which `BrainPrice` cannot represent, so all models remain unpriced.
 *
 * Put the requested JSON shape in the prompt because `json_object` does not accept a schema.
 * `readClassifyText` validates the result with zod.
 *
 * The initial review made no authenticated live requests. It left open the status for a rejected
 * key on the list route and whether the model follows a prompt-only schema.
 */
import { z } from "zod";
import type { Brain, BrainFailure, BrainModel } from "../brain";
import { LIST_TIMEOUT_MS, brainFailureByStatus, chatStream, parseEach, requestJson } from "../brain-http";
import type { Usage } from "../types";

const API_URL = "https://api.deepseek.com";

const modelItem = z.object({
  id: z.string().min(1),
  object: z.literal("model"),
  name: z.string().nullish(),
  context_window: z.number().int().positive().nullish(),
  input_modalities: z.array(z.string()).nullish(),
  output_modalities: z.array(z.string()).nullish(),
});
const modelList = z.object({ object: z.literal("list"), data: z.array(z.unknown()) });

const readModel = (item: unknown): BrainModel | null => {
  const parsed = modelItem.safeParse(item);
  if (!parsed.success) return null;
  const { id, name, context_window, input_modalities, output_modalities } = parsed.data;
  // Text-only models. If the list declares modalities, require text input and output. Keep models
  // with no modality declaration.
  if (input_modalities && !input_modalities.includes("text")) return null;
  if (output_modalities && !output_modalities.includes("text")) return null;
  return { id, label: name && name.trim() !== "" ? name : id, ...(context_window ? { contextTokens: context_window } : {}) };
};

/**
 * End the prompt by requesting the output format. `json_object` requires the text to ask for JSON
 * and has no schema.
 */
export const promptWithSchema = (prompt: string, schema: object): string =>
  `${prompt}\n\nReturn only a JSON object matching this JSON Schema:\n${JSON.stringify(schema)}`;

const chatBody = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })).min(1),
});
const count = z.number().int().nonnegative();
const chatUsage = z.object({
  usage: z.object({
    prompt_tokens: count,
    completion_tokens: count,
    prompt_cache_hit_tokens: count.nullish(),
    prompt_tokens_details: z.object({ cached_tokens: count.nullish(), prompt_cache_hit_tokens: count.nullish() }).nullish(),
  }),
});

/** O consumo de `/chat/completions`, com o acerto de cache onde a DeepSeek o puser. */
export function usageOf(body: unknown): Usage {
  const usage = chatUsage.safeParse(body).data?.usage;
  if (!usage) return {};
  const hit = usage.prompt_tokens_details?.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0;
  const cached = Math.min(hit, usage.prompt_tokens);
  return { inputTokens: usage.prompt_tokens - cached, cachedInputTokens: cached, outputTokens: usage.completion_tokens };
}

/** Read the error code from status and ignore provider text. */
const failureOf = (status: number): BrainFailure => brainFailureByStatus(status);
/**
 * For this request, 403 and 404 do not mean a bad key. The model came from the list that already
 * verified the key.
 */
const completionFailureOf = (status: number): BrainFailure => (status === 403 || status === 404 ? "unexpected_response" : failureOf(status));

const brain: Brain = {
  id: "deepseek",
  label: "DeepSeek",
  keyUrl: "https://platform.deepseek.com/api_keys",

  async listModels(apiKey, options) {
    const response = await requestJson(
      `${API_URL}/models`,
      { method: "GET", headers: { Authorization: `Bearer ${apiKey}` } },
      { fetch: options.fetch, timeoutMs: options.timeoutMs ?? LIST_TIMEOUT_MS },
    );
    if (!response.ok) return { ok: false, failure: response.status === null ? "unreachable" : failureOf(response.status), status: response.status };
    const list = modelList.safeParse(response.body);
    if (!list.success) return { ok: false, failure: "unexpected_response", status: response.status };
    const models = parseEach(list.data.data, readModel).sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, models };
  },

  async completeJson(apiKey, request, options) {
    const { model } = request;
    const response = await requestJson(
      `${API_URL}/chat/completions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: promptWithSchema(request.prompt, request.schema.strict) }],
          response_format: { type: "json_object" },
        }),
      },
      { fetch: options.fetch, timeoutMs: request.timeoutMs },
    );
    if (!response.ok) {
      const failure = response.status === null ? "unreachable" : completionFailureOf(response.status);
      return { ok: false, failure, status: response.status, model, usage: {} };
    }
    // A malformed 200 was still billed, so always return usage.
    const usage = usageOf(response.body);
    const text = chatBody.safeParse(response.body).data?.choices[0]?.message.content;
    if (typeof text !== "string" || text.trim() === "") return { ok: false, failure: "unexpected_response", status: response.status, model, usage };
    return { ok: true, text, model, usage };
  },

  chat(apiKey, request, options) {
    // Send `include_usage` because the provider documents it (see the file header). Usage comes in
    // the last chunk.
    return chatStream(`${API_URL}/chat/completions`, apiKey, request, {
      fetch: options.fetch,
      failureOf: completionFailureOf,
      includeUsage: true,
      usageOf,
      maxTokensField: "max_tokens",
    });
  },
};

export default brain;
