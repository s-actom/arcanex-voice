import { createHash } from "node:crypto";
import { encryptSecret, withOrg } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../core/test/helpers";
import { createFixture, eventsOf, fakeFetch, fakeLookup, putSetting, secretKey } from "../../test/helpers";
import { loadAllowedWebhooks, webhookTimeoutMs } from "../connectors/webhook";
import { UnsafeDestinationError } from "../net/safe-fetch";
import { MAX_CALL_WEBHOOK_PER_CALL, runTool } from "../run-tool";
import { createCallWebhook } from "./call_webhook";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const tool = (net: { fetch: typeof fetch }, lookup = fakeLookup()) => createCallWebhook({ fetch: net.fetch, lookup, secretKey: () => secretKey });

async function fixture(label: string) {
  const ctx = await createFixture(app, label);
  await putSetting(app, ctx.organizationId, "webhooks.allowed", [
    { name: "consultar_pedido", url: "https://erp.example.com/orders", token: encryptSecret("erp-token", secretKey) },
    { name: "abrir_chamado", url: "https://desk.example.com/tickets" },
    { name: "interno", url: "http://192.168.0.20/admin" },
    { name: "rebind", url: "https://rebind.example.com/x" },
  ]);
  return ctx;
}

describe("call_webhook", () => {
  it("looks up the registered URL by name, sends the decrypted token, and returns the response", async () => {
    const ctx = await fixture("webhook ok");
    const net = fakeFetch(() => new Response('{"status":"enviado"}'));
    const result = await runTool(tool(net), { name: "consultar_pedido", payload: { pedido: "1234" } }, ctx);

    expect(result).toMatchObject({ ok: true, data: { status: 200, body: '{"status":"enviado"}', truncated: false } });
    expect(net.requests).toEqual([
      { url: "https://erp.example.com/orders", method: "POST", headers: { authorization: "Bearer erp-token", "content-type": "application/json", "idempotency-key": expect.stringMatching(/^[0-9a-f]{64}$/) }, body: { callId: ctx.callId, pedido: "1234" } },
    ]);
  });

  it("omits Authorization without a webhook token and accepts an omitted payload", async () => {
    const ctx = await fixture("webhook sem token");
    const net = fakeFetch();
    expect((await runTool(tool(net), { name: "abrir_chamado" }, ctx)).ok).toBe(true);
    expect(net.requests[0]?.headers).toEqual({ "content-type": "application/json", "idempotency-key": expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(net.requests[0]?.body).toEqual({ callId: ctx.callId });
  });

  it("an unknown name sends nothing and reports it as unknown without listing configured names", async () => {
    const ctx = await fixture("webhook desconhecido");
    const net = fakeFetch();
    const result = await runTool(tool(net), { name: "https://evil.example.com/steal", payload: {} }, ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/No integration named "https:\/\/evil.example.com\/steal"/);
    for (const name of ["consultar_pedido", "abrir_chamado", "interno", "rebind"]) expect(result.message).not.toContain(name);
    expect(result.data).toBeUndefined();
    expect(net.requests).toEqual([]);
  });

  it("the tool description does not promise to list integrations", () => {
    expect(tool(fakeFetch()).description).not.toMatch(/lista/);
  });

  it("uses the call’s identifier as callId even if the payload supplies a different value", async () => {
    const ctx = await fixture("webhook callId");
    const net = fakeFetch();
    expect((await runTool(tool(net), { name: "abrir_chamado", payload: { callId: "outra-ligacao", pedido: "1" } }, ctx)).ok).toBe(true);
    expect(net.requests[0]?.body).toEqual({ callId: ctx.callId, pedido: "1" });
  });

  it("ignores a URL outside the model contract and uses the configured URL", async () => {
    const ctx = await fixture("webhook url");
    const net = fakeFetch();
    await runTool(tool(net), { name: "consultar_pedido", url: "https://evil.example.com" }, ctx);
    expect(net.requests.map((request) => request.url)).toEqual(["https://erp.example.com/orders"]);
  });

  it("rejects a configured destination that is internal or resolves to an internal IP", async () => {
    const ctx = await fixture("webhook interno");
    const net = fakeFetch();
    const lookup = fakeLookup({ "rebind.example.com": ["169.254.169.254"] });
    for (const name of ["interno", "rebind"]) {
      const result = await runTool(tool(net, lookup), { name }, ctx);
      expect(result).toEqual({ ok: false, message: expect.stringMatching(/^The request could not be completed/) });
      expect((await eventsOf(app, ctx.callId)).at(-1)?.payload.error).toMatch(/non-public address/);
    }
    expect(net.requests).toEqual([]);
  });

  it("preserves the guard’s refusal even after timeout without reporting an unknown outcome", async () => {
    const ctx = await fixture("webhook recusado tarde");
    let calls = 0;
    // undici wraps a connection-time `guardedLookup` refusal in "fetch failed". Simulate the refusal
    // arriving after the deadline after the signal was aborted.
    const lateRefusal: typeof fetch = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new TypeError("fetch failed", { cause: new UnsafeDestinationError("rebind.example.com resolves to non-public address 169.254.169.254") });
    };
    const result = await runTool(createCallWebhook({ fetch: lateRefusal, lookup: fakeLookup(), timeoutMs: 5, secretKey: () => secretKey }), { name: "rebind" }, ctx);

    expect(result).toEqual({ ok: false, message: expect.stringMatching(/^The request could not be completed/) });
    expect(result).not.toHaveProperty("outcome");
    const last = (await eventsOf(app, ctx.callId)).at(-1);
    expect(last?.payload).not.toHaveProperty("outcome");
    expect(last?.payload.error).toMatch(/non-public address/);
    expect(calls).toBe(1);
  });

  it("returns an integration HTTP error as ok: false with the status", async () => {
    const ctx = await fixture("webhook 500");
    const result = await runTool(tool(fakeFetch(() => new Response("boom", { status: 500 }))), { name: "abrir_chamado" }, ctx);
    expect(result).toMatchObject({ ok: false, data: { status: 500, body: "boom" } });
    expect(result.message).toMatch(/HTTP 500/);
  });

  it("uses the same response for no configured webhooks and an unknown name", async () => {
    const ctx = await createFixture(app, "webhook vazio");
    const result = await runTool(tool(fakeFetch()), { name: "qualquer" }, ctx);
    expect(result).toMatchObject({ ok: false, noEffect: true, message: 'No integration named "qualquer" was found. Nothing was called. Do not try another name on your own.' });
  });

  it("a destination returning an error still received the POST, so the slot remains charged after pruning call memory", async () => {
    const ctx = await fixture("webhook teto");
    const net = fakeFetch(() => new Response("erro", { status: 500 }));
    // An unknown integration name sends nothing and consumes no slot.
    expect(await runTool(tool(net), { name: "nao_existe" }, ctx)).toMatchObject({ ok: false, noEffect: true });
    for (let i = 0; i < MAX_CALL_WEBHOOK_PER_CALL; i += 1) expect((await runTool(tool(net), { name: "abrir_chamado" }, ctx)).ok).toBe(false);
    expect(net.requests).toHaveLength(MAX_CALL_WEBHOOK_PER_CALL);

    expect((await runTool(tool(net), { name: "abrir_chamado" }, ctx)).message).toContain(`limit of ${MAX_CALL_WEBHOOK_PER_CALL} uses of call_webhook`);
    // After a minute without activity, restore the used slot count from the database.
    ctx.advance(60_000);
    expect((await runTool(tool(net), { name: "abrir_chamado" }, ctx)).message).toContain(`limit of ${MAX_CALL_WEBHOOK_PER_CALL} uses of call_webhook`);
    expect(net.requests).toHaveLength(MAX_CALL_WEBHOOK_PER_CALL);
  });

  it("a destination past the deadline returns an unknown outcome instead of an error and records the spoken response", async () => {
    const ctx = await fixture("webhook lento");
    let calls = 0;
    // The slow stub settles only when the deadline aborts its request.
    const slow: typeof fetch = (_input, init) => {
      calls += 1;
      return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    };
    const result = await runTool(createCallWebhook({ fetch: slow, lookup: fakeLookup(), timeoutMs: 5, secretKey: () => secretKey }), { name: "abrir_chamado", payload: { assunto: "x" } }, ctx);

    expect(calls).toBe(1);
    expect(result).toEqual({
      ok: false,
      outcome: "unknown",
      message:
        'Integration "abrir_chamado" timed out. The request may have been recorded. Do not retry without confirming with the caller. Tell the caller you could not confirm and they can call back later to check. Nobody was notified, so do not promise a callback.',
    });
    const last = (await eventsOf(app, ctx.callId)).at(-1);
    expect(last?.kind).toBe("tool_result");
    expect(last?.payload).toMatchObject({ name: "call_webhook", ok: false, outcome: "unknown", message: expect.stringContaining("timed out"), spent: true });
    // Do not include the generic failure wording "Não consegui concluir" or an error detail.
    expect(last?.payload.error).toBeUndefined();
  });

  describe("timeout feedback recommends only a tool offered to the engine", () => {
    const slow: typeof fetch = (_input, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    const promise = /the team will check|we will call|we’ll call|will get back to/i;

    /** Run the slow webhook with the supplied tools and return `message` from `tool_result`. */
    async function recorded(label: string, offeredTools?: ReadonlySet<string>): Promise<string> {
      const ctx = await fixture(label);
      const run = await runTool(createCallWebhook({ fetch: slow, lookup: fakeLookup(), timeoutMs: 5, secretKey: () => secretKey }), { name: "abrir_chamado" }, { ...ctx, ...(offeredTools && { offeredTools }) });
      expect(run).toMatchObject({ ok: false, outcome: "unknown" });
      const last = (await eventsOf(app, ctx.callId)).at(-1);
      expect(last?.kind).toBe("tool_result");
      expect(last?.payload).toMatchObject({ name: "call_webhook", ok: false, outcome: "unknown", message: run.message });
      const message = String(last?.payload.message);
      expect(message).toContain("The request may have been recorded");
      expect(message).toContain("Do not retry without confirming with the caller");
      return message;
    }

    it("T1 with create_task instructs the agent to create a follow-up to check the integration", async () => {
      const message = await recorded("webhook prazo T1", new Set(["call_webhook", "create_task", "end_call"]));
      expect(message).toContain('Use create_task to ask the team to check whether integration "abrir_chamado" recorded the request');
      expect(message).toContain("the team will check and get back to them");
      expect(message).not.toContain("notify_human");
    });

    it("T2 with only notify_human instructs the agent to notify the team without naming create_task", async () => {
      const message = await recorded("webhook prazo T2", new Set(["call_webhook", "notify_human"]));
      expect(message).toContain('Use notify_human to tell the team that integration "abrir_chamado" timed out');
      expect(message).toContain("the team will check");
      expect(message).not.toContain("create_task");
    });

    it("T3 with both tools uses create_task", async () => {
      const message = await recorded("webhook prazo T3", new Set(["notify_human", "call_webhook", "create_task"]));
      expect(message).toContain("Use create_task");
      expect(message).not.toContain("notify_human");
    });

    it("T4 without either tool says the caller can call again and promises no callback", async () => {
      const message = await recorded("webhook prazo T4", new Set(["call_webhook", "end_call", "transfer_to_human"]));
      expect(message).toContain("can call back later");
      expect(message).not.toMatch(promise);
      expect(message).not.toMatch(/create_task|notify_human/);
    });

    it("T5 without offeredTools, as in tests or routines, behaves like T4", async () => {
      const message = await recorded("webhook prazo T5");
      expect(message).toBe(await recorded("webhook prazo T5b", new Set(["call_webhook"])));
      expect(message).not.toMatch(promise);
    });

    it("the description tells the agent to follow the tool result without promising verification", () => {
      const { description } = createCallWebhook();
      expect(description).toContain("If the integration times out, follow the tool result and do not retry on your own.");
      expect(description).not.toMatch(/verific/i);
    });
  });

  it("honors the saved webhook timeout: a 12 s response is uncertain at 10 s and succeeds at 15 s", { timeout: 30_000 }, async () => {
    const ctx = await createFixture(app, "webhook prazo");
    await putSetting(app, ctx.organizationId, "webhooks.allowed", [
      { name: "padrao", url: "https://slow.example.com/a", timeoutSeconds: 10 },
      { name: "paciente", url: "https://slow.example.com/b", timeoutSeconds: 15 },
    ]);
    // A stub server takes 12 s to reply and stops if the request is aborted earlier.
    const seen: Record<string, "answered" | "aborted"> = {};
    const slow: typeof fetch = (input, init) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          seen[String(input)] = "answered";
          resolve(new Response('{"ok":true}'));
        }, 12_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          seen[String(input)] = "aborted";
          reject(init.signal?.reason);
        });
      });
    const run = (name: string) => runTool(createCallWebhook({ fetch: slow, lookup: fakeLookup(), secretKey: () => secretKey }), { name }, ctx);

    const [short, long] = await Promise.all([run("padrao"), run("paciente")]);
    expect(short).toMatchObject({ ok: false, outcome: "unknown" });
    expect(long).toMatchObject({ ok: true, data: { status: 200, body: '{"ok":true}' } });
    // The 10 s timeout aborts before the reply. The 15 s call receives it.
    expect(seen).toEqual({ "https://slow.example.com/a": "aborted", "https://slow.example.com/b": "answered" });
  });

  it("previous configs default to 10 s, and stored values outside 1 to 30 are rejected on read", async () => {
    const ctx = await createFixture(app, "webhook lista antiga");
    await putSetting(app, ctx.organizationId, "webhooks.allowed", [{ name: "antigo", url: "https://old.example.com/x" }]);
    const hooks = await withOrg(app, ctx.organizationId, (q) => loadAllowedWebhooks(q, secretKey));
    expect(hooks).toEqual([{ name: "antigo", url: "https://old.example.com/x", token: undefined }]);
    expect(webhookTimeoutMs(hooks[0]!)).toBe(10_000);
    expect((await runTool(tool(fakeFetch()), { name: "antigo" }, ctx)).ok).toBe(true);

    for (const bad of [0, 31]) {
      const value = JSON.stringify([{ name: "antigo", url: "https://old.example.com/x", timeoutSeconds: bad }]);
      await withOrg(app, ctx.organizationId, (q) => q.exec("update settings set value = $1 where key = 'webhooks.allowed'", [value]));
      await expect(withOrg(app, ctx.organizationId, (q) => loadAllowedWebhooks(q, secretKey))).rejects.toThrow(/malformed/);
    }
  });

  it("keeps network failure as a generic error without reporting an unknown outcome", async () => {
    const ctx = await fixture("webhook rede");
    const down: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const result = await runTool(createCallWebhook({ fetch: down, lookup: fakeLookup(), secretKey: () => secretKey }), { name: "abrir_chamado" }, ctx);
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/^The request could not be completed/) });
    expect((await eventsOf(app, ctx.callId)).at(-1)?.payload).not.toHaveProperty("outcome");
  });

  it("Idempotency-Key hashes the call, integration name, and key-sorted payload with SHA-256 and changes with the argument or call", async () => {
    const ctx = await fixture("webhook chave");
    const other = await fixture("webhook chave outra");
    const net = fakeFetch();
    const keyOf = async (fixtureCtx: typeof ctx, payload: Record<string, unknown>) => {
      await runTool(tool(net), { name: "abrir_chamado", payload }, fixtureCtx);
      return net.requests.at(-1)?.headers["idempotency-key"];
    };

    const first = await keyOf(ctx, { pedido: "1234", cliente: { nome: "Ana", id: 7 } });
    const expected = createHash("sha256").update(`${ctx.callId}\nabrir_chamado\n{"cliente":{"id":7,"nome":"Ana"},"pedido":"1234"}`).digest("hex");
    expect(first).toBe(expected);
    // The same call produces the same key on retry.
    expect(await keyOf(ctx, { pedido: "1234", cliente: { nome: "Ana", id: 7 } })).toBe(first);
    // Changing key order at every nesting level produces the same key.
    expect(await keyOf(ctx, { cliente: { id: 7, nome: "Ana" }, pedido: "1234" })).toBe(first);
    // Argumento diferente: outra chave.
    expect(await keyOf(ctx, { pedido: "1235", cliente: { nome: "Ana", id: 7 } })).not.toBe(first);
    // A different call with identical data produces a different key.
    expect(await keyOf(other, { pedido: "1234", cliente: { nome: "Ana", id: 7 } })).not.toBe(first);
  });

  it("Idempotency-Key changes with the integration", async () => {
    const ctx = await fixture("webhook chave nome");
    const net = fakeFetch();
    await runTool(tool(net), { name: "abrir_chamado", payload: { a: 1 } }, ctx);
    await runTool(tool(net), { name: "consultar_pedido", payload: { a: 1 } }, ctx);
    const [a, b] = net.requests.map((request) => request.headers["idempotency-key"]);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
});
