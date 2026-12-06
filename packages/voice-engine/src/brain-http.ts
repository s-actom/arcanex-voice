import { z } from "zod";
import type { BrainChat, BrainChatEvents, BrainChatMessage, BrainChatRequest, BrainFailure, BrainJsonResult, BrainToolCall } from "./brain";
import type { ToolSpec, Usage } from "./types";

/** Timeout for listing models (R4 design, section 3.1). */
export const LIST_TIMEOUT_MS = 10_000;

/** Result of a request: the parsed body for 2xx or the status for any other response. */
export type BrainHttpResponse = { ok: true; status: number; body: unknown } | { ok: false; status: number | null; body: unknown };

/**
 * Makes a request with a timeout. It never throws. A missing response (timeout, DNS failure, or
 * refused connection) returns `status: null`. The body goes only to the caller for zod validation.
 * This function logs neither the body nor the key in the headers.
 */
export async function requestJson(
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
  options: { fetch?: typeof fetch; timeoutMs: number },
): Promise<BrainHttpResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    let response: Response;
    let text: string;
    try {
      response = await (options.fetch ?? fetch)(url, {
        method: init.method,
        headers: init.body === undefined ? init.headers : { "content-type": "application/json", ...init.headers },
        body: init.body,
        signal: controller.signal,
      });
      text = await response.text();
    } catch {
      // A timeout, DNS failure, or refused connection all mean the provider did not respond.
      return { ok: false, status: null, body: undefined };
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // A non-JSON response, such as a proxy error page, leaves the body empty.
      body = undefined;
    }
    return response.ok ? { ok: true, status: response.status, body } : { ok: false, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * General HTTP status mapping to brain errors. A 404 is an unexpected response here: listing does
 * not specify a model, and a request uses a model listed for the same key. It is not
 * `model_unavailable`.
 */
export function brainFailureByStatus(status: number | null): BrainFailure {
  if (status === null) return "unreachable";
  if (status === 401 || status === 403) return "rejected";
  if (status === 402) return "no_credit";
  if (status === 429) return "rate_limited";
  if (status === 408) return "unreachable";
  if (status >= 500) return "provider_error";
  return "unexpected_response";
}

/**
 * Parses list entries individually. Drop malformed entries so an unfamiliar provider item cannot
 * invalidate the entire list. Keep the first entry for a duplicate ID.
 */
export function parseEach<T extends { id: string }>(items: readonly unknown[], read: (item: unknown) => T | null): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const parsed = read(item);
    if (parsed === null || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

// `/chat/completions` in the OpenAI shape, which OpenRouter also uses. The body contains
// `choices[].message.content` and `usage` with `prompt_tokens`, `completion_tokens`, and
// `prompt_tokens_details.cached_tokens`.
const chatBody = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }) })).min(1),
});
const chatUsage = z.object({
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
    prompt_tokens_details: z.object({ cached_tokens: z.number().int().nonnegative().nullish() }).nullish(),
  }),
});

/** Usage for `/chat/completions`. Subtract cached input from total input to avoid charging it twice. */
export function chatUsageOf(body: unknown): Usage {
  const usage = chatUsage.safeParse(body).data?.usage;
  if (!usage) return {};
  const cached = Math.min(usage.prompt_tokens_details?.cached_tokens ?? 0, usage.prompt_tokens);
  return { inputTokens: usage.prompt_tokens - cached, cachedInputTokens: cached, outputTokens: usage.completion_tokens };
}

/**
 * Sends `POST /chat/completions` with a strict `json_schema` in the OpenAI format. Always returns
 * usage because a malformed 200 can still be billed. Returns only the requested content. The caller
 * parses it using the zod validation in `readClassifyText`.
 */
export async function chatCompletionJson(
  url: string,
  apiKey: string,
  request: { model: string; prompt: string; schema: { name: string; strict: object }; timeoutMs: number },
  options: { fetch?: typeof fetch; failureOf: (status: number, body: unknown) => BrainFailure },
): Promise<BrainJsonResult> {
  const { model } = request;
  const response = await requestJson(
    url,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: request.prompt }],
        response_format: { type: "json_schema", json_schema: { name: request.schema.name, strict: true, schema: request.schema.strict } },
      }),
    },
    { fetch: options.fetch, timeoutMs: request.timeoutMs },
  );
  if (!response.ok) {
    const failure = response.status === null ? "unreachable" : options.failureOf(response.status, response.body);
    return { ok: false, failure, status: response.status, model, usage: {} };
  }
  const usage = chatUsageOf(response.body);
  const text = chatBody.safeParse(response.body).data?.choices[0]?.message.content;
  if (typeof text !== "string" || text === "") return { ok: false, failure: "unexpected_response", status: response.status, model, usage };
  return { ok: true, text, model, usage };
}

// Streaming conversation (R5, slice 2, design docs/specs/2026-11-17-motor-de-voz-em-pipeline.md,
// 3.2).
//
// Two parts (slice 2b). The shared transport (`chatTransport`) handles timed `fetch` with
// `AbortController`, SSE, requests that never went out, unbilled HTTP refusals, one `usage` event,
// Jev-style estimation, and no thrown errors. Each API supplies a `ChatFormat` that builds the
// request body and parses each `data:` line into text, tools, reported usage, end, or failure.
//
// `/chat/completions` format (`chatStream`) used by OpenAI, OpenRouter, and DeepSeek: `POST` with
// `stream: true`, one SSE `data: {chunk}` event per line, ending with `data: [DONE]`. Each chunk
// carries `choices[0].delta.content` (text) and `choices[0].delta.tool_calls[]` (tool fragments
// grouped by `index`). The first chunk for a tool call contains `id` and `function.name`; later
// chunks add fragments of `function.arguments`. The last chunk before `[DONE]` contains `usage`.
// SSE ignores lines that do not start with `data:`, such as `: OPENROUTER PROCESSING`, `event:`,
// and blank lines. Each provider module cites that provider's documentation.

/** UTF-8 byte length used to estimate consumption at one token per byte, following Jev's rule. */
export const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * The connection never opened, so there was no request or usage. These are the `cause` codes from
 * Node `fetch` (undici). Any other failure before the response counts as having sent the request.
 */
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
const codeOf = (error: unknown): unknown => {
  if (typeof error !== "object" || error === null) return undefined;
  const { code, cause } = error as { code?: unknown; cause?: unknown };
  return code ?? (typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined);
};
const wasNotSent = (error: unknown): boolean => {
  const code = codeOf(error);
  return typeof code === "string" && NOT_SENT.has(code);
};

/** Destination for parsed events. After completion or `cancel`, no more text or tool events go out. */
export interface ChatSink {
  text(delta: string): void;
  toolCall(call: BrainToolCall): void;
  /** Received bytes that count toward estimated output: text, `args`, and reasoning. */
  output(bytes: number): void;
  /**
   * Usage reported by the provider. Keep the last value. On completion without a report, use
   * estimated usage.
   */
  declare(usage: Usage): void;
}

/**
 * Result of parsing `data:`: keep reading, finish normally, or report a failure from the closed
 * vocabulary. Its status is the 200 response status.
 */
export type ChatStep = "more" | "end" | { failure: BrainFailure };

/** O formato de uma API de conversa: o pedido e a leitura de cada `data:`. */
export interface ChatFormat {
  /** Provider headers including the key. Transport adds `content-type` and `accept`. */
  headers: Record<string, string>;
  /**
   * Request body and estimated input at one token per byte sent. `null` means a malformed request
   * from the caller and returns `error("unexpected_response", null)` without sending or emitting
   * `usage`.
   */
  request: { body: unknown; inputTokens: number } | null;
  /** Rejection for a non-2xx status, as in this brain's `completeJson`. */
  failureOf: (status: number, body: unknown) => BrainFailure;
  /** New reader per response. Keeps parsing state for tool fragments and usage. */
  reader(): (data: string, sink: ChatSink) => ChatStep;
}

const wireMessage = (message: BrainChatMessage): Record<string, unknown> => {
  if (message.role === "tool") return { role: "tool", content: message.content, tool_call_id: message.toolCallId ?? "" };
  if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: message.content === "" ? null : message.content,
      tool_calls: message.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.args } })),
    };
  }
  return { role: message.role, content: message.content };
};

const wireTool = (tool: ToolSpec): Record<string, unknown> => ({
  type: "function",
  function: { name: tool.name, description: tool.description, parameters: tool.parameters },
});

// Intentionally allows new provider fields to keep the conversation running. A response chunk that
// fails the remaining shape checks is malformed.
const toolDelta = z.object({
  index: z.number().int().nonnegative(),
  id: z.string().nullish(),
  function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
});
const streamChunk = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            // Reasoning (DeepSeek `reasoning_content`, OpenRouter `reasoning`) is billed as output.
            // Include it only in the estimate, since it is not speech.
            reasoning_content: z.string().nullish(),
            reasoning: z.string().nullish(),
            tool_calls: z.array(toolDelta).nullish(),
          })
          .nullish(),
        finish_reason: z.string().nullish(),
      }),
    )
    .nullish(),
  usage: z.unknown().optional(),
  // Error after a 200 response was sent, as documented by OpenRouter. Appears at the top level of
  // the chunk.
  error: z.unknown().optional(),
});

export interface ChatStreamOptions {
  fetch?: typeof fetch;
  /** Rejection for a non-2xx status, as in this brain's `completeJson`. */
  failureOf: (status: number, body: unknown) => BrainFailure;
  /** Send `stream_options.include_usage` only where provider documentation lists support. */
  includeUsage: boolean;
  /** Usage from a chunk with `usage`, parsed by the brain itself. */
  usageOf: (chunk: unknown) => Usage;
  /**
   * Provider field for `BrainChatRequest.maxTokens`: OpenAI uses `max_completion_tokens`, where
   * `max_tokens` is deprecated. DeepSeek and OpenRouter use `max_tokens`.
   */
  maxTokensField: "max_completion_tokens" | "max_tokens";
}

const BAD: ChatStep = { failure: "unexpected_response" };

/** O formato `/chat/completions`, na forma da OpenAI. */
function completionsFormat(apiKey: string, request: BrainChatRequest, options: ChatStreamOptions): ChatFormat {
  const messages = request.messages.map(wireMessage);
  const tools = request.tools.map(wireTool);
  const body = {
    model: request.model,
    messages,
    // Some providers reject an empty tool list. Omit the field when there are no tools.
    ...(tools.length > 0 ? { tools } : {}),
    // Output cap. Without it, the request has no worst-case limit (pipeline design, section 3.3).
    [options.maxTokensField]: request.maxTokens,
    stream: true,
    ...(options.includeUsage ? { stream_options: { include_usage: true } } : {}),
  };
  // A estimativa da entrada: o que foi enviado em `messages` e `tools`, um token por byte.
  const inputTokens = utf8Bytes(JSON.stringify(messages)) + (tools.length > 0 ? utf8Bytes(JSON.stringify(tools)) : 0);

  return {
    headers: { Authorization: `Bearer ${apiKey}` },
    request: { body, inputTokens },
    failureOf: options.failureOf,
    reader() {
      const calls = new Map<number, { id: string; name: string; args: string }>();
      let callsSent = false;

      /**
       * Emit the assembled tools once, in `index` order. Return false when any tool call lacks an
       * ID or name.
       */
      const sendCalls = (sink: ChatSink): boolean => {
        if (callsSent) return true;
        callsSent = true;
        const ordered = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
        if (ordered.some((call) => call.id === "" || call.name === "")) return false;
        for (const call of ordered) sink.toolCall({ id: call.id, name: call.name, args: call.args });
        return true;
      };

      return (data, sink) => {
        // `[DONE]` closes tool calls that have not yet been emitted.
        if (data === "[DONE]") return sendCalls(sink) ? "end" : BAD;
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          return BAD;
        }
        const chunk = streamChunk.safeParse(json);
        if (!chunk.success || (chunk.data.error !== undefined && chunk.data.error !== null)) return BAD;
        if (typeof chunk.data.usage === "object" && chunk.data.usage !== null) {
          const usage = options.usageOf(json);
          if (usage.outputTokens !== undefined) sink.declare(usage);
        }
        for (const choice of chunk.data.choices ?? []) {
          if (choice.finish_reason === "error") return BAD;
          const delta = choice.delta;
          sink.output(utf8Bytes(delta?.reasoning_content ?? "") + utf8Bytes(delta?.reasoning ?? ""));
          if (delta?.content) {
            sink.output(utf8Bytes(delta.content));
            sink.text(delta.content);
          }
          for (const piece of delta?.tool_calls ?? []) {
            const call = calls.get(piece.index) ?? { id: "", name: "", args: "" };
            if (piece.id && call.id === "") call.id = piece.id;
            if (piece.function?.name && call.name === "") call.name = piece.function.name;
            if (piece.function?.arguments) {
              call.args += piece.function.arguments;
              sink.output(utf8Bytes(piece.function.arguments));
            }
            // A tool fragment after a declared end is outside the documented format.
            if (callsSent) return BAD;
            calls.set(piece.index, call);
          }
          // End of the choice closes its tools so the executor need not wait for `[DONE]`.
          if (choice.finish_reason && !sendCalls(sink)) return BAD;
        }
        return "more";
      };
    },
  };
}

/**
 * Streaming chat in `/chat/completions` format. Does not throw. Failures return
 * `error(failure, status)`. See `chatTransport`.
 */
export function chatStream(url: string, apiKey: string, request: BrainChatRequest, options: ChatStreamOptions): BrainChat {
  return chatTransport(url, request, completionsFormat(apiKey, request, options), { fetch: options.fetch });
}

type Handlers = { [K in keyof BrainChatEvents]: BrainChatEvents[K][] };

/**
 * Streaming chat transport shared by all formats. Does not throw. Failures become
 * `error(failure, status)`. Never log the key or provider body. Start the request on the next turn
 * so listeners attached immediately after `chat` receive every event. If `cancel` runs first, there
 * is no request or usage. See `BrainChatEvents` for the usage rule.
 */
export function chatTransport(url: string, request: BrainChatRequest, format: ChatFormat, options: { fetch?: typeof fetch }): BrainChat {
  const handlers: Handlers = { text: [], toolCall: [], usage: [], done: [], error: [] };
  const emit = <K extends keyof BrainChatEvents>(event: K, ...args: Parameters<BrainChatEvents[K]>): void => {
    for (const handler of handlers[event]) {
      try {
        (handler as (...values: unknown[]) => void)(...args);
      } catch {
        // Listener failures belong to the listener. They neither stop the request nor count as
        // provider failures.
      }
    }
  };

  const inputTokens = format.request?.inputTokens ?? 0;
  let outputBytes = 0;
  const estimate = (): Usage => ({ inputTokens, outputTokens: outputBytes });

  const controller = new AbortController();
  let finished = false;
  let cancelled = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, request.timeoutMs);

  /** Finish once, emitting usage if the request went out, then the end event. */
  const finish = (usage: Usage | null, estimated: boolean, end: () => void): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (usage !== null) emit("usage", usage, estimated);
    end();
  };
  /** If a sent request fails before usage is read, report an estimate. */
  const fail = (failure: BrainFailure, status: number | null): void => finish(estimate(), true, () => emit("error", failure, status));
  /** When reading stops, a timeout is `unreachable`. Cancellation has already closed the request. */
  const stopped = (status: number): void => {
    if (cancelled || finished) return;
    fail(timedOut ? "unreachable" : "unexpected_response", timedOut ? null : status);
  };

  let sent = false;
  const run = async (): Promise<void> => {
    if (finished) return;
    // Malformed request from the caller. Nothing was sent or billed.
    if (format.request === null) return finish(null, false, () => emit("error", "unexpected_response", null));
    sent = true;
    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(url, {
        method: "POST",
        headers: { ...format.headers, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(format.request.body),
        signal: controller.signal,
      });
    } catch (error) {
      if (cancelled || finished) return;
      if (timedOut) return fail("unreachable", null);
      // The connection never opened. Nothing was sent or billed.
      if (wasNotSent(error)) return finish(null, false, () => emit("error", "unreachable", null));
      return fail("unreachable", null);
    }

    if (!response.ok) {
      let errorBody: unknown;
      try {
        errorBody = JSON.parse(await response.text());
      } catch {
        errorBody = undefined;
      }
      if (cancelled || finished) return;
      if (timedOut) return fail("unreachable", null);
      // A refused request (non-2xx) has no cost, as in Jev (`deciders/jev.ts`).
      const { status } = response;
      return finish({}, false, () => emit("error", format.failureOf(status, errorBody), status));
    }

    const { status } = response;
    if (!response.body) return fail("unexpected_response", status);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let declared: Usage | null = null;
    const sink: ChatSink = {
      text(delta) {
        if (!finished) emit("text", delta);
      },
      toolCall(call) {
        if (!finished) emit("toolCall", call);
      },
      output(bytes) {
        outputBytes += bytes;
      },
      declare(usage) {
        declared = usage;
      },
    };
    const read = format.reader();

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (finished) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          if (!line.startsWith("data:")) continue;
          const result = read(line.slice(5).trim(), sink);
          if (finished) return;
          if (result === "more") continue;
          void reader.cancel().catch(() => undefined);
          if (result !== "end") return fail(result.failure, status);
          const usage: Usage | null = declared;
          return finish(usage ?? estimate(), usage === null, () => emit("done"));
        }
      }
    } catch {
      return stopped(status);
    }
    // The body ended before the format's end signal, so the stream was truncated.
    return stopped(status);
  };

  // Send on the next turn so listeners added immediately after `chat` see even an immediate `fetch`
  // failure.
  void Promise.resolve()
    .then(run)
    .catch(() => {
      if (!finished && !cancelled) fail("unexpected_response", null);
    });

  return {
    on(event, handler) {
      handlers[event].push(handler);
    },
    cancel() {
      if (finished) return;
      cancelled = true;
      finished = true;
      clearTimeout(timer);
      controller.abort();
      // Cancellation before sending leaves no request and no usage.
      if (!sent) return;
      // Emit estimated usage after `cancel` returns. No other events arrive in between.
      const usage = estimate();
      queueMicrotask(() => emit("usage", usage, true));
    },
  };
}
