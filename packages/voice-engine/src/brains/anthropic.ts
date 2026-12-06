/**
 * Anthropic brain: lists text models available to the key, requests JSON output, and streams
 * conversations with tools (`chat`, R5 slice 2b).
 *
 * Official documentation consulted on 2026-11-16 (docs.anthropic.com redirects to platform.claude.com):
 * - https://platform.claude.com/docs/en/api/models-list: `GET /v1/models` with `anthropic-version`.
 *   `limit` is 1 to 1000 and defaults to 20. Use `after_id` for the next page. Response includes
 *   `data[]`, `has_more`, `first_id`, and `last_id`. Items have `type: "model"`, `id`, `display_name`,
 *   nullable `max_input_tokens`, `lifecycle`, and nullable `capabilities` with
 *   `structured_outputs.supported`. The unfiltered response includes `active` and `deprecated`.
 *   `retired` models are included only when requested.
 * - https://platform.claude.com/docs/en/build-with-claude/structured-outputs: stable without a beta
 *   header. `POST /v1/messages` with `output_config.format = { type: "json_schema", schema }`.
 *   JSON returns as text in a `type: "text"` block of `content[]`. The schema rejects `minimum`,
 *   `maximum`, `minLength`, `maxLength`, and list limits other than `minItems` 0 or 1. Every object
 *   needs `additionalProperties: false`. Unsupported schema features return 400.
 * - https://platform.claude.com/docs/en/build-with-claude/prompt-caching: without `cache_control`,
 *   the Messages API does not write cache. `usage` contains `input_tokens`, `cache_read_input_tokens`,
 *   `cache_creation_input_tokens`, and `output_tokens`. Add the first three for total input.
 * - https://platform.claude.com/docs/en/api/errors: 401 `authentication_error`, 402 `billing_error`,
 *   403 `permission_error`, 404 `not_found_error`, 429 `rate_limit_error` (also tier spending limit),
 *   500 `api_error`, 504 `timeout_error`, and 529 `overloaded_error`. An organization spend cap
 *   returns 400 and only the message identifies it, so it remains `unexpected_response`. An empty
 *   account balance also returns 400 `invalid_request_error`. This is the only message we match,
 *   mapping it to `no_credit`.
 * - https://platform.claude.com/docs/en/about-claude/pricing: "Model pricing" table.
 * - https://platform.claude.com/docs/en/build-with-claude/streaming (2026-11-17 for `chat`):
 *   `message_start` with the `Message` and its `usage`. The indexed blocks use `content_block_start`,
 *   `content_block_delta`, and `content_block_stop`, followed by "One or more `message_delta` events"
 *   and "A final `message_stop` event". "The token counts shown in the `usage` field of the
 *   `message_delta` event are *cumulative*". The server-tool example has `input_tokens` in
 *   `message_delta`, and the reasoning example shows `message_delta` without `usage`. `ping` can
 *   arrive at any time. Midstream errors use `event: error` with
 *   `{"type": "error", "error": {"type": "overloaded_error", ...}}`. `tool_use` uses `input_json_delta`
 *   with `partial_json`. Reasoning uses `thinking_delta` and `signature_delta`. `redacted_thinking`
 *   arrives in full at `content_block_start`. Ignore unknown event types.
 * - https://platform.claude.com/docs/en/api/messages (2026-11-17): `system` is text or blocks outside
 *   `messages`. "Consecutive `user` or `assistant` turns in your request will be combined into a
 *   single turn". `tool_use` has `id`, `name`, and object `input`. `tool_result` has `tool_use_id`
 *   and `content`. Tool definitions have `name`, `description`, and `input_schema`. `max_tokens`
 *   is required.
 * - https://platform.claude.com/docs/en/about-claude/models/overview: model IDs.
 *
 * The design allowed structured output or a single tool with `input_schema`. This uses structured
 * output, documented as stable on the date above. Newer models (Opus 5.5, Sonnet 5.5, and Fable 5.1
 * and 5.2) return 400 for forced tools (`tool_choice`).
 *
 * The version header follows the examples from that date (`2026-10-21`) rather than the design's
 * older reference. Exclude models that declare structured output unsupported, since requests would
 * return 400.
 *
 * The initial review made no authenticated live requests. It left open the status for a key without
 * prepaid credit (documentation says 402 without an example body), whether models with null
 * `capabilities` accept structured output, and the response size with adaptive reasoning enabled.
 * `MAX_TOKENS` covers reasoning and JSON. A truncated result returns `unexpected_response` with usage.
 */
import { z } from "zod";
import type { Brain, BrainChatMessage, BrainChatRequest, BrainFailure, BrainModel, BrainPrice } from "../brain";
import { type ChatFormat, type ChatStep, LIST_TIMEOUT_MS, brainFailureByStatus, chatTransport, parseEach, requestJson, utf8Bytes } from "../brain-http";
import type { Usage } from "../types";

const API_URL = "https://api.anthropic.com/v1";
const ANTHROPIC_VERSION = "2026-10-21";
const PRICING_SOURCE = "https://platform.claude.com/docs/en/about-claude/pricing";
const PRICING_CHECKED_ON = "2026-11-16";
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;
/** Output cap includes reasoning. The analysis JSON is small. */
const MAX_TOKENS = 16_000;

const price = (input: number, cachedInput: number, output: number): BrainPrice => ({
  centsPerMillionInputTokens: input,
  centsPerMillionOutputTokens: output,
  centsPerMillionCachedInputTokens: cachedInput,
  source: PRICING_SOURCE,
  checkedOn: PRICING_CHECKED_ON,
});

/**
 * Prices by model in cents per million tokens for input, cache reads, and output. Read from "Model
 * pricing" on 2026-11-16. This table does not determine the model list. Models listed by the API
 * without an entry here appear without a price. All models have a cache-write price that
 * `BrainPrice` cannot represent. This request omits `cache_control`, so the Messages API should not
 * write cache. If the response reports cache writes, return empty usage and let the caller mark the
 * cost unknown (`usageOf`). The table intentionally omits Claude Haiku 5.5, which changes price
 * past 100,000 input tokens, and retired API models Opus 4.1, Opus 4, and Sonnet 4.
 * `inference_geo: "us"` would cost 1.1 times this amount. Requests omit the field and use the
 * listed price.
 */
const PRICES = new Map<string, BrainPrice>([
  ["claude-fable-5-2", price(800, 20, 4000)],
  ["claude-mythos-5-2", price(800, 20, 4000)],
  ["claude-fable-5-1", price(1000, 25, 5000)],
  ["claude-mythos-5-1", price(1000, 25, 5000)],
  ["claude-fable-5", price(1000, 100, 5000)],
  ["claude-mythos-5", price(1000, 100, 5000)],
  ["claude-opus-5-5", price(400, 20, 2000)],
  ["claude-opus-5", price(500, 50, 2500)],
  ["claude-opus-4-8", price(500, 50, 2500)],
  ["claude-opus-4-7", price(500, 50, 2500)],
  ["claude-opus-4-6", price(500, 50, 2500)],
  ["claude-opus-4-5-20251101", price(500, 50, 2500)],
  ["claude-sonnet-5-5", price(200, 10, 1000)],
  ["claude-sonnet-5", price(200, 20, 1000)],
  ["claude-sonnet-4-6", price(300, 30, 1500)],
  ["claude-sonnet-4-5-20250929", price(300, 30, 1500)],
  ["claude-haiku-4-5-20251001", price(100, 10, 500)],
]);

/** Table price for an exact model ID. */
export const priceOf = (id: string): BrainPrice | undefined => PRICES.get(id);

const modelItem = z.object({
  type: z.literal("model"),
  id: z.string().min(1),
  display_name: z.string().nullish(),
  max_input_tokens: z.number().int().positive().nullish(),
  lifecycle: z.string().nullish(),
  capabilities: z.object({ structured_outputs: z.object({ supported: z.boolean() }).nullish() }).nullish(),
});
const modelPage = z.object({ data: z.array(z.unknown()), has_more: z.boolean().nullish(), last_id: z.string().nullish() });
const withId = z.object({ id: z.string() });

const readModel = (item: unknown): BrainModel | null => {
  const parsed = modelItem.safeParse(item);
  if (!parsed.success) return null;
  const { id, display_name, max_input_tokens, lifecycle, capabilities } = parsed.data;
  // Anthropic models support text conversation. Exclude retired models and models that declare no
  // structured output support. Keep models without a declaration (`capabilities` is null).
  if (lifecycle === "retired" || capabilities?.structured_outputs?.supported === false) return null;
  const known = priceOf(id);
  return {
    id,
    label: display_name && display_name.trim() !== "" ? display_name : id,
    ...(max_input_tokens ? { contextTokens: max_input_tokens } : {}),
    ...(known ? { price: known } : {}),
  };
};

/**
 * JSON Schema keywords that cause a 400 for structured output. Apply those limits during zod
 * parsing.
 */
const UNSUPPORTED = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "maxItems"]);

/**
 * Strict schema with unsupported Anthropic constraints removed. Keep `minItems` only if it is 0 or
 * 1.
 */
export function anthropicSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(anthropicSchema);
  if (typeof schema !== "object" || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED.has(key)) continue;
    if (key === "minItems" && value !== 0 && value !== 1) continue;
    // `properties` maps names to schemas. Keep the names, even a field named `maximum`, and clean
    // their values only.
    out[key] =
      key === "properties" && typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).map(([name, property]) => [name, anthropicSchema(property)]))
        : anthropicSchema(value);
  }
  return out;
}

const messageBody = z.object({
  content: z.array(z.object({ type: z.string(), text: z.string().nullish() })),
  stop_reason: z.string().nullish(),
});
const messageUsage = z.object({
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cache_read_input_tokens: z.number().int().nonnegative().nullish(),
    cache_creation_input_tokens: z.number().int().nonnegative().nullish(),
  }),
});

/**
 * Usage for `/v1/messages`. Cache writes have a separate price unsupported by `BrainPrice`. If
 * reported, return empty usage so the cost is unknown and never understated.
 */
export function usageOf(body: unknown): Usage {
  const usage = messageUsage.safeParse(body).data?.usage;
  if (!usage || (usage.cache_creation_input_tokens ?? 0) > 0) return {};
  return { inputTokens: usage.input_tokens, cachedInputTokens: usage.cache_read_input_tokens ?? 0, outputTokens: usage.output_tokens };
}

const providerError = z.object({ error: z.object({ type: z.string().nullish(), message: z.string().nullish() }) });

// Observed on 01/12/2026 with no account balance: the API returned 400 `invalid_request_error` with
// "Your credit balance is too low to access the Anthropic API", rather than the documented 402
// `billing_error`. Search for only that phrase. The response text is neither stored nor forwarded.
const NO_CREDIT_TEXT = /credit balance is too low/i;

/** Error code from the error type. Read `error.message` only to match the low-balance phrase. */
const failureOf = (status: number, body: unknown): BrainFailure => {
  const error = providerError.safeParse(body).data?.error;
  if (error?.type === "billing_error") return "no_credit";
  if (status === 400 && error?.type === "invalid_request_error" && NO_CREDIT_TEXT.test(error.message ?? "")) return "no_credit";
  return brainFailureByStatus(status);
};

/**
 * For this request, 403 and 404 do not mean a bad key. The model came from the list that already
 * verified the key.
 */
const completionFailureOf = (status: number, body: unknown): BrainFailure =>
  status === 403 || status === 404 ? "unexpected_response" : failureOf(status, body);

const headersOf = (apiKey: string) => ({ "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION });

// Streaming conversation (R5, slice 2b): `POST /v1/messages` with `stream: true`. `chatTransport`
// supplies the common transport. This section handles the Messages API format.

// The turn's `maxTokens` is required and becomes `max_tokens` in the API. The pipeline engine
// passes `PIPELINE_BRAIN_MAX_TOKENS`, whereas `completeJson` uses 16 000. A turn that reaches the
// cap ends normally with `done` and reported usage, like `finish_reason: "length"` in
// `/chat/completions`.

type WireBlock = Record<string, unknown>;
type WireMessage = { role: "user" | "assistant"; content: string | WireBlock[] };

/**
 * Parses earlier `args` back into an object. A non-object JSON value is a caller error and returns
 * `null`.
 */
const inputOf = (args: string): Record<string, unknown> | null => {
  let value: unknown;
  try {
    value = JSON.parse(args);
  } catch {
    return null;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
};

/**
 * Messages API shape. Put `system` messages first, together and in order. `assistant` tools become
 * `tool_use` blocks. Each `tool` result becomes a `tool_result` in a `user` message. Group
 * consecutive results in that message. Return `null` when any `args` value is not a JSON object.
 */
export function anthropicMessages(messages: BrainChatMessage[]): { system: string[]; messages: WireMessage[] } | null {
  const system: string[] = [];
  const out: WireMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      system.push(message.content);
      continue;
    }
    if (message.role === "tool") {
      const block = { type: "tool_result", tool_use_id: message.toolCallId ?? "", content: message.content };
      const last = out.at(-1);
      // Append a consecutive `tool` result after existing results in the same `user` message.
      if (last?.role === "user" && Array.isArray(last.content) && last.content.every((item) => item.type === "tool_result")) {
        last.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
      continue;
    }
    if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
      const blocks: WireBlock[] = message.content === "" ? [] : [{ type: "text", text: message.content }];
      for (const call of message.toolCalls) {
        const input = inputOf(call.args);
        if (input === null) return null;
        blocks.push({ type: "tool_use", id: call.id, name: call.name, input });
      }
      out.push({ role: "assistant", content: blocks });
      continue;
    }
    out.push({ role: message.role, content: message.content });
  }
  return { system, messages: out };
}

// Intentionally tolerant of new fields and events, as required by the streaming documentation.
const sseEvent = z.object({ type: z.string() });
const startEvent = z.object({ message: z.object({ usage: z.record(z.string(), z.unknown()).nullish() }) });
const blockStart = z.object({
  index: z.number().int().nonnegative(),
  content_block: z.object({ type: z.string(), id: z.string().nullish(), name: z.string().nullish(), data: z.string().nullish() }),
});
const blockDelta = z.object({
  index: z.number().int().nonnegative(),
  delta: z.object({ type: z.string(), text: z.string().nullish(), partial_json: z.string().nullish(), thinking: z.string().nullish() }),
});
const blockStop = z.object({ index: z.number().int().nonnegative() });
const deltaEvent = z.object({ usage: z.record(z.string(), z.unknown()).nullish() });

/**
 * Map mid-stream SSE errors by type without reading `error.message`. They have no HTTP status of
 * their own, so use the established 200. `overloaded_error` maps to `rate_limited` (slice 2b
 * design). An HTTP 529 follows the general mapping to `provider_error`, as in `completeJson`.
 */
export const streamFailureOf = (type: string | null | undefined): BrainFailure => {
  if (type === "billing_error") return "no_credit";
  if (type === "overloaded_error" || type === "rate_limit_error") return "rate_limited";
  if (type === "authentication_error" || type === "permission_error") return "rejected";
  if (type === "api_error") return "provider_error";
  if (type === "timeout_error") return "unreachable";
  return "unexpected_response";
};
const streamError = z.object({ error: z.object({ type: z.string().nullish() }).nullish() });

const BAD: ChatStep = { failure: "unexpected_response" };

/** Anthropic Messages API format for the shared transport. */
function messagesFormat(apiKey: string, request: BrainChatRequest): ChatFormat {
  const wire = anthropicMessages(request.messages);
  const tools = request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
  const system = wire && wire.system.length > 0 ? wire.system.join("\n\n") : null;
  return {
    headers: headersOf(apiKey),
    // Omit `cache_control` so the API does not write cache and usage matches the price table.
    request:
      wire === null
        ? null
        : {
            body: {
              model: request.model,
              max_tokens: request.maxTokens,
              ...(system === null ? {} : { system }),
              messages: wire.messages,
              ...(tools.length > 0 ? { tools } : {}),
              stream: true,
            },
            // A estimativa da entrada: o que foi enviado em `system`, `messages` e `tools`, um token por byte.
            inputTokens:
              utf8Bytes(system ?? "") + utf8Bytes(JSON.stringify(wire.messages)) + (tools.length > 0 ? utf8Bytes(JSON.stringify(tools)) : 0),
          },
    failureOf: completionFailureOf,
    reader() {
      /** Open tool calls keyed by block `index`. Emit the complete tool on `content_block_stop`. */
      const calls = new Map<number, { id: string; name: string; args: string }>();
      /** O `usage` do `message_start`; o do `message_delta` (cumulativo) vale por cima, campo a campo. */
      let startUsage: Record<string, unknown> = {};

      return (data, sink) => {
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          return BAD;
        }
        const event = sseEvent.safeParse(json);
        if (!event.success) return BAD;
        switch (event.data.type) {
          case "message_start": {
            const start = startEvent.safeParse(json);
            if (!start.success) return BAD;
            startUsage = start.data.message.usage ?? {};
            return "more";
          }
          case "content_block_start": {
            const start = blockStart.safeParse(json);
            if (!start.success) return BAD;
            const block = start.data.content_block;
            if (block.type === "tool_use") {
              if (!block.id || !block.name) return BAD;
              calls.set(start.data.index, { id: block.id, name: block.name, args: "" });
            }
            // Hidden reasoning arrives here in full. It is billed as output and kept out of speech.
            if (block.type === "redacted_thinking") sink.output(utf8Bytes(block.data ?? ""));
            return "more";
          }
          case "content_block_delta": {
            const piece = blockDelta.safeParse(json);
            if (!piece.success) return BAD;
            const { delta } = piece.data;
            if (delta.type === "text_delta" && delta.text) {
              sink.output(utf8Bytes(delta.text));
              sink.text(delta.text);
            } else if (delta.type === "input_json_delta") {
              const call = calls.get(piece.data.index);
              // A tool fragment without an open block is outside the documented API format.
              if (!call) return BAD;
              call.args += delta.partial_json ?? "";
              sink.output(utf8Bytes(delta.partial_json ?? ""));
            } else if (delta.type === "thinking_delta") {
              sink.output(utf8Bytes(delta.thinking ?? ""));
            }
            return "more";
          }
          case "content_block_stop": {
            const stop = blockStop.safeParse(json);
            if (!stop.success) return BAD;
            const call = calls.get(stop.data.index);
            if (call) {
              calls.delete(stop.data.index);
              // Text exactly as received. A block without `input_json_delta` represents a tool with
              // no arguments.
              sink.toolCall({ id: call.id, name: call.name, args: call.args === "" ? "{}" : call.args });
            }
            return "more";
          }
          case "message_delta": {
            const delta = deltaEvent.safeParse(json);
            if (!delta.success) return BAD;
            const usage = delta.data.usage;
            if (usage) {
              const merged = { ...startUsage, ...usage };
              // Report declared usage only when input and output are both known. Use the last
              // output value without summing it.
              if (typeof merged.input_tokens === "number" && typeof merged.output_tokens === "number") sink.declare(usageOf({ usage: merged }));
            }
            return "more";
          }
          case "message_stop":
            // A tool left open at end of stream is outside the documented API format.
            return calls.size > 0 ? BAD : "end";
          case "error":
            return { failure: streamFailureOf(streamError.safeParse(json).data?.error?.type) };
          default:
            // `ping` e tipo novo: nada a fazer.
            return "more";
        }
      };
    },
  };
}

const brain: Brain = {
  id: "anthropic",
  label: "Anthropic",
  keyUrl: "https://platform.claude.com/settings/keys",

  async listModels(apiKey, options) {
    const timeoutMs = options.timeoutMs ?? LIST_TIMEOUT_MS;
    const items: unknown[] = [];
    const seen = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = `${API_URL}/models?limit=${PAGE_SIZE}${after === undefined ? "" : `&after_id=${encodeURIComponent(after)}`}`;
      const response = await requestJson(url, { method: "GET", headers: headersOf(apiKey) }, { fetch: options.fetch, timeoutMs });
      if (!response.ok) {
        return { ok: false, failure: response.status === null ? "unreachable" : failureOf(response.status, response.body), status: response.status };
      }
      const parsed = modelPage.safeParse(response.body);
      if (!parsed.success) return { ok: false, failure: "unexpected_response", status: response.status };
      // A page without a new ID means the server is repeating results. Stop as in OpenRouter.
      const fresh = parsed.data.data.filter((item) => {
        const id = withId.safeParse(item).data?.id;
        if (id === undefined || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      if (fresh.length === 0) break;
      items.push(...fresh);
      if (!parsed.data.has_more || !parsed.data.last_id) break;
      after = parsed.data.last_id;
    }
    const models = parseEach(items, readModel).sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, models };
  },

  async completeJson(apiKey, request, options) {
    const { model } = request;
    const response = await requestJson(
      `${API_URL}/messages`,
      {
        method: "POST",
        headers: headersOf(apiKey),
        body: JSON.stringify({
          model,
          max_tokens: MAX_TOKENS,
          messages: [{ role: "user", content: request.prompt }],
          output_config: { format: { type: "json_schema", schema: anthropicSchema(request.schema.strict) } },
        }),
      },
      { fetch: options.fetch, timeoutMs: request.timeoutMs },
    );
    if (!response.ok) {
      const failure = response.status === null ? "unreachable" : completionFailureOf(response.status, response.body);
      return { ok: false, failure, status: response.status, model, usage: {} };
    }
    // A malformed 200 was still billed, so always return usage.
    const usage = usageOf(response.body);
    const parsed = messageBody.safeParse(response.body).data;
    // Truncation by `max_tokens` or a `refusal` means the response text is not complete JSON.
    const finished = parsed?.stop_reason === "end_turn" || parsed?.stop_reason === "stop_sequence";
    const text = parsed?.content
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
    if (!finished || !text) return { ok: false, failure: "unexpected_response", status: response.status, model, usage };
    return { ok: true, text, model, usage };
  },

  chat(apiKey, request, options) {
    return chatTransport(`${API_URL}/messages`, request, messagesFormat(apiKey, request), { fetch: options.fetch });
  },
};

export default brain;
