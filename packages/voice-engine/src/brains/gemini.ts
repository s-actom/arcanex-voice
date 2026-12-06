/**
 * Gemini (Google) brain: lists text models available to the key, requests JSON output, and streams
 * conversations with tools (`chat`, R5 slice 2c).
 *
 * Official documentation consulted on 2026-11-16 (ai.google.dev redirects to aistudio.google.com):
 * - https://aistudio.google.com/api-reference/models/list-models: `GET /v1beta/models`. `pageSize`
 *   defaults to 50 and has a maximum of 1000. Use `pageToken` for the next page. Response includes
 *   `models[]` and `nextPageToken`, which is absent on the last page.
 * - https://aistudio.google.com/api-reference/models: a `Model` has `name` in `models/{id}` form,
 *   `displayName`, `inputTokenLimit`, and `supportedGenerationMethods`, including `generateContent`.
 * - https://aistudio.google.com/api-reference/generate-content: `POST /v1beta/models/{model}:generateContent`.
 *   Text is `candidates[].content.parts[].text`. `usageMetadata.promptTokenCount` includes
 *   `cachedContentTokenCount`. Output includes `candidatesTokenCount` and `thoughtsTokenCount`, with
 *   thinking billed as output.
 * - https://aistudio.google.com/docs/api-key: create a key at aistudio.google.com/apikey. The REST
 *   example sends it in the `x-goog-api-key` header.
 * - https://aistudio.google.com/docs/api-errors: 401 missing, invalid, or expired key, 402 prepaid
 *   credit exhausted, 403 permission, 404 unknown model, 429 rate limit, 5xx Google-side errors.
 * - https://aistudio.google.com/docs/pricing: paid "Standard" rates.
 *
 * Send the key only in `x-goog-api-key`. The list example uses `?key=`, which would expose it in
 * proxy logs. The nonsecret `pageToken` goes in the URL.
 *
 * The request uses `responseMimeType` and `responseSchema` with the `google` variants from
 * `analysis.ts` and `outcome.ts`, like `gemini-live.ts`. The structured output page on the date above
 * describes the newer `/v1beta/interactions` API. The `generateContent` reference still documents
 * `generationConfig`.
 *
 * Streaming `chat` sources consulted on 2026-11-17:
 * - https://aistudio.google.com/docs/text-generation.md?generate-content=true: REST streaming uses
 *   `POST .../v1beta/models/{model}:streamGenerateContent?alt=sse` with `x-goog-api-key`. Each chunk
 *   is a `GenerateContentResponse` with `candidates[0].content.parts[]` and `usageMetadata`. It does
 *   not describe midstream errors.
 * - https://aistudio.google.com/api-reference/generate-content: `streamGenerateContent`,
 *   `systemInstruction`, parts with `text`, `thought`, `thoughtSignature`, `functionCall { id, name, args }`,
 *   and `functionResponse { id, name, response }` with `response` "in JSON object format".
 *   `FunctionDeclaration.parametersJsonSchema` describes "the parameters to the function in JSON
 *   Schema format" and is exclusive with `parameters`, the OpenAPI `Schema`. Put `ToolSpec` in
 *   `parametersJsonSchema` without converting it to the `google` form. Also documents `FinishReason`
 *   and `promptFeedback.blockReason`.
 * - https://aistudio.google.com/docs/thought-signatures.md?generate-content=true: first `functionCall`
 *   in each step of the current turn needs a signature or returns 400. Only the first parallel call
 *   carries one. Send it back "exactly as received" in the same part. Group parallel responses after
 *   the calls. The FAQ describes a placeholder signature. Streaming can carry a signature in an
 *   empty text part.
 * - https://aistudio.google.com/docs/function-calling.md?generate-content=true: "Gemini 3 now always
 *   returns a unique `id` with every `functionCall`". Return the `id` in `functionResponse` in a
 *   `role: "user"` message.
 *
 * The initial review made no authenticated live requests. It left the following unverified:
 * - Invalid-key status on the list route. Documentation says 401. The old API returned 400 with
 *   `API_KEY_INVALID`. Both mean rejected key, as in the voice engine.
 * - Whether implicit caching charges for reads only and whether `responseSchema` works across new
 *   models (Gemini 4).
 * - For `chat`, the shape of an SSE error (the reference omits it, so read only `error.code`),
 *   whether `usageMetadata` always arrives with `finishReason` (parsing stops there and would
 *   estimate usage if it arrives afterward), whether Gemini 2.5 accepts `parametersJsonSchema` and
 *   the placeholder signature, and whether streaming can separate a `functionCall` from its
 *   signature (the documentation only shows it for text).
 */
import { z } from "zod";
import type { Brain, BrainChatMessage, BrainChatRequest, BrainFailure, BrainModel, BrainPrice } from "../brain";
import { type ChatFormat, type ChatStep, LIST_TIMEOUT_MS, brainFailureByStatus, chatTransport, parseEach, requestJson, utf8Bytes } from "../brain-http";
import type { Usage } from "../types";

const API_URL = "https://generativelanguage.googleapis.com/v1beta";
const PRICING_SOURCE = "https://aistudio.google.com/docs/pricing";
const PRICING_CHECKED_ON = "2026-11-16";
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;

/**
 * Model families that advertise `generateContent` without returning text: speech (`-tts`), image,
 * and embedding. Requests to these models cannot return the required JSON.
 */
const NOT_TEXT = ["-tts", "image", "embedding"];

const price = (input: number, cachedInput: number, output: number): BrainPrice => ({
  centsPerMillionInputTokens: input,
  centsPerMillionOutputTokens: output,
  centsPerMillionCachedInputTokens: cachedInput,
  source: PRICING_SOURCE,
  checkedOn: PRICING_CHECKED_ON,
});

/**
 * Prices by model in cents per million tokens for text input, cache reads, and output including
 * reasoning. Read from the paid "Standard" tier on 2026-11-16. The table does not determine the
 * model list. It deliberately omits models whose price changes above 200,000 tokens
 * (`gemini-3.1-pro-preview`, `gemini-2.5-pro`) and models with scheduled changes: `gemini-4-carbon`
 * and `gemini-4-argon` on 2026-12-01, `gemini-3.8-flash`, `gemini-3.6-flash`, and
 * `gemini-robotics-er-2-preview` on 2027-01-01, and `gemini-2.5-flash`, billed as another model
 * from 2026-12-01. A price with an expiry date would silently start producing incorrect costs.
 */
const PRICES = new Map<string, BrainPrice>([
  ["gemini-4-hydrogen", price(150, 7.5, 750)],
  ["gemini-3.5-flash-lite", price(30, 3, 250)],
  ["gemini-3.1-flash-lite", price(25, 2.5, 150)],
  ["gemini-3-flash-preview", price(50, 5, 300)],
  ["gemini-2.5-flash-lite", price(10, 1, 40)],
]);

/** Table price for an exact model ID. */
export const priceOf = (id: string): BrainPrice | undefined => PRICES.get(id);

export const isTextModel = (id: string, methods: readonly string[]): boolean => {
  const lower = id.toLowerCase();
  return methods.includes("generateContent") && !NOT_TEXT.some((family) => lower.includes(family));
};

const modelItem = z.object({
  name: z.string().startsWith("models/").min("models/".length + 1),
  displayName: z.string().nullish(),
  inputTokenLimit: z.number().int().positive().nullish(),
  supportedGenerationMethods: z.array(z.string()),
});
const modelPage = z.object({ models: z.array(z.unknown()).nullish(), nextPageToken: z.string().nullish() });
const withName = z.object({ name: z.string() });

const readModel = (item: unknown): BrainModel | null => {
  const parsed = modelItem.safeParse(item);
  if (!parsed.success) return null;
  const { name, displayName, inputTokenLimit, supportedGenerationMethods } = parsed.data;
  // Use the name without the `models/` prefix as the request ID.
  const id = name.slice("models/".length);
  if (!isTextModel(id, supportedGenerationMethods)) return null;
  const known = priceOf(id);
  return {
    id,
    label: displayName && displayName.trim() !== "" ? displayName : id,
    ...(inputTokenLimit ? { contextTokens: inputTokenLimit } : {}),
    ...(known ? { price: known } : {}),
  };
};

const generateBody = z.object({
  candidates: z.array(z.object({ content: z.object({ parts: z.array(z.object({ text: z.string().nullish() })) }) })).min(1),
});
const generateUsage = z.object({
  usageMetadata: z.object({
    promptTokenCount: z.number().int().nonnegative(),
    cachedContentTokenCount: z.number().int().nonnegative().nullish(),
    candidatesTokenCount: z.number().int().nonnegative().nullish(),
    thoughtsTokenCount: z.number().int().nonnegative().nullish(),
  }),
});

/** `:generateContent` usage. Subtract cache reads from total input and bill reasoning as output. */
export function usageOf(body: unknown): Usage {
  const usage = generateUsage.safeParse(body).data?.usageMetadata;
  if (!usage) return {};
  const cached = Math.min(usage.cachedContentTokenCount ?? 0, usage.promptTokenCount);
  return {
    inputTokens: usage.promptTokenCount - cached,
    cachedInputTokens: cached,
    outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
  };
}

// The old API returned 400 for a rejected key and included `API_KEY_INVALID` in the details.
const errorDetails = z.object({ error: z.object({ details: z.array(z.unknown()) }) });
const invalidKeyDetail = z.object({ reason: z.literal("API_KEY_INVALID") });
const saysInvalidKey = (body: unknown): boolean =>
  errorDetails.safeParse(body).data?.error.details.some((detail) => invalidKeyDetail.safeParse(detail).success) ?? false;

/** Read the error code from status and reason. Never read `error.message`. */
const failureOf = (status: number, body: unknown): BrainFailure => (status === 400 && saysInvalidKey(body) ? "rejected" : brainFailureByStatus(status));

/**
 * For this request, 403 and 404 do not mean a bad key. The model came from the list that already
 * verified the key.
 */
const completionFailureOf = (status: number, body: unknown): BrainFailure =>
  status === 403 || status === 404 ? "unexpected_response" : failureOf(status, body);

// Streaming conversation (R5, slice 2c):
// `POST /v1beta/models/{model}:streamGenerateContent?alt=sse`. `chatTransport` supplies the common
// transport. This section handles the `generateContent` format. Sources appear above.

/**
 * Placeholder signature for a `functionCall` that did not come from Gemini, such as history from
 * another brain or from switching brains during a call. Gemini 3 and 4 return 400 when the first
 * `functionCall` of a step in the current turn lacks a signature. The FAQ at
 * https://aistudio.google.com/docs/thought-signatures.md?generate-content=true (read on 2026-11-17)
 * says: "While injecting custom function call blocks into the request is strongly discouraged", "in
 * cases where it can't be avoided", "you can set the following dummy signatures of either
 * `"context_engineering_is_the_way_to_go"` or `"skip_thought_signature_validator"` in the thought
 * signature field to skip validation". Use the placeholder only where validation checks, on the
 * first `functionCall` of each step, and never replace a real signature.
 */
export const SKIP_SIGNATURE = "skip_thought_signature_validator";

/**
 * Prefix for IDs generated when `functionCall` arrives without an `id`. The ID is local, so a
 * `tool` result can locate the call. It never goes back to Gemini as an `id`.
 */
export const LOCAL_ID_PREFIX = "deskvoice-local-";
const isLocalId = (id: string): boolean => id.startsWith(LOCAL_ID_PREFIX);

type WirePart = Record<string, unknown>;
type WireContent = { role: "user" | "model"; parts: WirePart[] };

/**
 * Parses earlier `args` back into an object. A non-object JSON value is a caller error and returns
 * `null`.
 */
const argsOf = (args: string): Record<string, unknown> | null => {
  let value: unknown;
  try {
    value = JSON.parse(args);
  } catch {
    return null;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
};

/**
 * The API requires a JSON object in `functionResponse` under `response`. Use the parsed `tool`
 * message `content` if it is an object. Otherwise, whether plain text, an array, a number, or
 * malformed JSON, wrap it in `{ result: content }`.
 */
export const responseOf = (content: string): Record<string, unknown> => argsOf(content) ?? { result: content };

/**
 * `generateContent` message shape.
 * - `system`: move to `systemInstruction`, one part per message in order.
 * - `assistant`: change to `role: "model"` with the text and one `functionCall` part for each
 *   call. Replay `providerState` as `thoughtSignature` in the same part as `functionCall`. For the
 *   first `functionCall` of a step in the current turn without `providerState`, use
 *   `SKIP_SIGNATURE` (see its definition). - Consecutive `tool` messages form one `role: "user"`
 *   message with one `functionResponse` per result, ordered by the preceding `assistant` calls,
 *   which also supply `name`. Return `null` if an `args` value is not a JSON object or a
 *   `toolCallId` is missing from the preceding `assistant` message.
 */
export function geminiContents(messages: BrainChatMessage[]): { system: string[]; contents: WireContent[] } | null {
  const system: string[] = [];
  const contents: WireContent[] = [];
  // The current turn begins at the caller's latest `user` message. Signature validation checks this
  // turn only.
  let turnStart = -1;
  messages.forEach((message, index) => {
    if (message.role === "user") turnStart = index;
  });
  let previousCalls: NonNullable<BrainChatMessage["toolCalls"]> = [];
  let pending: { order: number; part: WirePart }[] = [];
  // Group all responses after the calls. Interleaving calls with responses yields 400.
  const flush = (): void => {
    if (pending.length === 0) return;
    contents.push({ role: "user", parts: pending.sort((a, b) => a.order - b.order).map((item) => item.part) });
    pending = [];
  };

  for (const [index, message] of messages.entries()) {
    if (message.role === "system") {
      system.push(message.content);
      continue;
    }
    if (message.role === "tool") {
      const order = previousCalls.findIndex((call) => call.id === message.toolCallId);
      const call = previousCalls[order];
      if (!call) return null;
      const id = isLocalId(call.id) ? {} : { id: call.id };
      pending.push({ order, part: { functionResponse: { name: call.name, ...id, response: responseOf(message.content) } } });
      continue;
    }
    flush();
    if (message.role === "user") {
      contents.push({ role: "user", parts: [{ text: message.content }] });
      continue;
    }
    const calls = message.toolCalls ?? [];
    const parts: WirePart[] = message.content === "" && calls.length > 0 ? [] : [{ text: message.content }];
    for (const [position, call] of calls.entries()) {
      const args = argsOf(call.args);
      if (args === null) return null;
      const signature = call.providerState ?? (position === 0 && index > turnStart ? SKIP_SIGNATURE : undefined);
      parts.push({
        functionCall: { name: call.name, args, ...(isLocalId(call.id) ? {} : { id: call.id }) },
        ...(signature === undefined ? {} : { thoughtSignature: signature }),
      });
    }
    contents.push({ role: "model", parts });
    previousCalls = calls;
  }
  flush();
  return { system, contents };
}

// Intentionally tolerates new provider fields so they do not break a conversation.
const streamPart = z.object({
  text: z.string().nullish(),
  thought: z.boolean().nullish(),
  thoughtSignature: z.string().nullish(),
  functionCall: z.object({ id: z.string().nullish(), name: z.string().nullish(), args: z.record(z.string(), z.unknown()).nullish() }).nullish(),
});
const streamChunk = z.object({
  candidates: z.array(z.object({ content: z.object({ parts: z.array(streamPart).nullish() }).nullish(), finishReason: z.string().nullish() })).nullish(),
  usageMetadata: z.unknown().optional(),
  promptFeedback: z.object({ blockReason: z.string().nullish() }).nullish(),
  // Error after a 200 response was sent. The reference does not describe this case. If the error
  // uses Google's HTTP shape (`{ error: { code, status, message } }`), read only `code` and ignore
  // `message`.
  error: z.object({ code: z.number().int().nullish() }).nullish(),
});

/**
 * Normal end of a response. `MAX_TOKENS` means the output cap cut the turn and still ends normally,
 * like `finish_reason: "length"` in `/chat/completions`. Other documented `FinishReason` values
 * indicate a block or failure and map to `unexpected_response`: `SAFETY`, `RECITATION`, `LANGUAGE`,
 * `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `MALFORMED_FUNCTION_CALL`,
 * `MISSING_THOUGHT_SIGNATURE`, `UNEXPECTED_TOOL_CALL`, `TOO_MANY_TOOL_CALLS`, `MALFORMED_RESPONSE`,
 * `ESCALATION`, `PUP_LIMITED_DISABLED`, `CONTINUATION`, `OTHER`, image-related reasons, and new
 * reasons.
 */
const NORMAL_END = new Set(["STOP", "MAX_TOKENS"]);

const BAD: ChatStep = { failure: "unexpected_response" };

/**
 * Gemini `streamGenerateContent` for the common transport. - Nonempty `parts[].text` becomes
 * `text`. A part with `thought: true` contributes to estimated output without emitting `text`. An
 * empty text part, such as a signature-only part, emits nothing.
 * - `functionCall` becomes `toolCall` with `args = JSON.stringify(args)`. This is the only
 *   exception to using arguments as received, since Gemini sends an object. `providerState` is
 *   `thoughtSignature` from the same part. Use `functionCall.id` for `id`, or a local ID
 *   (`LOCAL_ID_PREFIX`) that does not go back to Gemini. - Read to `finishReason` rather than
 *   stopping at the first `functionCall`. - If `usageMetadata` appears in several chunks, keep the
 *   last value without summing it.
 */
function generateFormat(apiKey: string, request: BrainChatRequest): ChatFormat {
  const wire = geminiContents(request.messages);
  const declarations = request.tools.map((tool) => ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters }));
  const tools = declarations.length > 0 ? [{ functionDeclarations: declarations }] : null;
  const systemInstruction = wire && wire.system.length > 0 ? { parts: wire.system.map((text) => ({ text })) } : null;
  return {
    // Send the key only in the header, as in `completeJson`. Never put it in the URL.
    headers: { "x-goog-api-key": apiKey },
    // Omit `cachedContent` to keep explicit caching out of scope (design, slice 2c).
    request:
      wire === null
        ? null
        : {
            body: {
              contents: wire.contents,
              ...(systemInstruction === null ? {} : { systemInstruction }),
              ...(tools === null ? {} : { tools }),
              // Request output cap (pipeline design, section 3.3). Thinking tokens count toward it
              // too.
              generationConfig: { maxOutputTokens: request.maxTokens },
            },
            // A estimativa da entrada: o que foi enviado em `systemInstruction`, `contents` e `tools`, um token por byte.
            inputTokens:
              (systemInstruction === null ? 0 : utf8Bytes(JSON.stringify(systemInstruction))) +
              utf8Bytes(JSON.stringify(wire.contents)) +
              (tools === null ? 0 : utf8Bytes(JSON.stringify(tools))),
          },
    failureOf: completionFailureOf,
    reader() {
      let localIds = 0;
      return (data, sink) => {
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          return BAD;
        }
        const chunk = streamChunk.safeParse(json);
        if (!chunk.success) return BAD;
        if (chunk.data.error) {
          const code = chunk.data.error.code;
          return { failure: typeof code === "number" ? completionFailureOf(code, json) : "unexpected_response" };
        }
        if (typeof chunk.data.usageMetadata === "object" && chunk.data.usageMetadata !== null) {
          const usage = usageOf(json);
          if (usage.outputTokens !== undefined) sink.declare(usage);
        }
        // A blocked request has no candidate.
        if (chunk.data.promptFeedback?.blockReason) return BAD;
        // Request one candidate by omitting `candidateCount`.
        const candidate = chunk.data.candidates?.[0];
        for (const part of candidate?.content?.parts ?? []) {
          if (part.thought === true) {
            sink.output(utf8Bytes(part.text ?? ""));
            continue;
          }
          if (part.functionCall) {
            const { name } = part.functionCall;
            if (!name) return BAD;
            const args = JSON.stringify(part.functionCall.args ?? {});
            sink.output(utf8Bytes(args));
            localIds += 1;
            const id = part.functionCall.id || `${LOCAL_ID_PREFIX}${localIds}`;
            sink.toolCall({ id, name, args, ...(part.thoughtSignature ? { providerState: part.thoughtSignature } : {}) });
            continue;
          }
          if (part.text) {
            sink.output(utf8Bytes(part.text));
            sink.text(part.text);
          }
        }
        const reason = candidate?.finishReason;
        if (!reason) return "more";
        return NORMAL_END.has(reason) ? "end" : BAD;
      };
    },
  };
}

const brain: Brain = {
  id: "gemini",
  label: "Gemini",
  keyUrl: "https://aistudio.google.com/apikey",

  async listModels(apiKey, options) {
    const timeoutMs = options.timeoutMs ?? LIST_TIMEOUT_MS;
    const items: unknown[] = [];
    const seen = new Set<string>();
    let token: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = `${API_URL}/models?pageSize=${PAGE_SIZE}${token === undefined ? "" : `&pageToken=${encodeURIComponent(token)}`}`;
      const response = await requestJson(url, { method: "GET", headers: { "x-goog-api-key": apiKey } }, { fetch: options.fetch, timeoutMs });
      if (!response.ok) {
        return { ok: false, failure: response.status === null ? "unreachable" : failureOf(response.status, response.body), status: response.status };
      }
      const parsed = modelPage.safeParse(response.body);
      if (!parsed.success) return { ok: false, failure: "unexpected_response", status: response.status };
      // A page without a new name means the server is repeating results. Stop as in OpenRouter.
      const fresh = (parsed.data.models ?? []).filter((item) => {
        const name = withName.safeParse(item).data?.name;
        if (name === undefined || seen.has(name)) return false;
        seen.add(name);
        return true;
      });
      if (fresh.length === 0) break;
      items.push(...fresh);
      if (!parsed.data.nextPageToken) break;
      token = parsed.data.nextPageToken;
    }
    const models = parseEach(items, readModel).sort((a, b) => a.id.localeCompare(b.id));
    return { ok: true, models };
  },

  async completeJson(apiKey, request, options) {
    const { model } = request;
    const response = await requestJson(
      `${API_URL}/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: request.prompt }] }],
          generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: request.schema.google },
        }),
      },
      { fetch: options.fetch, timeoutMs: request.timeoutMs },
    );
    if (!response.ok) {
      const failure = response.status === null ? "unreachable" : completionFailureOf(response.status, response.body);
      return { ok: false, failure, status: response.status, model, usage: {} };
    }
    // A malformed 200, such as a blocked request without candidates, may still incur charges.
    const usage = usageOf(response.body);
    const parts = generateBody.safeParse(response.body).data?.candidates[0]?.content.parts;
    const text = parts?.map((part) => part.text ?? "").join("");
    if (!text) return { ok: false, failure: "unexpected_response", status: response.status, model, usage };
    return { ok: true, text, model, usage };
  },

  chat(apiKey, request, options) {
    const url = `${API_URL}/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`;
    return chatTransport(url, request, generateFormat(apiKey, request), { fetch: options.fetch });
  },
};

export default brain;
