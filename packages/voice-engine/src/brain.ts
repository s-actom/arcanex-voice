// Type-only module also exported as `@deskvoice/voice-engine/brain`. The panel can import it
// without directory discovery, as with `./types`.
import type { ToolSpec, Usage } from "./types";

/** Text model pricing in US cents per million tokens. Fits `EnginePricing`. */
export interface BrainPrice {
  centsPerMillionInputTokens: number;
  centsPerMillionOutputTokens: number;
  centsPerMillionCachedInputTokens?: number;
  /** Price source: the pricing page URL or the API response URL that supplied it. */
  source: string;
  /** Date verified (YYYY-MM-DD). For an API list, use the day it was read. */
  checkedOn: string;
}

export interface BrainModel {
  /** O id que vai no pedido, exatamente como o provedor publica. */
  id: string;
  /** Display name for the panel. Use the ID if the provider publishes no name. */
  label: string;
  contextTokens?: number;
  /** Missing means the price is unknown. Use zero only when the provider publishes zero. */
  price?: BrainPrice;
}

/** The closed `KEY_CHECK_RESULTS` vocabulary excluding `not_needed` and `model_unavailable`. */
export type BrainFailure = "rejected" | "no_credit" | "region_unavailable" | "rate_limited" | "unreachable" | "provider_error" | "unexpected_response";

export type BrainModelsResult = { ok: true; models: BrainModel[] } | { ok: false; failure: BrainFailure; status: number | null };

export interface BrainJsonRequest {
  model: string;
  prompt: string;
  /** O formato pedido, nas duas formas que existem hoje em analysis.ts e outcome.ts. */
  schema: { name: string; strict: object; google: object };
  timeoutMs: number;
}

export type BrainJsonResult = { model: string; usage: Usage } & (
  | { ok: true; text: string }
  // `status` is the response's HTTP status. It is `null` if there was no response, such as a
  // timeout or network failure.
  | { ok: false; failure: BrainFailure; status: number | null }
);

export interface BrainListOptions {
  fetch?: typeof fetch;
  /** List request timeout. Defaults to 10 s. */
  timeoutMs?: number;
  /** Today's date (YYYY-MM-DD) from the caller's `Clock`, used to date prices read from the API. */
  today: string;
}

/** A tool requested by the model. `args` holds the exact text the model sent. */
export interface BrainToolCall {
  id: string;
  name: string;
  args: string;
  /** Opaque value. Return it as received. Only Gemini uses it today (reasoning signature). */
  providerState?: string;
}

/** Conversation message sent to the brain. `args` holds the exact text from the model's request. */
export interface BrainChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Em `tool`: a chamada que este resultado responde. */
  toolCallId?: string;
  /**
   * In `assistant`, the tools the model requested during this round as delivered by `toolCall`,
   * including `providerState`.
   */
  toolCalls?: BrainToolCall[];
}

export interface BrainChatRequest {
  model: string;
  messages: BrainChatMessage[];
  tools: ToolSpec[];
  /**
   * Timeout for the full request, from sending to the end of the text. A timeout produces
   * `error("unreachable", null)`.
   */
  timeoutMs: number;
  /**
   * Output cap in tokens, sent by each brain in its provider's field (`max_completion_tokens` for
   * OpenAI, `max_tokens` for DeepSeek, OpenRouter, and Anthropic, and
   * `generationConfig.maxOutputTokens` for Gemini). It bounds the worst-case cost: input +
   * `maxTokens` × price (pipeline design, section 3.3). The pipeline engine passes
   * `PIPELINE_BRAIN_MAX_TOKENS`. A response that reaches the cap ends with `done`.
   */
  maxTokens: number;
}

export interface BrainChatEvents {
  /** Response text in chunks as it arrives. */
  text(delta: string): void;
  /**
   * Emits the model's assembled tool call as soon as it closes, before the end of the request.
   * `args` is text for the executor to validate using zod (convention 16). `toolCall` can be
   * followed by `error`; the executor decides whether to use a tool from a failed turn.
   */
  toolCall(call: BrainToolCall): void;
  /**
   * Usage for the request. Every sent request emits exactly one event before `done` or `error`, or
   * after `cancel`. `estimated: false` means the provider reported it. `true` means an estimate
   * when reporting is missing because of truncation, timeout, cancellation, or provider behavior.
   * Following Jev, estimate one token per UTF-8 byte in sent `messages` and `tools`, and received
   * text and `args`. An HTTP failure response (non-2xx) is a refusal and yields `{}` and `false`,
   * as in Jev. A request that never went out, such as when the connection was refused, has no
   * `usage`. When usage is `{}` with `false`, cost is zero only if the request ends with `error`
   * and a non-2xx status. With `done`, `cancel`, or `error` with 200 or `null`, `{}` means
   * unmeasured cost, for example when Anthropic reports unpriced cache writes. Cost aggregation
   * reads both `usage` and the terminal result.
   */
  usage(usage: Usage, estimated: boolean): void;
  /** Text has ended. Never follows `error` or `cancel`. */
  done(): void;
  /**
   * Terminal failure from the closed vocabulary. `status` is HTTP status or `null` when the request
   * got no response, such as a timeout or network failure.
   */
  error(failure: BrainFailure, status: number | null): void;
}

export interface BrainChat {
  on<K extends keyof BrainChatEvents>(event: K, handler: BrainChatEvents[K]): void;
  /**
   * Cancellation aborts the in-flight request. No more `text` or `toolCall` events follow, only
   * estimated `usage`.
   */
  cancel(): void;
}

/**
 * Text provider. The voice engine handles real-time audio, and the brain uses its own key.
 * `loadBrains` discovers it in `brains/`, so a new brain only needs a new file there.
 */
export interface Brain {
  id: string;
  label: string;
  /** Link in the credential screen for obtaining a key. */
  keyUrl: string;
  /** Lists text models the key can access. The panel calls this to verify the key. */
  listModels(apiKey: string, options: BrainListOptions): Promise<BrainModelsResult>;
  /** Request for JSON output. Does not throw or log the key or provider body. */
  completeJson(apiKey: string, request: BrainJsonRequest, options: { fetch?: typeof fetch }): Promise<BrainJsonResult>;
  /**
   * Streaming conversation with tools (R5, slices 2, 2b, and 2c). `chat` is optional. Brains
   * without it are valid but do not appear in the pipeline list. Does not throw or log the key or
   * body.
   */
  chat?(apiKey: string, request: BrainChatRequest, options: { fetch?: typeof fetch }): BrainChat;
}
