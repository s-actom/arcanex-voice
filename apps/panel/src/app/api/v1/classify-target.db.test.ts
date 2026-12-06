import { decryptSecret, withOrg } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { SECRET_KEY, call, createOrganization, createUser, startPanel } from "../../../../test/kit";
import { GET as engines } from "./engines/route";
import { GET as getSetting, PUT as putSetting } from "./settings/[key]/route";

const panel = startPanel();
afterAll(() => panel.close());

const TARGET = "engine.openai-realtime.classify_target";
const ENGINE_KEY = "engine.openai-realtime.api_key";

const set = (cookie: string, key: string, value: unknown) => call(putSetting, { method: "PUT", cookie, params: { key }, body: { value } });
const refusal = (result: { status: number; code: string | undefined }) => [result.status, result.code];

interface EngineView {
  id: string;
  classifyTarget: boolean;
  baseUrl: string | null;
  classifyModel: string | null;
  classifyModelUnmeasured: boolean;
  classifyKeyConfigured: boolean;
  keyConfigured: boolean;
}

const viewOf = async (cookie: string): Promise<EngineView | undefined> => {
  const result = await call(engines, { cookie });
  return (result.data as EngineView[]).find((engine) => engine.id === "openai-realtime");
};

/** Inspect the database to verify encryption and which key remains stored. */
const storedOf = (org: string) =>
  withOrg(panel.app, org, async (q) => (await q.one<{ value: { baseUrl?: string; model?: string; apiKey?: string } }>("select value from settings where key = $1", [TARGET]))?.value);

const owner = async (label: string) => {
  const org = await createOrganization(panel.app, label);
  return { org, cookie: (await createUser(panel.app, org, "owner")).cookie };
};

/**
 * Classification destination is an operator setting with a panel control. It applies only to engines that
 * declare support for a custom endpoint and model (`classifyTarget`). Store the endpoint, model, and
 * endpoint key together because the key belongs to a destination. Never send the engine key to that
 * endpoint.
 */
describe("Classification destination settings", () => {
  it("Saves endpoint, model, and encrypted endpoint key. The panel sees only that a key exists", async () => {
    const { org, cookie } = await owner("destino da classificação");
    expect(await viewOf(cookie)).toMatchObject({ classifyTarget: true, baseUrl: null, classifyModel: null, classifyKeyConfigured: false });

    const saved = await set(cookie, TARGET, { baseUrl: "https://api.deepseek.com/v1/", model: " deepseek-chat ", apiKey: "sk-do-endpoint" });
    expect(saved.data).toEqual({ key: TARGET, value: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", apiKey: { configured: true } } });
    expect(await viewOf(cookie)).toMatchObject({ baseUrl: "https://api.deepseek.com/v1", classifyModel: "deepseek-chat", classifyKeyConfigured: true, classifyModelUnmeasured: false });
    expect((await call(getSetting, { cookie, params: { key: TARGET } })).data).toEqual(saved.data);

    const stored = await storedOf(org);
    expect(stored?.apiKey).not.toContain("sk-do-endpoint");
    expect(decryptSecret(stored?.apiKey ?? "", SECRET_KEY)).toBe("sk-do-endpoint");

    // Blank clears the destination. The engine returns to its own address, model, and key.
    expect((await set(cookie, TARGET, null)).data).toEqual({ key: TARGET, value: null });
    expect(await viewOf(cookie)).toMatchObject({ baseUrl: null, classifyModel: null, classifyKeyConfigured: false });
  });

  it("Changing the endpoint requires a new key and removes the old one once saved", async () => {
    const { org, cookie } = await owner("destino trocado");
    await set(cookie, TARGET, { baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-antiga" });

    // With the same endpoint, a blank key keeps the existing value because the panel never receives it.
    expect((await set(cookie, TARGET, { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" })).status).toBe(200);
    expect(decryptSecret((await storedOf(org))?.apiKey ?? "", SECRET_KEY)).toBe("sk-antiga");

    expect(refusal(await set(cookie, TARGET, { baseUrl: "https://openrouter.ai/api/v1" }))).toEqual([400, "endpoint_key_required"]);
    expect((await storedOf(org))?.baseUrl).toBe("https://api.deepseek.com/v1");

    expect((await set(cookie, TARGET, { baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-nova" })).status).toBe(200);
    expect(decryptSecret((await storedOf(org))?.apiKey ?? "", SECRET_KEY)).toBe("sk-nova");

    // Removing the endpoint but keeping the model clears the endpoint key. Without a custom endpoint, use
    // the engine key.
    expect((await set(cookie, TARGET, { model: "gpt-5-nano" })).status).toBe(200);
    expect(await storedOf(org)).toEqual({ model: "gpt-5-nano" });
  });

  it("Accepts a model without a dedicated endpoint when it is on the engine's price list", async () => {
    const { org, cookie } = await owner("modelo com preço");
    expect((await set(cookie, TARGET, { model: "gpt-5-nano" })).status).toBe(200);
    expect(await storedOf(org)).toEqual({ model: "gpt-5-nano" });
    expect(await viewOf(cookie)).toMatchObject({ baseUrl: null, classifyModel: "gpt-5-nano", classifyModelUnmeasured: false });
  });

  it("Rejects a model outside the price list when it lacks a dedicated endpoint because the engine provider would charge without measurement", async () => {
    const { org, cookie } = await owner("modelo sem preço");
    expect(refusal(await set(cookie, TARGET, { model: "gpt-5-mini" }))).toEqual([400, "classify_model_unmeasured"]);
    expect(await storedOf(org)).toBeUndefined();

    // With a custom endpoint, its provider bills the request, and the model need not exist in the engine's
    // price table.
    expect((await set(cookie, TARGET, { baseUrl: "https://api.deepseek.com/v1", model: "gpt-5-mini", apiKey: "sk-do-endpoint" })).status).toBe(200);
  });

  it("Keeps older saved settings visible and requires an endpoint when resaving them", async () => {
    const { org, cookie } = await owner("configuração anterior");
    // Insert the row outside the panel to represent data saved before this rule.
    await withOrg(panel.app, org, (q) =>
      q.exec("insert into settings (organization_id, key, value, secret) values ($1, $2, $3::jsonb, true)", [org, TARGET, JSON.stringify({ model: "deepseek-chat" })]),
    );
    // Preserve the stored value and display its model. Explain that it is ineffective: without a custom
    // endpoint, classification uses the engine's model (issue 239).
    expect(await viewOf(cookie)).toMatchObject({ baseUrl: null, classifyModel: "deepseek-chat", classifyModelUnmeasured: true });
    expect(refusal(await set(cookie, TARGET, { model: "deepseek-chat" }))).toEqual([400, "classify_model_unmeasured"]);
    expect(await storedOf(org)).toEqual({ model: "deepseek-chat" });
  });

  it("Rejects a key without an endpoint because the key belongs to an address", async () => {
    const { cookie } = await owner("chave sem endpoint");
    expect(refusal(await set(cookie, TARGET, { apiKey: "sk-solta" }))).toEqual([400, "endpoint_required"]);
  });

  it("Changing the classification destination leaves the engine's voice key intact", async () => {
    const { org, cookie } = await owner("chave do motor intacta");
    await withOrg(panel.app, org, (q) => q.exec("insert into settings (organization_id, key, value, secret) values ($1, $2, '\"cifrada\"', true)", [org, ENGINE_KEY]));
    await set(cookie, TARGET, { baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-do-endpoint" });
    await set(cookie, TARGET, { baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-outra" });
    await set(cookie, TARGET, null);
    expect(await withOrg(panel.app, org, (q) => q.one<{ value: unknown }>("select value from settings where key = $1", [ENGINE_KEY]))).toEqual({ value: "cifrada" });
    expect(await viewOf(cookie)).toMatchObject({ keyConfigured: true });
  });

  it.each([
    ["http, que entregaria a chave sem cifra", "http://api.deepseek.com/v1"],
    ["loopback", "https://127.0.0.1:8443/v1"],
    ["localhost", "https://localhost:3000/v1"],
    ["rede privada", "https://192.168.0.10/v1"],
    ["CGNAT", "https://100.64.0.1/v1"],
    ["link-local do metadado da nuvem", "https://169.254.169.254/latest"],
    ["IPv6 de uso local", "https://[fd00::1]/v1"],
    ["IPv6 link-local", "https://[fe80::1]/v1"],
    ["IPv4 embutido em IPv6", "https://[::ffff:7f00:1]/v1"],
    ["sem esquema", "api.deepseek.com/v1"],
  ])("rejects endpoint %s", async (_reason, url) => {
    const { cookie } = await owner(`destino recusado ${url}`);
    expect(refusal(await set(cookie, TARGET, { baseUrl: url, apiKey: "sk-do-endpoint" }))).toEqual([400, "validation_error"]);
  });

  it.each([[""], ["deepseek chat"], ["../outro-modelo"], ["modelo".repeat(40)]])("rejects model %j", async (model) => {
    const { cookie } = await owner(`modelo recusado ${model.slice(0, 8)}`);
    expect(refusal(await set(cookie, TARGET, { model }))).toEqual([400, "validation_error"]);
  });

  it("Only engines that support a custom destination expose the setting", async () => {
    const { cookie } = await owner("destino só no motor compatível");
    for (const id of ["gemini-live", "simulated"]) {
      expect(refusal(await set(cookie, `engine.${id}.classify_target`, { baseUrl: "https://api.deepseek.com/v1", apiKey: "sk" }))).toEqual([400, "unknown_setting"]);
    }
  });
});
