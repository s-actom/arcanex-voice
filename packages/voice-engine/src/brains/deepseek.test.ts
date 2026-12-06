import { describe, expect, it } from "vitest";
import brain, { promptWithSchema, usageOf } from "./deepseek";

// Use an invented string that lacks a real key’s format and verify it never appears in output.
const KEY = "chave-inventada-do-teste-deepseek";
const TODAY = "2026-11-16";

type Reply = { status: number; body?: unknown };
interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(reply: Reply) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const { status, body } = reply;
    return new Response(typeof body === "string" ? body : JSON.stringify(body ?? {}), { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

// Response fixture follows `GET /models` as documented November 16, 2026 and mixes invented and real IDs.
const MODELS = {
  object: "list",
  data: [
    { id: "deepseek-flash", object: "model", owned_by: "deepseek", name: "DeepSeek-V4.1-Flash", context_window: 1_048_576, input_modalities: ["text", "image"], output_modalities: ["text"] },
    { id: "deepseek-v4-pro", object: "model", owned_by: "deepseek" },
    { id: "deepseek-inventado-so-imagem", object: "model", owned_by: "deepseek", input_modalities: ["image"], output_modalities: ["text"] },
    { id: "deepseek-inventado-sem-texto", object: "model", owned_by: "deepseek", output_modalities: ["audio"] },
    // Drop invalid entries with missing IDs, wrong object shapes, or nonobject values without rejecting the
    // list.
    { object: "model", owned_by: "deepseek" },
    { id: "deepseek-forma-errada", object: "file" },
    "texto solto",
  ],
};

const SCHEMA = { name: "desfecho", strict: { type: "object", required: ["outcome"] }, google: { type: "object" } };
const REQUEST = { model: "deepseek-flash", prompt: "Leia a ligação.", schema: SCHEMA, timeoutMs: 30_000 };

describe("brains/deepseek: lista de modelos", () => {
  it("reads only text models from the API and drops malformed entries", async () => {
    const { fetch, sent } = fakeFetch({ status: 200, body: MODELS });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    expect(result.models.map((m) => m.id)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://api.deepseek.com/models");
    expect(sent[0]?.method).toBe("GET");
    expect(sent[0]?.headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("omits pricing instead of reporting zero because rates vary by request time", async () => {
    const { fetch } = fakeFetch({ status: 200, body: MODELS });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    expect(result.models).toEqual([
      { id: "deepseek-flash", label: "DeepSeek-V4.1-Flash", contextTokens: 1_048_576 },
      { id: "deepseek-v4-pro", label: "deepseek-v4-pro" },
    ]);
    for (const found of result.models) expect("price" in found, found.id).toBe(false);
  });

  it("returns an empty list when the API list is empty", async () => {
    const { fetch } = fakeFetch({ status: 200, body: { object: "list", data: [] } });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: true, models: [] });
  });

  it("malformed body yields unexpected_response with status", async () => {
    const { fetch } = fakeFetch({ status: 200, body: { data: "não é lista" } });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure: "unexpected_response", status: 200 });
    const naoJson = fakeFetch({ status: 200, body: "<html>proxy</html>" });
    expect(await brain.listModels(KEY, { fetch: naoJson.fetch, today: TODAY })).toEqual({ ok: false, failure: "unexpected_response", status: 200 });
  });

  it.each([
    [401, "rejected"],
    [403, "rejected"],
    [402, "no_credit"],
    [429, "rate_limited"],
    [500, "provider_error"],
    [503, "provider_error"],
    [404, "unexpected_response"],
    [422, "unexpected_response"],
  ] as const)("status %i yields %s", async (status, failure) => {
    const { fetch } = fakeFetch({ status, body: { error: { message: `chave ${KEY}` } } });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure, status });
  });

  it("missing response yields unreachable with null status", async () => {
    const fetch = (async () => {
      throw new Error(`conexão recusada ${KEY}`);
    }) as unknown as typeof globalThis.fetch;
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure: "unreachable", status: null });
  });
});

describe("brains/deepseek: pedido em JSON", () => {
  const ok = {
    choices: [{ index: 0, message: { role: "assistant", content: '{"outcome":"booked"}' }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 200,
      total_tokens: 1200,
      prompt_tokens_details: { cached_tokens: 300, prompt_cache_hit_tokens: 300, prompt_cache_miss_tokens: 700 },
      completion_tokens_details: { reasoning_tokens: 150 },
    },
  };

  it("requests json_object at /chat/completions with the format described in the prompt", async () => {
    const { fetch, sent } = fakeFetch({ status: 200, body: ok });
    const result = await brain.completeJson(KEY, REQUEST, { fetch });
    expect(result).toEqual({ ok: true, text: '{"outcome":"booked"}', model: "deepseek-flash", usage: { inputTokens: 700, cachedInputTokens: 300, outputTokens: 200 } });
    expect(sent[0]?.url).toBe("https://api.deepseek.com/chat/completions");
    expect(sent[0]?.method).toBe("POST");
    expect(sent[0]?.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(sent[0]?.body).toEqual({
      model: "deepseek-flash",
      messages: [{ role: "user", content: promptWithSchema("Leia a ligação.", SCHEMA.strict) }],
      response_format: { type: "json_object" },
    });
    expect(promptWithSchema("Leia a ligação.", SCHEMA.strict)).toContain('JSON Schema:\n{"type":"object","required":["outcome"]}');
  });

  it("reads cache hits from whichever usage field DeepSeek supplies", () => {
    expect(usageOf({ usage: { prompt_tokens: 100, completion_tokens: 5, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60 } })).toEqual({ inputTokens: 60, cachedInputTokens: 40, outputTokens: 5 });
    expect(usageOf({ usage: { prompt_tokens: 100, completion_tokens: 5 } })).toEqual({ inputTokens: 100, cachedInputTokens: 0, outputTokens: 5 });
    expect(usageOf({ usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 99 } } })).toEqual({ inputTokens: 0, cachedInputTokens: 10, outputTokens: 5 });
    expect(usageOf({})).toEqual({});
  });

  it("malformed 200 yields unexpected_response with billed usage", async () => {
    const { fetch } = fakeFetch({ status: 200, body: { choices: [{ message: { content: null } }], usage: ok.usage } });
    expect(await brain.completeJson(KEY, REQUEST, { fetch })).toEqual({
      ok: false,
      failure: "unexpected_response",
      status: 200,
      model: "deepseek-flash",
      usage: { inputTokens: 700, cachedInputTokens: 300, outputTokens: 200 },
    });
    const semChoices = fakeFetch({ status: 200, body: { usage: "errado" } });
    expect(await brain.completeJson(KEY, REQUEST, { fetch: semChoices.fetch })).toEqual({ ok: false, failure: "unexpected_response", status: 200, model: "deepseek-flash", usage: {} });
  });

  it.each([
    [401, "rejected"],
    [402, "no_credit"],
    [403, "unexpected_response"],
    [404, "unexpected_response"],
    [422, "unexpected_response"],
    [429, "rate_limited"],
    [503, "provider_error"],
  ] as const)("status %i yields %s", async (status, failure) => {
    const { fetch } = fakeFetch({ status, body: { error: { message: `chave ${KEY} recusada` } } });
    expect(await brain.completeJson(KEY, REQUEST, { fetch })).toEqual({ ok: false, failure, status, model: "deepseek-flash", usage: {} });
  });

  it("keeps the key out of the URL and result and omits provider text", async () => {
    const providerText = `Authentication Fails, Your api key: ${KEY} is invalid`;
    for (const status of [200, 401, 429, 500]) {
      const body = status === 200 ? { data: providerText } : { error: { message: providerText, type: "authentication_error" } };
      const { fetch, sent } = fakeFetch({ status, body });
      const listed = await brain.listModels(KEY, { fetch, today: TODAY });
      const asked = await brain.completeJson(KEY, REQUEST, { fetch });
      for (const request of sent) expect(request.url).not.toContain(KEY);
      for (const out of [JSON.stringify(listed), JSON.stringify(asked)]) {
        expect(out).not.toContain(KEY);
        expect(out).not.toContain("Authentication Fails");
      }
    }
  });
});

// Chat wiring (R5 slice 2) uses the common path also tested in `brain-http.test.ts`.

const CHAT_KEY = "chave-inventada-do-teste-chat-deepseek";
const CHAT_REQUEST = {
  model: "deepseek-chat",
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

describe("brains/deepseek: chat em streaming", () => {
  it("sends documented `stream_options.include_usage` to POST https://api.deepseek.com/chat/completions and emits text, tools, and reported usage", async () => {
    const { fetch, sent } = sseFetch({
      status: 200,
      body: sseOf(
        { choices: [{ index: 0, delta: { content: "Bom " } }] },
        { choices: [{ index: 0, delta: { content: "dia" } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "agendar", arguments: '{"dia"' } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':"terça"}' } }] }, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 50, completion_tokens: 4, prompt_cache_hit_tokens: 30, prompt_cache_miss_tokens: 20 } },
      ),
    });
    const events = await chatEvents(fetch);
    expect(sent[0]?.url).toBe("https://api.deepseek.com/chat/completions");
    expect(sent[0]?.headers.Authorization).toBe(`Bearer ${CHAT_KEY}`);
    expect(sent[0]?.body).toMatchObject({ model: "deepseek-chat", stream: true });
    expect(sent[0]?.body.stream_options).toEqual({ include_usage: true });
    expect(events).toEqual([
      ["text", "Bom "],
      ["text", "dia"],
      ["toolCall", { id: "c1", name: "agendar", args: '{"dia":"terça"}' }],
      ["usage", { inputTokens: 20, cachedInputTokens: 30, outputTokens: 4 }, false],
      ["done"],
    ]);
  });

  it("classifies request refusal like completeJson without billed usage or key exposure", async () => {
    const cases: [number, unknown, string][] = [
      [402, {}, "no_credit"],
      [401, {}, "rejected"],
      [404, {}, "unexpected_response"],
      [429, {}, "rate_limited"],
      [503, {}, "provider_error"],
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
