import { describe, expect, it } from "vitest";
import brain, { isTextModel, priceOf } from "./openai";
import { estimateCostMicrocents } from "../pricing";

// Use an invented string that lacks a real key’s format and verify it never appears in output.
const KEY = "chave-inventada-do-teste-openai";
const TODAY = "2026-11-16";

type Reply = { status: number; body?: unknown };
interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(reply: Reply | ((url: string) => Reply)) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const { status, body } = typeof reply === "function" ? reply(url) : reply;
    return new Response(typeof body === "string" ? body : JSON.stringify(body ?? {}), { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

// Response fixture follows `GET /v1/models` as documented November 16, 2026 and includes invented and real
// IDs for each filtered family.
const MODELS = {
  object: "list",
  data: [
    { id: "gpt-5-nano", object: "model", created: 1, owned_by: "system" },
    { id: "gpt-9-inventado", object: "model", created: 1, owned_by: "system" },
    { id: "gpt-4o-mini", object: "model", created: 1, owned_by: "system" },
    { id: "text-embedding-3-small", object: "model", created: 1, owned_by: "system" },
    { id: "whisper-1", object: "model", created: 1, owned_by: "system" },
    { id: "gpt-4o-mini-tts", object: "model", created: 1, owned_by: "system" },
    { id: "dall-e-3", object: "model", created: 1, owned_by: "system" },
    { id: "omni-moderation-latest", object: "model", created: 1, owned_by: "system" },
    { id: "gpt-realtime-2.1", object: "model", created: 1, owned_by: "system" },
    { id: "gpt-4o-mini-transcribe", object: "model", created: 1, owned_by: "system" },
    { id: "gpt-4o-audio-preview", object: "model", created: 1, owned_by: "system" },
    { id: "gpt-image-1", object: "model", created: 1, owned_by: "system" },
    // Drop invalid entries with missing IDs, wrong object shapes, or nonobject values without rejecting the
    // list.
    { object: "model", created: 1 },
    { id: "gpt-forma-errada", object: "file" },
    "texto solto",
    // Keep one entry when an ID repeats.
    { id: "gpt-5-nano", object: "model", created: 2, owned_by: "system" },
  ],
};

const SCHEMA = { name: "desfecho", strict: { type: "object", properties: {} }, google: { type: "OBJECT" } };
const REQUEST = { model: "gpt-5-nano", prompt: "Leia a ligação.", schema: SCHEMA, timeoutMs: 30_000 };

describe("brains/openai: lista de modelos", () => {
  it("reads only text models from the API and drops malformed entries", async () => {
    const { fetch, sent } = fakeFetch({ status: 200, body: MODELS });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.models.map((m) => m.id)).toEqual(["gpt-4o-mini", "gpt-5-nano", "gpt-9-inventado"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://api.openai.com/v1/models");
    expect(sent[0]?.method).toBe("GET");
    expect(sent[0]?.headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("omits pricing for an unknown model rather than showing zero", async () => {
    const { fetch } = fakeFetch({ status: 200, body: MODELS });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    const unknown = result.models.find((m) => m.id === "gpt-9-inventado");
    expect(unknown).toEqual({ id: "gpt-9-inventado", label: "gpt-9-inventado" });
    expect(unknown && "price" in unknown).toBe(false);
    const nano = result.models.find((m) => m.id === "gpt-5-nano");
    expect(nano?.price).toEqual({
      centsPerMillionInputTokens: 5,
      centsPerMillionCachedInputTokens: 0.5,
      centsPerMillionOutputTokens: 40,
      source: "https://developers.openai.com/api/docs/pricing",
      checkedOn: "2026-11-16",
    });
  });

  it("pricing does not add models when the API returns an empty list", async () => {
    const { fetch } = fakeFetch({ status: 200, body: { object: "list", data: [] } });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: true, models: [] });
  });

  it("a dated model ID does not inherit the alias’s pricing", () => {
    expect(priceOf("gpt-4o-mini")).toBeDefined();
    expect(priceOf("gpt-4o-mini-2024-07-18")).toBeUndefined();
  });

  it("filters out every model family that does not support text chat", () => {
    for (const id of ["text-embedding-3-large", "whisper-1", "tts-1", "dall-e-2", "omni-moderation-latest", "gpt-realtime", "gpt-4o-transcribe", "gpt-audio", "gpt-image-1", "chatgpt-image-latest"]) {
      expect(isTextModel(id), id).toBe(false);
    }
    for (const id of ["gpt-5", "o3", "gpt-4.1-mini"]) expect(isTextModel(id), id).toBe(true);
  });

  it("malformed body yields unexpected_response with status", async () => {
    const { fetch } = fakeFetch({ status: 200, body: { data: "não é lista" } });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure: "unexpected_response", status: 200 });
    const naoJson = fakeFetch({ status: 200, body: "<html>proxy</html>" });
    expect(await brain.listModels(KEY, { fetch: naoJson.fetch, today: TODAY })).toEqual({ ok: false, failure: "unexpected_response", status: 200 });
  });

  it.each([
    [401, {}, "rejected"],
    [403, { error: { code: "unsupported_country_region_territory", message: `região ${KEY}` } }, "region_unavailable"],
    [403, {}, "rejected"],
    [402, {}, "no_credit"],
    [429, { error: { code: "insufficient_quota" } }, "no_credit"],
    [429, { error: { type: "insufficient_quota" } }, "no_credit"],
    [429, { error: { code: "rate_limit_exceeded" } }, "rate_limited"],
    [500, {}, "provider_error"],
    [503, {}, "provider_error"],
    [404, {}, "unexpected_response"],
    [400, {}, "unexpected_response"],
  ] as const)("status %i with %j yields %s", async (status, body, failure) => {
    const { fetch } = fakeFetch({ status, body });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure, status });
  });

  it("missing response yields unreachable with null status", async () => {
    const fetch = (async () => {
      throw new Error(`conexão recusada ${KEY}`);
    }) as unknown as typeof globalThis.fetch;
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure: "unreachable", status: null });
  });
});

describe("brains/openai: pedido em JSON", () => {
  const ok = {
    choices: [{ message: { role: "assistant", content: '{"outcome":"resolved"}' } }],
    usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 300 } },
  };

  it("requests strict json_schema at /chat/completions and returns text and usage", async () => {
    const { fetch, sent } = fakeFetch({ status: 200, body: ok });
    const result = await brain.completeJson(KEY, REQUEST, { fetch });
    expect(result).toEqual({ ok: true, text: '{"outcome":"resolved"}', model: "gpt-5-nano", usage: { inputTokens: 700, cachedInputTokens: 300, outputTokens: 200 } });
    expect(sent[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.body).toEqual({
      model: "gpt-5-nano",
      messages: [{ role: "user", content: "Leia a ligação." }],
      response_format: { type: "json_schema", json_schema: { name: "desfecho", strict: true, schema: SCHEMA.strict } },
    });
  });

  it("calculates usage cost from table pricing", async () => {
    const { fetch } = fakeFetch({ status: 200, body: ok });
    const result = await brain.completeJson(KEY, REQUEST, { fetch });
    const price = priceOf("gpt-5-nano");
    if (!price) throw new Error("sem preço");
    // 700 × 5 + 300 × 0.5 + 200 × 40 cents per million = 0.01165 cents.
    expect(estimateCostMicrocents(price, result.usage)).toBe(11_650);
  });

  it("malformed 200 yields unexpected_response with billed usage", async () => {
    const { fetch } = fakeFetch({ status: 200, body: { choices: [{ message: { content: null } }], usage: ok.usage } });
    expect(await brain.completeJson(KEY, REQUEST, { fetch })).toEqual({
      ok: false,
      failure: "unexpected_response",
      status: 200,
      model: "gpt-5-nano",
      usage: { inputTokens: 700, cachedInputTokens: 300, outputTokens: 200 },
    });
    const semChoices = fakeFetch({ status: 200, body: { usage: "errado" } });
    expect(await brain.completeJson(KEY, REQUEST, { fetch: semChoices.fetch })).toEqual({ ok: false, failure: "unexpected_response", status: 200, model: "gpt-5-nano", usage: {} });
  });

  it.each([
    [401, "rejected"],
    [429, "rate_limited"],
    [500, "provider_error"],
    [404, "unexpected_response"],
  ] as const)("status %i yields %s", async (status, failure) => {
    const { fetch } = fakeFetch({ status, body: { error: { message: `chave ${KEY} recusada`, code: "x" } } });
    expect(await brain.completeJson(KEY, REQUEST, { fetch })).toEqual({ ok: false, failure, status, model: "gpt-5-nano", usage: {} });
  });

  it("keeps the key out of the URL and result and omits provider text", async () => {
    const providerText = `Incorrect API key provided: ${KEY}`;
    for (const status of [200, 401, 429, 500]) {
      const body = status === 200 ? { models: providerText } : { error: { message: providerText, code: "invalid_api_key" } };
      const { fetch, sent } = fakeFetch({ status, body });
      const listed = await brain.listModels(KEY, { fetch, today: TODAY });
      const asked = await brain.completeJson(KEY, REQUEST, { fetch });
      for (const request of sent) expect(request.url).not.toContain(KEY);
      for (const out of [JSON.stringify(listed), JSON.stringify(asked)]) {
        expect(out).not.toContain(KEY);
        expect(out).not.toContain("Incorrect");
      }
    }
  });
});

// Chat wiring (R5 slice 2) uses the common path also tested in `brain-http.test.ts`.

const CHAT_KEY = "chave-inventada-do-teste-chat-openai";
const CHAT_REQUEST = {
  model: "gpt-5-nano",
  messages: [{ role: "user" as const, content: "Oi" }],
  tools: [{ name: "agendar", description: "Marca um horário.", parameters: { type: "object" } }],
  timeoutMs: 5_000,
  maxTokens: 321,
};

/** Stub `fetch` records the request and returns SSE or an error. */
function sseFetch(reply: { status: number; body: string }) {
  const sent: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) as Record<string, unknown> });
    return new Response(reply.body, { status: reply.status, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

/** Run the chat through `done` or `error` and return the emitted events in order. */
async function chatEvents(fetch: typeof globalThis.fetch): Promise<unknown[][]> {
  const chat = brain.chat?.(CHAT_KEY, CHAT_REQUEST, { fetch });
  if (!chat) throw new Error("sem chat");
  const events: unknown[][] = [];
  await new Promise<void>((resolve) => {
    chat.on("text", (delta) => events.push(["text", delta]));
    chat.on("toolCall", (call) => events.push(["toolCall", call]));
    chat.on("usage", (usage, estimated) => events.push(["usage", usage, estimated]));
    chat.on("done", () => {
      events.push(["done"]);
      resolve();
    });
    chat.on("error", (failure, status) => {
      events.push(["error", failure, status]);
      resolve();
    });
  });
  return events;
}

const sseOf = (...chunks: unknown[]): string => chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";

describe("brains/openai: chat em streaming", () => {
  it("sends documented `stream_options.include_usage` to POST https://api.openai.com/v1/chat/completions and emits text, tools, and reported usage", async () => {
    const { fetch, sent } = sseFetch({
      status: 200,
      body: sseOf(
        { choices: [{ index: 0, delta: { content: "Bom " } }] },
        { choices: [{ index: 0, delta: { content: "dia" } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "agendar", arguments: '{"dia"' } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':"terça"}' } }] }, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 50, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 10 } } },
      ),
    });
    const events = await chatEvents(fetch);
    expect(sent[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(sent[0]?.headers.Authorization).toBe(`Bearer ${CHAT_KEY}`);
    expect(sent[0]?.body).toMatchObject({ model: "gpt-5-nano", stream: true });
    expect(sent[0]?.body.stream_options).toEqual({ include_usage: true });
    expect(events).toEqual([
      ["text", "Bom "],
      ["text", "dia"],
      ["toolCall", { id: "c1", name: "agendar", args: '{"dia":"terça"}' }],
      ["usage", { inputTokens: 40, cachedInputTokens: 10, outputTokens: 4 }, false],
      ["done"],
    ]);
  });

  it("classifies request refusal like completeJson without billed usage or key exposure", async () => {
    const cases: [number, unknown, string][] = [
      [429, { error: { code: "insufficient_quota", type: "insufficient_quota" } }, "no_credit"],
      [429, { error: { code: "rate_limit_exceeded" } }, "rate_limited"],
      [403, { error: { code: "unsupported_country_region_territory" } }, "region_unavailable"],
      [401, {}, "rejected"],
      [500, {}, "provider_error"],
    ];
    for (const [status, body, failure] of cases) {
      const { fetch } = sseFetch({ status, body: JSON.stringify(body) });
      const events = await chatEvents(fetch);
      expect(events).toEqual([
        ["usage", {}, false],
        ["error", failure, status],
      ]);
      expect(JSON.stringify(events)).not.toContain(CHAT_KEY);
    }
  });
});
