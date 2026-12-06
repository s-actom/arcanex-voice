import { describe, expect, it } from "vitest";
import brain, { centsPerMillionOf } from "./openrouter";

// Use an invented string that lacks a real key’s format and verify it never appears in output.
const KEY = "chave-inventada-do-teste-openrouter";
const TODAY = "2026-11-16";
const MODELS_URL = "https://openrouter.ai/api/v1/models";

type Reply = { status: number; body?: unknown };
interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Respond by route: `/key`, `/models` with page `offset`, and `/chat/completions`. */
function fakeFetch(routes: { key?: Reply; models?: Reply | ((offset: number) => Reply); chat?: Reply }) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const parsed = new URL(url);
    let reply: Reply | undefined;
    if (parsed.pathname === "/api/v1/key") reply = routes.key;
    else if (parsed.pathname === "/api/v1/models") {
      const models = routes.models;
      reply = typeof models === "function" ? models(Number(parsed.searchParams.get("offset") ?? "0")) : models;
    } else if (parsed.pathname === "/api/v1/chat/completions") reply = routes.chat;
    if (!reply) throw new Error(`rota sem resposta no teste: ${parsed.pathname}`);
    const { status, body } = reply;
    return new Response(typeof body === "string" ? body : JSON.stringify(body ?? {}), { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

const KEY_OK: Reply = { status: 200, body: { data: { label: "inventada", limit: null, usage: 0, is_free_tier: false } } };

const textModel = (id: string, pricing: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Nome de ${id}`,
  context_length: 128000,
  architecture: { modality: "text->text", input_modalities: ["text"], output_modalities: ["text"] },
  pricing,
  ...extra,
});

// Response fixture uses invented data shaped like `GET /api/v1/models` as documented November 16, 2026.
const MODELS = {
  data: [
    textModel("inventor/modelo-pago", { prompt: "0.0000025", completion: "0.00001", input_cache_read: "0.00000125" }),
    textModel("inventor/modelo-gratis:free", { prompt: "0", completion: "0" }),
    textModel("inventor/roteador", { prompt: "-1", completion: "-1" }),
    textModel("inventor/preco-estranho", { prompt: "grátis", completion: "0.00001" }),
    textModel("inventor/sem-nome", { prompt: "0.000001", completion: "0.000002" }, { name: "", context_length: null }),
    // Recebe imagem e texto, devolve texto: conversa.
    textModel("inventor/visao", { prompt: "0.000001", completion: "0.000001" }, { architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } }),
    // Exclude image-only and embedding-only models.
    textModel("inventor/so-imagem", { prompt: "0.000001", completion: "0.000001" }, { architecture: { input_modalities: ["text"], output_modalities: ["image"] } }),
    textModel("inventor/embedding", { prompt: "0.000001", completion: "0" }, { architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] } }),
    // Drop malformed entries with numeric prices, missing architecture, or missing IDs without rejecting the
    // list.
    { id: "inventor/preco-numero", name: "x", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: 0.000001, completion: 0.000001 } },
    { id: "inventor/sem-arquitetura", name: "x", pricing: { prompt: "0", completion: "0" } },
    { name: "sem id" },
    null,
  ],
  total_count: 12,
  links: { next: null },
};

const SCHEMA = { name: "analise", strict: { type: "object" }, google: { type: "OBJECT" } };
const REQUEST = { model: "inventor/modelo-pago", prompt: "Leia a ligação.", schema: SCHEMA, timeoutMs: 30_000 };

describe("brains/openrouter: lista de modelos", () => {
  it("verifies the key at /key before reading /models and uses the key header for both", async () => {
    const { fetch, sent } = fakeFetch({ key: KEY_OK, models: { status: 200, body: MODELS } });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    expect(result.ok).toBe(true);
    expect(sent.map((s) => s.url)).toEqual(["https://openrouter.ai/api/v1/key", `${MODELS_URL}?output_modalities=text&limit=1000&offset=0`]);
    for (const request of sent) expect(request.headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("keeps only text models and drops malformed entries", async () => {
    const { fetch } = fakeFetch({ key: KEY_OK, models: { status: 200, body: MODELS } });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    expect(result.models.map((m) => m.id)).toEqual([
      "inventor/modelo-gratis:free",
      "inventor/modelo-pago",
      "inventor/preco-estranho",
      "inventor/roteador",
      "inventor/sem-nome",
      "inventor/visao",
    ]);
  });

  it("converts model-list USD per token to cents per million and records the source URL and date", async () => {
    const { fetch } = fakeFetch({ key: KEY_OK, models: { status: 200, body: MODELS } });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    const byId = new Map(result.models.map((m) => [m.id, m]));
    expect(byId.get("inventor/modelo-pago")).toEqual({
      id: "inventor/modelo-pago",
      label: "Nome de inventor/modelo-pago",
      contextTokens: 128000,
      // US$ 2.50, US$ 1.25, and US$ 10 per million tokens.
      price: { centsPerMillionInputTokens: 250, centsPerMillionCachedInputTokens: 125, centsPerMillionOutputTokens: 1000, source: MODELS_URL, checkedOn: TODAY },
    });
    // A provider-published price of zero is a valid zero.
    expect(byId.get("inventor/modelo-gratis:free")?.price).toEqual({ centsPerMillionInputTokens: 0, centsPerMillionOutputTokens: 0, source: MODELS_URL, checkedOn: TODAY });
  });

  it("omits pricing for negative or malformed rates instead of using zero", async () => {
    const { fetch } = fakeFetch({ key: KEY_OK, models: { status: 200, body: MODELS } });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    for (const id of ["inventor/roteador", "inventor/preco-estranho"]) {
      const model = result.models.find((m) => m.id === id);
      expect(model).toBeDefined();
      expect(model && "price" in model, id).toBe(false);
    }
  });

  it("omits pricing for nonzero fees beyond tokens but accepts explicitly zero additional fees", async () => {
    const tokens = { prompt: "0.000001", completion: "0.000002" };
    const body = {
      data: [
        textModel("inventor/com-pedido", { ...tokens, request: "0.005" }),
        textModel("inventor/com-busca", { ...tokens, web_search: "0.01" }),
        textModel("inventor/com-imagem", { ...tokens, image: "0.0003" }),
        textModel("inventor/com-escrita-cache", { ...tokens, input_cache_write: "0.0000012" }),
        textModel("inventor/tarifa-estranha", { ...tokens, request: "consulte" }),
        textModel("inventor/tarifa-numero", { ...tokens }, { pricing: { ...tokens, request: 0.005 } }),
        textModel("inventor/extras-zerados", { ...tokens, request: "0", image: "0.0", web_search: "0" }),
        textModel("inventor/extras-numero-zero", { ...tokens }, { pricing: { ...tokens, request: 0, internal_reasoning: null } }),
      ],
    };
    const { fetch } = fakeFetch({ key: KEY_OK, models: { status: 200, body } });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    const byId = new Map(result.models.map((m) => [m.id, m]));
    expect(byId.size).toBe(8);
    for (const id of ["inventor/com-pedido", "inventor/com-busca", "inventor/com-imagem", "inventor/com-escrita-cache", "inventor/tarifa-estranha", "inventor/tarifa-numero"]) {
      const model = byId.get(id);
      expect(model, id).toBeDefined();
      expect(model && "price" in model, id).toBe(false);
    }
    for (const id of ["inventor/extras-zerados", "inventor/extras-numero-zero"]) {
      expect(byId.get(id)?.price, id).toEqual({ centsPerMillionInputTokens: 100, centsPerMillionOutputTokens: 200, source: MODELS_URL, checkedOn: TODAY });
    }
  });

  it("uses the ID as a fallback display name and omits null context size", async () => {
    const { fetch } = fakeFetch({ key: KEY_OK, models: { status: 200, body: MODELS } });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    const model = result.models.find((m) => m.id === "inventor/sem-nome");
    expect(model?.label).toBe("inventor/sem-nome");
    expect(model && "contextTokens" in model).toBe(false);
  });

  it("converts units without floating-point artifacts", () => {
    expect(centsPerMillionOf("0.00000005")).toBe(5);
    expect(centsPerMillionOf("0.0000003")).toBe(30);
    expect(centsPerMillionOf("0")).toBe(0);
    expect(centsPerMillionOf("1e-7")).toBe(10);
    for (const raw of ["-1", "", "NaN", "Infinity", "0x10", " ", undefined]) expect(centsPerMillionOf(raw), String(raw)).toBeUndefined();
  });

  it("classifies /key 401 as rejected even if the public /models route returns 200", async () => {
    const { fetch, sent } = fakeFetch({ key: { status: 401, body: { error: { code: 401, message: "No auth credentials found" } } }, models: { status: 200, body: MODELS } });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure: "rejected", status: 401 });
    expect(sent.map((s) => new URL(s.url).pathname)).toEqual(["/api/v1/key"]);
  });

  it("malformed /key 200 is unexpected_response", async () => {
    const { fetch } = fakeFetch({ key: { status: 200, body: { nada: true } }, models: { status: 200, body: MODELS } });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure: "unexpected_response", status: 200 });
  });

  it.each([
    [401, "rejected"],
    [402, "no_credit"],
    [403, "rejected"],
    [408, "unreachable"],
    [429, "rate_limited"],
    [500, "provider_error"],
    [502, "provider_error"],
    [400, "unexpected_response"],
  ] as const)("/key status %i yields %s", async (status, failure) => {
    const { fetch } = fakeFetch({ key: { status, body: { error: { code: status, message: `algo sobre ${KEY}` } } } });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure, status });
  });

  it("reports the /models failure after key validation succeeds", async () => {
    const { fetch } = fakeFetch({ key: KEY_OK, models: { status: 503, body: {} } });
    expect(await brain.listModels(KEY, { fetch, today: TODAY })).toEqual({ ok: false, failure: "provider_error", status: 503 });
    const forma = fakeFetch({ key: KEY_OK, models: { status: 200, body: { data: "não é lista" } } });
    expect(await brain.listModels(KEY, { fetch: forma.fetch, today: TODAY })).toEqual({ ok: false, failure: "unexpected_response", status: 200 });
  });

  it("follows pagination until a page contains fewer results than the limit", async () => {
    const page = (offset: number, count: number) => ({
      status: 200,
      body: { data: Array.from({ length: count }, (_, i) => textModel(`inventor/m${String(offset + i).padStart(5, "0")}`, { prompt: "0", completion: "0" })) },
    });
    const { fetch, sent } = fakeFetch({ key: KEY_OK, models: (offset) => (offset === 0 ? page(0, 1000) : page(offset, 3)) });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    expect(result.models).toHaveLength(1003);
    expect(sent).toHaveLength(3);
  });

  it("stops when a server ignores offset and returns no new model IDs", async () => {
    const full = { status: 200, body: { data: Array.from({ length: 1000 }, (_, i) => textModel(`inventor/r${i}`, { prompt: "0", completion: "0" })) } };
    const { fetch, sent } = fakeFetch({ key: KEY_OK, models: () => full });
    const result = await brain.listModels(KEY, { fetch, today: TODAY });
    if (!result.ok) throw new Error("lista falhou");
    expect(result.models).toHaveLength(1000);
    expect(sent).toHaveLength(3);
  });
});

describe("brains/openrouter: pedido em JSON", () => {
  const ok = {
    id: "gen-inventado",
    choices: [{ message: { role: "assistant", content: '{"summary":"ok"}' } }],
    usage: { prompt_tokens: 50, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 }, cost: 0.0001 },
  };

  it("requests json_schema at /api/v1/chat/completions and returns text and usage", async () => {
    const { fetch, sent } = fakeFetch({ chat: { status: 200, body: ok } });
    expect(await brain.completeJson(KEY, REQUEST, { fetch })).toEqual({
      ok: true,
      text: '{"summary":"ok"}',
      model: "inventor/modelo-pago",
      usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 10 },
    });
    expect(sent[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent[0]?.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(sent[0]?.body).toEqual({
      model: "inventor/modelo-pago",
      messages: [{ role: "user", content: "Leia a ligação." }],
      response_format: { type: "json_schema", json_schema: { name: "analise", strict: true, schema: SCHEMA.strict } },
    });
  });

  it("mid-generation error inside a 200 response is unexpected_response", async () => {
    const { fetch } = fakeFetch({ chat: { status: 200, body: { error: { code: 502, message: `falhou ${KEY}` } } } });
    expect(await brain.completeJson(KEY, REQUEST, { fetch })).toEqual({ ok: false, failure: "unexpected_response", status: 200, model: "inventor/modelo-pago", usage: {} });
  });

  it.each([
    [401, "rejected"],
    [402, "no_credit"],
    // On a chat request, 403 indicates moderation or an account policy rather than a rejected key.
    [403, "unexpected_response"],
    [408, "unreachable"],
    [429, "rate_limited"],
    [502, "provider_error"],
    [503, "provider_error"],
    [400, "unexpected_response"],
  ] as const)("status %i yields %s", async (status, failure) => {
    const { fetch } = fakeFetch({ chat: { status, body: { error: { code: status, message: `algo sobre ${KEY}` } } } });
    expect(await brain.completeJson(KEY, REQUEST, { fetch })).toEqual({ ok: false, failure, status, model: "inventor/modelo-pago", usage: {} });
  });

  it("keeps the key out of the URL and result and omits provider text", async () => {
    const providerText = `Invalid key ${KEY}`;
    for (const status of [200, 401, 402, 500]) {
      const reply = { status, body: { error: { code: status, message: providerText } } };
      const { fetch, sent } = fakeFetch({ key: reply, models: reply, chat: reply });
      const listed = await brain.listModels(KEY, { fetch, today: TODAY });
      const asked = await brain.completeJson(KEY, REQUEST, { fetch });
      for (const request of sent) expect(request.url).not.toContain(KEY);
      for (const out of [JSON.stringify(listed), JSON.stringify(asked)]) {
        expect(out).not.toContain(KEY);
        expect(out).not.toContain("Invalid key");
      }
    }
  });
});

// Chat wiring (R5 slice 2) uses the common path also tested in `brain-http.test.ts`.

const CHAT_KEY = "chave-inventada-do-teste-chat-openrouter";
const CHAT_REQUEST = {
  model: "openai/gpt-5-nano",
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

describe("brains/openrouter: chat em streaming", () => {
  it("omits obsolete `stream_options` from POST https://openrouter.ai/api/v1/chat/completions and emits text, tools, and reported usage", async () => {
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
    expect(sent[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(sent[0]?.headers.Authorization).toBe(`Bearer ${CHAT_KEY}`);
    expect(sent[0]?.body).toMatchObject({ model: "openai/gpt-5-nano", stream: true });
    expect(sent[0]?.body).not.toHaveProperty("stream_options");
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
      [402, {}, "no_credit"],
      [403, {}, "unexpected_response"],
      [401, {}, "rejected"],
      [429, {}, "rate_limited"],
      [502, {}, "provider_error"],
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
