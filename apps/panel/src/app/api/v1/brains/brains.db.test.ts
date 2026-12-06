import { decryptSecret, withOrg } from "@deskvoice/core";
import { loadBrains } from "@deskvoice/voice-engine";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOW, SECRET_KEY, call, createOrganization, createUser, startPanel } from "../../../../../test/kit";
import { brainCheckLimiter, listBrains } from "../../../../server/brains";
import { DELETE as removeKey, PUT as saveKey } from "./[brain]/key/route";
import { GET as readModels } from "./[brain]/models/route";
import { POST as refreshModels } from "./[brain]/models/refresh/route";
import { GET as listAll } from "./route";

const panel = startPanel();
afterAll(() => panel.close());

// Invented keys with no provider prefix and long enough to make unintended output obvious.
const KEY = "chave-de-teste-inventada-nao-real-0123456789";
const OTHER_KEY = "outra-chave-de-teste-inventada-nao-real-9876543210";

const OPENROUTER_MODELS = [
  {
    id: "vendor/modelo-com-preco",
    name: "Modelo com preço",
    context_length: 128000,
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    pricing: { prompt: "0.0000005", completion: "0.0000015" },
  },
  {
    // Per-request fees on top of token pricing mean the model's total price is unknown. Do not report a zero
    // price.
    id: "vendor/modelo-tarifa-por-pedido",
    name: "Modelo com tarifa",
    architecture: { input_modalities: ["text"], output_modalities: ["text"] },
    pricing: { prompt: "0.000001", completion: "0.000002", request: "0.01" },
  },
];

/** O provedor falso. `/key` do OpenRouter prova a chave; `/models` dele é público e responde sempre. */
let openrouterKey: { status: number; body: unknown };
let openrouterModels: unknown[];
let openai: { status: number; body: unknown };
const providerRequests: Array<{ url: string; authorization: string | null }> = [];
let written: string[] = [];

beforeEach(() => {
  panel.clock.at = NOW;
  brainCheckLimiter.clear();
  providerRequests.length = 0;
  openrouterKey = { status: 200, body: { data: { label: "teste", usage: 0, limit: null } } };
  openrouterModels = OPENROUTER_MODELS;
  openai = { status: 200, body: { object: "list", data: [{ id: "gpt-modelo-de-teste", object: "model", created: 1, owned_by: "system" }] } };
  panel.voice.respond = (url, init) => {
    providerRequests.push({ url, authorization: new Headers(init.headers).get("authorization") });
    if (url.startsWith("https://openrouter.ai/api/v1/key")) return Response.json(openrouterKey.body, { status: openrouterKey.status });
    if (url.startsWith("https://openrouter.ai/api/v1/models")) return Response.json({ data: openrouterModels });
    if (url.startsWith("https://api.openai.com/v1/models")) return Response.json(openai.body, { status: openai.status });
    throw new Error("connect ECONNREFUSED");
  };
  // Collect all process logs from the test and verify none contains the key.
  written = [];
  const capture = (chunk: unknown): boolean => {
    written.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stderr, "write").mockImplementation(capture);
  vi.spyOn(process.stdout, "write").mockImplementation(capture);
  for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(" ")));
});
afterEach(() => vi.restoreAllMocks());

async function setup(label: string) {
  const org = await createOrganization(panel.app, label);
  const owner = await createUser(panel.app, org, "owner");
  return { org, owner: owner.cookie };
}
const save = (cookie: string, apiKey: string, brain = "openrouter") => call(saveKey, { method: "PUT", cookie, params: { brain }, body: { apiKey } });
const remove = (cookie: string, brain = "openrouter") => call(removeKey, { method: "DELETE", cookie, params: { brain } });
const refresh = (cookie: string, brain = "openrouter") => call(refreshModels, { method: "POST", cookie, params: { brain } });
const models = (cookie: string, brain = "openrouter") => call(readModels, { cookie, params: { brain } });
const brainsOf = async (cookie: string) => (await call(listAll, { cookie })).data as Array<{ id: string; configured: boolean; keyCheck: unknown; modelCount: number | null; fetchedAt: string | null }>;
const settingsOf = (org: string, brain = "openrouter") =>
  withOrg(panel.app, org, (q) => q.many<{ key: string; value: unknown; secret: boolean }>("select key, value, secret from settings where key like $1 order by key", [`brain.${brain}.%`]));

describe("brain keys and model lists", () => {
  it("finds the same brains the package finds by folder", async () => {
    const byFolder = [...(await loadBrains()).keys()].sort();
    expect((await listBrains()).map((brain) => brain.id).sort()).toEqual(byFolder);
    expect(byFolder).toEqual(expect.arrayContaining(["anthropic", "deepseek", "gemini", "openai", "openrouter"]));
  });

  it("saving a key encrypts it, tests it at once by reading the list, and the key never comes back", async () => {
    const { org, owner } = await setup("brain key saved");
    const saved = await save(owner, KEY);
    expect([saved.status, saved.data]).toEqual([200, { configured: true, check: { result: "accepted", status: 200, checkedAt: NOW.toISOString() }, modelCount: 2 }]);
    // Send the key only to the provider and only in the header.
    expect(providerRequests.map((request) => [new URL(request.url).pathname, request.authorization])).toEqual([
      ["/api/v1/key", `Bearer ${KEY}`],
      ["/api/v1/models", `Bearer ${KEY}`],
    ]);

    const rows = await settingsOf(org);
    expect(rows.map((row) => [row.key, row.secret])).toEqual([
      ["brain.openrouter.api_key", true],
      ["brain.openrouter.key_check", false],
      ["brain.openrouter.models", false],
    ]);
    const stored = rows[0]?.value;
    expect(typeof stored).toBe("string");
    expect(JSON.stringify(rows)).not.toContain(KEY);
    expect(decryptSecret(stored as string, SECRET_KEY)).toBe(KEY);

    const list = await models(owner);
    expect(list.data).toEqual({
      fetchedAt: NOW.toISOString(),
      stale: false,
      models: [
        {
          id: "vendor/modelo-com-preco",
          label: "Modelo com preço",
          contextTokens: 128000,
          price: { centsPerMillionInputTokens: 50, centsPerMillionOutputTokens: 150, source: "https://openrouter.ai/api/v1/models", checkedOn: "2026-03-01" },
        },
        // When no price is known, omit the field rather than returning a zero price.
        { id: "vendor/modelo-tarifa-por-pedido", label: "Modelo com tarifa" },
      ],
    });
    const all = await call(listAll, { cookie: owner });
    expect(all.data).toContainEqual({
      id: "openrouter",
      label: "OpenRouter",
      keyUrl: "https://openrouter.ai/settings/keys",
      chat: true,
      configured: true,
      keyCheck: { result: "accepted", status: 200, checkedAt: NOW.toISOString() },
      modelCount: 2,
      fetchedAt: NOW.toISOString(),
      // No agent selected this brain to analyze its calls.
      agents: [],
    });
    expect(all.data).toContainEqual(expect.objectContaining({ id: "anthropic", configured: false, keyCheck: null, modelCount: null }));

    const refreshed = await refresh(owner);
    for (const response of [saved, list, all, refreshed]) expect(response.text).not.toContain(KEY);
    // Nem log nem evento.
    expect(written.join("\n")).not.toContain(KEY);
    const events = await withOrg(panel.app, org, (q) =>
      q.one<{ found: number }>("select (select count(*) from organization_events e where e::text like $1) + (select count(*) from call_events e where e::text like $1) as found", [`%${KEY}%`]),
    );
    expect(Number(events?.found)).toBe(0);
  });

  it("an OpenRouter key the provider refuses does not pass because the model list is public", async () => {
    const { org, owner } = await setup("brain key refused");
    openrouterKey = { status: 401, body: { error: { message: `Invalid key ${KEY}`, code: 401 } } };
    const saved = await save(owner, KEY);
    expect(saved.data).toEqual({ configured: true, check: { result: "rejected", status: 401, checkedAt: NOW.toISOString() }, modelCount: null });
    // Keep the provider text out of every output. In this fixture, it repeats the key.
    expect(saved.text).not.toContain("Invalid key");
    expect(providerRequests.map((request) => new URL(request.url).pathname)).toEqual(["/api/v1/key"]);
    expect((await settingsOf(org)).map((row) => row.key)).toEqual(["brain.openrouter.api_key", "brain.openrouter.key_check"]);
    expect((await models(owner)).data).toEqual({ fetchedAt: null, models: [], stale: false });
    const refreshed = await refresh(owner);
    expect(refreshed.data).toEqual({ fetchedAt: null, models: [], stale: true, check: { result: "rejected", status: 401, checkedAt: NOW.toISOString() } });
    expect(written.join("\n")).not.toContain(KEY);
  });

  it("replacing the key drops the old list in the same step; removing drops key, test and list", async () => {
    const { org, owner } = await setup("brain key replaced");
    await save(owner, KEY);
    expect((await models(owner)).data).toMatchObject({ models: [{ id: "vendor/modelo-com-preco" }, { id: "vendor/modelo-tarifa-por-pedido" }] });

    // The new key cannot reach the provider yet. Do not present the old key's model list as its own.
    openrouterKey = { status: 503, body: {} };
    const replaced = await save(owner, OTHER_KEY);
    expect((replaced.data as { check: unknown }).check).toEqual({ result: "provider_error", status: 503, checkedAt: NOW.toISOString() });
    expect((await settingsOf(org)).map((row) => row.key)).toEqual(["brain.openrouter.api_key", "brain.openrouter.key_check"]);
    expect((await models(owner)).data).toEqual({ fetchedAt: null, models: [], stale: false });
    expect((await brainsOf(owner)).find((brain) => brain.id === "openrouter")).toMatchObject({ configured: true, modelCount: null, fetchedAt: null });

    // When the provider recovers, fetch the model list with the new key and replace the old list.
    openrouterKey = { status: 200, body: { data: {} } };
    openrouterModels = [OPENROUTER_MODELS[0]];
    providerRequests.length = 0;
    expect((await refresh(owner)).data).toMatchObject({ stale: false, models: [{ id: "vendor/modelo-com-preco" }] });
    expect(new Set(providerRequests.map((request) => request.authorization))).toEqual(new Set([`Bearer ${OTHER_KEY}`]));

    const removed = await remove(owner);
    expect([removed.status, removed.data]).toEqual([200, { configured: false }]);
    expect(await settingsOf(org)).toEqual([]);
    expect((await brainsOf(owner)).find((brain) => brain.id === "openrouter")).toMatchObject({ configured: false, keyCheck: null, modelCount: null });
    const missing = await refresh(owner);
    expect([missing.status, missing.code]).toEqual([409, "brain_key_missing"]);
  });

  it("each organization sees and changes only its own keys and lists", async () => {
    const a = await setup("brain org A");
    const b = await setup("brain org B");
    await save(a.owner, KEY);
    const seenByB = await call(listAll, { cookie: b.owner });
    expect((seenByB.data as Array<{ id: string }>).find((brain) => brain.id === "openrouter")).toMatchObject({ configured: false, keyCheck: null, modelCount: null, fetchedAt: null });
    expect(seenByB.text).not.toContain("modelo-com-preco");
    expect((await models(b.owner)).data).toEqual({ fetchedAt: null, models: [], stale: false });
    expect((await refresh(b.owner)).code).toBe("brain_key_missing");
    // B removes its nonexistent "dela". A's remains.
    await remove(b.owner);
    expect((await settingsOf(a.org)).map((row) => row.key)).toEqual(["brain.openrouter.api_key", "brain.openrouter.key_check", "brain.openrouter.models"]);
    expect(await settingsOf(b.org)).toEqual([]);
  });

  it("only owner and admin reach the routes; an unknown brain is not found; the body is checked", async () => {
    const { org, owner } = await setup("brain roles");
    const admin = await createUser(panel.app, org, "admin");
    const operator = await createUser(panel.app, org, "operator");
    for (const response of [await save(operator.cookie, KEY), await call(listAll, { cookie: operator.cookie }), await models(operator.cookie), await refresh(operator.cookie), await remove(operator.cookie)]) {
      expect([response.status, response.code]).toEqual([403, "forbidden"]);
    }
    expect((await call(listAll)).status).toBe(401);
    expect((await save(owner, KEY, "made-up")).status).toBe(404);
    expect((await models(owner, "made-up")).status).toBe(404);
    const empty = await call(saveKey, { method: "PUT", cookie: owner, params: { brain: "openrouter" }, body: { apiKey: "   " } });
    expect([empty.status, empty.code]).toEqual([400, "validation_error"]);
    expect((await save(admin.cookie, KEY)).status).toBe(200);
    expect(providerRequests).toHaveLength(2);
  });

  it("five list reads per brain and organization in ten minutes; past it nothing reaches the provider, and saving still saves", async () => {
    const { org, owner } = await setup("brain limit");
    const other = await setup("brain limit other");
    await save(owner, KEY);
    for (let attempt = 0; attempt < 4; attempt += 1) expect((await refresh(owner)).status).toBe(200);
    const before = providerRequests.length;
    const limited = await refresh(owner);
    expect([limited.status, limited.code]).toEqual([429, "too_many_brain_checks"]);
    // The test limit does not block saving the key. The response says testing was deferred.
    const saved = await save(owner, OTHER_KEY);
    expect([saved.status, saved.data]).toEqual([200, { configured: true, check: null, modelCount: null }]);
    expect(providerRequests).toHaveLength(before);
    expect((await settingsOf(org)).map((row) => row.key)).toEqual(["brain.openrouter.api_key"]);
    // Apply the limit separately to each brain and organization.
    expect((await save(owner, KEY, "openai")).status).toBe(200);
    expect(((await save(other.owner, KEY)).data as { check: unknown }).check).toMatchObject({ result: "accepted" });
    // Once the window elapses, the button can read again.
    panel.clock.at = new Date(NOW.getTime() + 11 * 60_000);
    expect((await refresh(owner)).data).toMatchObject({ stale: false, check: { result: "accepted" } });
  });

  it("the limit is per brain: one provider spent does not hold back another of the same organization", async () => {
    const { owner } = await setup("brain limit per brain");
    // Test OpenAI first so its "Atualizar lista" has a key.
    expect(((await save(owner, KEY, "openai")).data as { check: unknown }).check).toMatchObject({ result: "accepted" });
    await save(owner, KEY);
    for (let attempt = 0; attempt < 4; attempt += 1) expect((await refresh(owner)).status).toBe(200);
    expect((await refresh(owner)).code).toBe("too_many_brain_checks");
    // OpenAI still has reads left. Its request reaches the provider and returns a fresh list.
    providerRequests.length = 0;
    const other = await refresh(owner, "openai");
    expect([other.status, other.data]).toMatchObject([200, { stale: false, check: { result: "accepted" }, models: [{ id: "gpt-modelo-de-teste" }] }]);
    expect(providerRequests.map((request) => new URL(request.url).host)).toEqual(["api.openai.com"]);
  });

  it("a refresh that fails keeps the stored list and says it is stale, never an empty list", async () => {
    const { org, owner } = await setup("brain refresh fails");
    await save(owner, KEY);
    const before = (await settingsOf(org)).find((row) => row.key === "brain.openrouter.models")?.value;
    for (const failure of [{ status: 503, body: {} }, { status: 401, body: { error: { message: "nope" } } }]) {
      openrouterKey = failure;
      panel.clock.at = new Date(panel.clock.at.getTime() + 60_000);
      const failed = await refresh(owner);
      expect(failed.status).toBe(200);
      expect(failed.data).toMatchObject({
        fetchedAt: NOW.toISOString(),
        stale: true,
        models: [{ id: "vendor/modelo-com-preco" }, { id: "vendor/modelo-tarifa-por-pedido" }],
        check: { result: failure.status === 401 ? "rejected" : "provider_error", status: failure.status },
      });
      // The key test changed while the cached list stayed the same.
      expect((await settingsOf(org)).find((row) => row.key === "brain.openrouter.models")?.value).toEqual(before);
    }
  });

  it("each model is checked before it is stored: one out of shape is dropped, the rest of the list stays", async () => {
    const { org, owner } = await setup("brain write filter");
    const openrouter = (await listBrains()).find((brain) => brain.id === "openrouter");
    if (!openrouter) throw new Error("openrouter not found");
    // The component already filters malformed items. Let them through here to verify validation on write.
    vi.spyOn(openrouter, "listModels").mockResolvedValue({
      ok: true,
      models: [
        { id: "bom", label: "Bom" },
        { id: "preco-negativo", label: "Negativo", price: { centsPerMillionInputTokens: -1, centsPerMillionOutputTokens: 1, source: "x", checkedOn: "2026-03-01" } },
        { id: "", label: "Sem id" },
        { id: "data-torta", label: "Data", price: { centsPerMillionInputTokens: 1, centsPerMillionOutputTokens: 1, source: "x", checkedOn: "ontem" } },
        { id: "bom-com-preco", label: "Bom com preço", price: { centsPerMillionInputTokens: 1, centsPerMillionOutputTokens: 2, source: "x", checkedOn: "2026-03-01" } },
      ],
    } as never);
    const saved = await save(owner, KEY);
    expect(saved.data).toMatchObject({ check: { result: "accepted" }, modelCount: 2 });
    const stored = (await settingsOf(org)).find((row) => row.key === "brain.openrouter.models")?.value as { models: Array<{ id: string }> };
    expect(stored.models.map((model) => model.id)).toEqual(["bom", "bom-com-preco"]);
    expect(((await models(owner)).data as { models: Array<{ id: string }> }).models.map((model) => model.id)).toEqual(["bom", "bom-com-preco"]);
  });

  it("a list older than a day is read again when asked, inside the same limit; if that fails, the kept list comes back stale", async () => {
    const { owner } = await setup("brain stale");
    await save(owner, KEY);
    // Make no request while still within the same day.
    panel.clock.at = new Date(NOW.getTime() + 23 * 60 * 60_000);
    providerRequests.length = 0;
    expect((await models(owner)).data).toMatchObject({ fetchedAt: NOW.toISOString(), stale: false });
    expect(providerRequests).toEqual([]);

    // When the list is over a day old and the provider is down, return the cached list marked as stale.
    panel.clock.at = new Date(NOW.getTime() + 25 * 60 * 60_000);
    openrouterKey = { status: 503, body: {} };
    const failed = await models(owner);
    expect(failed.data).toMatchObject({ fetchedAt: NOW.toISOString(), stale: true, models: [{ id: "vendor/modelo-com-preco" }, { id: "vendor/modelo-tarifa-por-pedido" }] });
    expect(providerRequests).toHaveLength(1);

    // After exhausting the limit, including the refresh above, return the stale list without a provider
    // request.
    for (let attempt = 0; attempt < 4; attempt += 1) await refresh(owner);
    providerRequests.length = 0;
    expect((await models(owner)).data).toMatchObject({ stale: true });
    expect(providerRequests).toEqual([]);

    // In the next window, with the provider back, refresh the list and clear stale status.
    panel.clock.at = new Date(panel.clock.at.getTime() + 11 * 60_000);
    openrouterKey = { status: 200, body: { data: {} } };
    expect((await models(owner)).data).toMatchObject({ fetchedAt: panel.clock.at.toISOString(), stale: false });
  });

  it("a test result or list never lands on a key other than the one tested", async () => {
    const { org, owner } = await setup("brain race");
    await save(owner, KEY);
    await withOrg(panel.app, org, (q) => q.exec("delete from settings where key in ('brain.openrouter.key_check', 'brain.openrouter.models')"));
    // Replace the key directly without testing while the provider response is pending.
    panel.voice.respond = async (url) => {
      if (url.includes("/key")) {
        await withOrg(panel.app, org, (q) => q.exec("update settings set value = '\"outra\"' where key = 'brain.openrouter.api_key'"));
        return Response.json({ data: {} });
      }
      return Response.json({ data: OPENROUTER_MODELS });
    };
    const refreshed = await refresh(owner);
    expect(refreshed.data).toEqual({ fetchedAt: null, models: [], stale: true, check: null });
    expect((await settingsOf(org)).map((row) => row.key)).toEqual(["brain.openrouter.api_key"]);
  });

  it("a stored list out of shape never reaches the screen", async () => {
    const { org, owner } = await setup("brain bad list");
    await save(owner, KEY);
    await withOrg(panel.app, org, (q) =>
      q.exec("update settings set value = $1 where key = 'brain.openrouter.models'", [JSON.stringify({ fetchedAt: NOW.toISOString(), models: [{ id: "x", label: "x", price: { centsPerMillionInputTokens: -1 } }] })]),
    );
    expect((await models(owner)).data).toEqual({ fetchedAt: null, models: [], stale: false });
    expect((await brainsOf(owner)).find((brain) => brain.id === "openrouter")).toMatchObject({ modelCount: null });
  });
});
