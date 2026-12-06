import { withOrg, withSystem, type ApprovalOutcome } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../core/test/helpers";
import { startFakeWaha } from "../../test/fake-waha";
import { createFixture, createUser, eventsOf, fakeFetch, fakeLookup, putSetting, notificationsOf, putWhatsAppConnector, secretKey, t0, type FakeContext } from "../../test/helpers";
import { runTool } from "../run-tool";
import { wahaSessionName } from "../connectors/waha";
import { MAX_WHATSAPP_APPROVALS_PER_CALL, createSendWhatsApp } from "./send_whatsapp";

const { app, owner } = openTestDbs();
const waha = await startFakeWaha();
afterAll(async () => {
  await waha.stop();
  await app.close();
  await owner.close();
});

const CALLER = "+5531999998888";
const tool = (net: { fetch: typeof fetch }) => createSendWhatsApp({ fetch: net.fetch, lookup: fakeLookup(), secretKey: () => secretKey });

type Wait = (approvalId: string, ctx: FakeContext) => Promise<ApprovalOutcome>;

/**
 * A CALLER call with a connector unless requested otherwise. `trust` enables `whatsapp.trust_caller_id`.
 * Tests unrelated to human approval use `true`.
 */
async function fixture(label: string, options: { connector?: "webhook" | "deskcomm" | null; direction?: "inbound" | "outbound"; trust?: boolean; onWait?: Wait } = {}): Promise<FakeContext> {
  const ctx = await createFixture(app, label, { onWait: options.onWait });
  const inbound = (options.direction ?? "inbound") === "inbound";
  await withSystem(app, (q) =>
    q.exec("update calls set direction = $2, from_e164 = $3, to_e164 = $4 where id = $1", [ctx.callId, inbound ? "inbound" : "outbound", inbound ? CALLER : "+553133334444", inbound ? "+553133334444" : CALLER]),
  );
  if (options.connector !== null) await putWhatsAppConnector(app, ctx.organizationId, options.connector ?? "webhook");
  if (options.trust !== undefined) await putSetting(app, ctx.organizationId, "whatsapp.trust_caller_id", options.trust, false);
  return ctx;
}

const approvalsOf = (ctx: FakeContext): Promise<{ id: string; question: string; context: unknown; status: string; default_on_timeout: string; expires_at: Date }[]> =>
  withSystem(app, (q) => q.many("select id, question, context, status, default_on_timeout, expires_at from approvals where call_id = $1", [ctx.callId]));
/** An operator decides in the panel while the tool waits. */
const humanDecides = (decision: "approved" | "denied"): Wait => async (approvalId) => {
  await withSystem(app, (q) => q.exec("update approvals set status = $2 where id = $1", [approvalId, decision]));
  return decision;
};

describe("send_whatsapp", () => {
  it.each(["webhook", "deskcomm"] as const)("with trust_caller_id and no `to`, sends to the inbound caller through connector %s", async (type) => {
    const ctx = await fixture(`whatsapp ${type}`, { connector: type, trust: true });
    const net = fakeFetch();

    const result = await runTool(tool(net), { text: "Seu horário é amanhã às 10h." }, ctx);

    expect(result).toMatchObject({ ok: true, data: { to: CALLER } });
    expect(net.requests).toEqual([
      {
        url: "https://wa.example.com/send",
        method: "POST",
        headers: { authorization: "Bearer wa-token", "content-type": "application/json" },
        body: { to: CALLER, text: "Seu horário é amanhã às 10h.", callId: ctx.callId },
      },
    ]);
  });

  it("for agent-originated calls, sends to the dialed number without confirmation even when trust_caller_id is disabled", async () => {
    const ctx = await fixture("whatsapp outbound", { direction: "outbound" });
    const net = fakeFetch();
    expect(await runTool(tool(net), { text: "Oi" }, ctx)).toMatchObject({ ok: true, data: { to: CALLER } });
    // The outbound source number belongs to the installation and is not an allowed destination.
    expect((await runTool(tool(net), { to: "+553133334444", text: "Oi" }, ctx)).ok).toBe(false);
    expect(net.requests).toHaveLength(1);
  });

  it("accepts freely formatted caller numbers and compares them in E.164", async () => {
    const ctx = await fixture("whatsapp formato livre", { trust: true });
    const net = fakeFetch();
    for (const to of ["(31) 99999-8888", "031999998888", "+55 31 99999 8888"]) {
      expect(await runTool(tool(net), { to, text: "Oi" }, ctx), to).toMatchObject({ ok: true, data: { to: CALLER } });
    }
    expect(net.requests.map((request) => (request.body as { to: string }).to)).toEqual([CALLER, CALLER, CALLER]);
  });

  it("sends to a team member’s WhatsApp without confirmation", async () => {
    const ctx = await fixture("whatsapp equipe");
    await createUser(app, ctx.organizationId, "+5531988887777");
    const net = fakeFetch();
    expect(await runTool(tool(net), { to: "31 98888-7777", text: "Cliente aguardando retorno." }, ctx)).toMatchObject({ ok: true, data: { to: "+5531988887777" } });
    expect(net.requests).toHaveLength(1);
  });

  it("stops treating the number of a disabled user as a team number", async () => {
    const ctx = await fixture("whatsapp desativado");
    const gone = await createUser(app, ctx.organizationId, "+5531988887777");
    await withOrg(app, ctx.organizationId, (q) => q.exec("update users set disabled_at = now() where id = $1", [gone]));
    const net = fakeFetch();
    const result = await runTool(tool(net), { to: "31 98888-7777", text: "Cliente aguardando retorno." }, ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/this tool sends only to the caller or a teammate/);
    expect(net.requests).toHaveLength(0);
  });

  it("rejects a third-party number even if it belongs to another organization’s team, and guides the model", async () => {
    const ctx = await fixture("whatsapp terceiro");
    const other = await createFixture(app, "whatsapp terceiro outra org");
    await createUser(app, other.organizationId, "+5531977776666");
    const net = fakeFetch();
    for (const to of ["+5511912345678", "+5531977776666"]) {
      const result = await runTool(tool(net), { to, text: "Clique neste link." }, ctx);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/this tool sends only to the caller or a teammate/);
      expect(result.message).toMatch(/request_approval/);
      expect(result.message).toMatch(/create_task/);
    }
    expect(net.requests).toEqual([]);
  });

  it("refuses after 5 sends in the same call and does not count rejected sends", async () => {
    const ctx = await fixture("whatsapp limite", { trust: true });
    const net = fakeFetch();
    expect((await runTool(tool(net), { to: "+5511912345678", text: "recusado" }, ctx)).ok).toBe(false);
    for (let sent = 1; sent <= 5; sent++) expect((await runTool(tool(net), { text: `mensagem ${sent}` }, ctx)).ok, `envio ${sent}`).toBe(true);

    const sixth = await runTool(tool(net), { text: "mensagem 6" }, ctx);
    expect(sixth.ok).toBe(false);
    expect(sixth.message).toMatch(/limit of 5 messages/);
    expect(net.requests).toHaveLength(5);
  });

  it("rejects text longer than 1000 characters", async () => {
    const ctx = await fixture("whatsapp texto longo", { trust: true });
    const net = fakeFetch();
    expect((await runTool(tool(net), { text: "a".repeat(1000) }, ctx)).ok).toBe(true);
    const result = await runTool(tool(net), { text: "a".repeat(1001) }, ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("text");
    expect(net.requests).toHaveLength(1);
  });

  it("without caller ID or `to`, there is no destination", async () => {
    const ctx = await createFixture(app, "whatsapp anonimo");
    await putWhatsAppConnector(app, ctx.organizationId);
    const net = fakeFetch();
    const result = await runTool(tool(net), { text: "Oi" }, ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/has no identified number/);
    expect(net.requests).toEqual([]);
  });

  it("without a connector, returns ok: false with an explanation and makes no network request", async () => {
    const ctx = await fixture("whatsapp sem conector", { connector: null, trust: true });
    const net = fakeFetch();
    const result = await runTool(tool(net), { text: "Oi" }, ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/is not configured/);
    expect(net.requests).toEqual([]);
  });

  it("rejects a non-phone `to` without sending", async () => {
    const ctx = await fixture("whatsapp numero ruim");
    const net = fakeFetch();
    const result = await runTool(tool(net), { to: "meu número", text: "Oi" }, ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/is not a valid phone number/);
    expect(net.requests).toEqual([]);
  });

  it("connector rejection becomes spoken feedback, keeps the reason in the timeline, and does not consume quota", async () => {
    const ctx = await fixture("whatsapp recusado", { trust: true });
    const result = await runTool(tool(fakeFetch(() => new Response("nope", { status: 503 }))), { text: "Oi" }, ctx);
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/^The request could not be completed/) });
    expect((await eventsOf(app, ctx.callId)).at(-1)?.payload.error).toBe("WhatsApp connector (webhook) answered HTTP 503");
  });

  it("does not send to a connector on the internal network", async () => {
    const ctx = await fixture("whatsapp interno", { connector: null, trust: true });
    await putSetting(app, ctx.organizationId, "whatsapp.connector", { type: "webhook", url: "http://127.0.0.1:8080/send", token: "v1:x:y:z" });
    const net = fakeFetch();
    // Use an intentionally invalid token to verify that bad configuration does not escape as an exception.
    const result = await runTool(tool(net), { text: "Oi" }, ctx);
    expect(result.ok).toBe(false);
    expect(net.requests).toEqual([]);
  });

  describe("inbound caller ID that can be spoofed", () => {
    it("by default, asks a human to confirm the exact destination and text, then sends only on approval", async () => {
      const net = fakeFetch();
      let requestsWhileWaiting = -1;
      const ctx = await fixture("whatsapp confirma", {
        onWait: async (approvalId, fixtureCtx) => {
          requestsWhileWaiting = net.requests.length;
          return humanDecides("approved")(approvalId, fixtureCtx);
        },
      });

      const result = await runTool(tool(net), { text: "Seu código é 4812." }, ctx);

      expect(result).toMatchObject({ ok: true, data: { to: CALLER } });
      expect(requestsWhileWaiting).toBe(0);
      expect(net.requests).toHaveLength(1);
      expect(ctx.waits).toEqual([{ approvalId: expect.any(String), timeoutMs: 120_000 }]);
      expect(ctx.said).toEqual([expect.stringMatching(/confirmando o envio/)]);

      const [approval] = await approvalsOf(ctx);
      expect(approval).toMatchObject({ status: "approved", default_on_timeout: "denied", expires_at: new Date(t0.getTime() + 120_000) });
      expect(approval?.question).toContain(CALLER);
      expect(approval?.question).toContain("Seu código é 4812.");
      expect(approval?.context).toEqual({ text: expect.stringMatching(/can be spoofed/) });
      expect((await notificationsOf(app, ctx.organizationId)).map((notification) => notification.channel)).toEqual(["panel"]);
      expect((await eventsOf(app, ctx.callId)).map((event) => event.kind)).toEqual(["tool_called", "approval_requested", "approval_decided", "tool_result"]);
    });

    it("requires the same approval when the model explicitly supplies caller ID in `to`", async () => {
      const ctx = await fixture("whatsapp confirma com to", { trust: false, onWait: humanDecides("denied") });
      const net = fakeFetch();
      expect((await runTool(tool(net), { to: "(31) 99999-8888", text: "Oi" }, ctx)).ok).toBe(false);
      expect(ctx.waits).toHaveLength(1);
      expect(net.requests).toEqual([]);
    });

    it("on denial, sends nothing and guides the model", async () => {
      const ctx = await fixture("whatsapp negado", { onWait: humanDecides("denied") });
      const net = fakeFetch();
      const result = await runTool(tool(net), { text: "Oi" }, ctx);
      expect(result).toMatchObject({ ok: false, data: { outcome: "denied", decision: "denied" } });
      expect(result.message).toMatch(/approver declined/);
      expect(result.message).toMatch(/create_task/);
      expect(net.requests).toEqual([]);
    });

    it("after 3 denied requests in the same call, the fourth does not ask or notify the team (issue 273)", async () => {
      const ctx = await fixture("whatsapp negado demais", { onWait: humanDecides("denied") });
      const net = fakeFetch();
      for (let i = 0; i < MAX_WHATSAPP_APPROVALS_PER_CALL; i++) {
        expect((await runTool(tool(net), { text: `Oi ${i}` }, ctx)).message).toMatch(/approver declined/);
      }
      const notices = (await notificationsOf(app, ctx.organizationId)).length;
      expect(notices).toBeGreaterThan(0);

      const extra = await runTool(tool(net), { text: "Oi de novo" }, ctx);
      expect(extra).toMatchObject({ ok: false });
      expect(extra.message).toMatch(/limit of 3 approval requests/);
      expect(ctx.waits).toHaveLength(MAX_WHATSAPP_APPROVALS_PER_CALL);
      expect(await approvalsOf(ctx)).toHaveLength(MAX_WHATSAPP_APPROVALS_PER_CALL);
      expect(await notificationsOf(app, ctx.organizationId)).toHaveLength(notices);
      expect(net.requests).toEqual([]);
      // Count the requesting tool recorded in the event rather than the wording of the question.
      const requested = (await eventsOf(app, ctx.callId)).filter((event) => event.kind === "approval_requested");
      expect(requested.map((event) => event.payload.tool)).toEqual(["send_whatsapp", "send_whatsapp", "send_whatsapp"]);
    });

    it("on expiry, treats no answer as denial and sends nothing", async () => {
      const ctx = await fixture("whatsapp expirado", { onWait: async () => "expired" });
      const net = fakeFetch();
      const result = await runTool(tool(net), { text: "Oi" }, ctx);
      expect(result).toMatchObject({ ok: false, data: { outcome: "expired", decision: "denied" } });
      expect(result.message).toMatch(/No one approved the message in time/);
      expect((await approvalsOf(ctx))[0]?.status).toBe("expired");
      expect(net.requests).toEqual([]);
    });

    it("does not ask for approval when the connector already prevents sending", async () => {
      const ctx = await fixture("whatsapp sem conector e sem confianca", { connector: null });
      const net = fakeFetch();
      expect((await runTool(tool(net), { text: "Oi" }, ctx)).message).toMatch(/is not configured/);
      expect(ctx.waits).toEqual([]);
      expect(await approvalsOf(ctx)).toEqual([]);
    });

    it("a non-phone from_e164 is treated as an unidentified caller", async () => {
      const ctx = await fixture("whatsapp from invalido", { trust: true });
      await withSystem(app, (q) => q.exec("update calls set from_e164 = 'anonymous' where id = $1", [ctx.callId]));
      const net = fakeFetch();
      const result = await runTool(tool(net), { text: "Oi" }, ctx);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/has no identified number/);
      // Never use the raw value as a destination, even when it matches the argument.
      expect((await runTool(tool(net), { to: "anonymous", text: "Oi" }, ctx)).ok).toBe(false);
      expect(net.requests).toEqual([]);
    });
  });

  describe("per-call limit with parallel sends", () => {
    /** `fetch` falso que demora: deixa as chamadas paralelas se cruzarem, se pudessem. */
    function slow(): { fetch: typeof fetch; requests: number } {
      const state = { requests: 0, fetch: undefined as unknown as typeof fetch };
      state.fetch = async () => {
        state.requests += 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return new Response("ok");
      };
      return state;
    }

    it("with 4 recorded sends and 3 concurrent requests, sends exactly 1 and refuses 2", async () => {
      const ctx = await fixture("whatsapp paralelo", { trust: true });
      const fast = fakeFetch();
      for (let sent = 1; sent <= 4; sent++) expect((await runTool(tool(fast), { text: `mensagem ${sent}` }, ctx)).ok).toBe(true);

      const net = slow();
      const results = await Promise.all([1, 2, 3].map((n) => runTool(tool(net), { text: `paralela ${n}` }, ctx)));

      expect(results.map((result) => result.ok).sort()).toEqual([false, false, true]);
      expect(net.requests).toBe(1);
      for (const result of results.filter((entry) => !entry.ok)) expect(result.message).toMatch(/limit of 5 messages/);
    });

    it("counts a send already dispatched before tool_result is stored", async () => {
      const ctx = await fixture("whatsapp sem tool_result", { trust: true });
      const net = fakeFetch();
      const direct = tool(net);
      // Call `run` directly without `runTool` so no tool_result reaches the database, as in the interval
      // before the event is written.
      for (let sent = 1; sent <= 5; sent++) expect((await direct.run({ text: `mensagem ${sent}` }, ctx)).ok).toBe(true);
      expect((await direct.run({ text: "mensagem 6" }, ctx)).ok).toBe(false);
      expect(net.requests).toHaveLength(5);
    });

    it("keeps limits separate by call and does not block the queue on a failure", async () => {
      const first = await fixture("whatsapp fila a", { trust: true });
      const second = await fixture("whatsapp fila b", { trust: true });
      const failing = fakeFetch(() => new Response("no", { status: 500 }));
      const net = fakeFetch();
      const results = await Promise.all([runTool(tool(failing), { text: "falha" }, first), runTool(tool(net), { text: "ok 1" }, first), runTool(tool(net), { text: "ok 2" }, second)]);
      expect(results.map((result) => result.ok)).toEqual([false, true, true]);
    });
  });
});

describe("send_whatsapp through a QR-code-connected number (waha connector)", () => {
  const net = fakeFetch();
  const wahaTool = createSendWhatsApp({ fetch: net.fetch, lookup: fakeLookup(), secretKey: () => secretKey, waha: waha.options });
  /** A CALLER call with the `waha` connector stored and the organization’s session connected. */
  async function connected(label: string, options: { trust?: boolean; onWait?: Wait; stored?: unknown } = {}): Promise<FakeContext> {
    const ctx = await fixture(label, { connector: null, trust: options.trust, onWait: options.onWait });
    await putSetting(app, ctx.organizationId, "whatsapp.connector", options.stored ?? { type: "waha" }, false);
    waha.connect(wahaSessionName(ctx.organizationId), "553133330000");
    waha.contacts.set("5531999998888", "553199998888@c.us");
    waha.sent.length = 0;
    return ctx;
  }

  it("checks the number and sends to its canonical address using the organization’s session without contacting an external connector", async () => {
    const ctx = await connected("waha envia", { trust: true });
    expect(await runTool(wahaTool, { text: "Seu horário é amanhã às 10h." }, ctx)).toMatchObject({ ok: true, data: { to: CALLER } });
    expect(waha.sent).toEqual([{ session: wahaSessionName(ctx.organizationId), chatId: "553199998888@c.us", text: "Seu horário é amanhã às 10h." }]);
    expect(net.requests).toEqual([]);
  });

  it("ignores the connector’s saved URL and uses the installation WAHA endpoint", async () => {
    const ctx = await connected("waha url forjada", { trust: true, stored: { type: "waha", url: "https://evil.example.com", token: "x" } });
    expect((await runTool(wahaTool, { text: "Oi" }, ctx)).ok).toBe(true);
    expect(waha.sent).toHaveLength(1);
    expect(net.requests).toEqual([]);
  });

  it("still requires human approval for displayed caller ID and sends nothing on denial", async () => {
    const ctx = await connected("waha confirma", { onWait: humanDecides("denied") });
    const result = await runTool(wahaTool, { text: "Seu código é 4812." }, ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/approver declined/);
    expect(waha.sent).toEqual([]);
  });

  it("keeps destination rules and the 5-send per-call cap", async () => {
    const ctx = await connected("waha limites", { trust: true });
    expect((await runTool(wahaTool, { to: "+5511912345678", text: "terceiro" }, ctx)).message).toMatch(/this tool sends only to the caller or a teammate/);
    for (let sent = 1; sent <= 5; sent++) expect((await runTool(wahaTool, { text: `mensagem ${sent}` }, ctx)).ok).toBe(true);
    expect((await runTool(wahaTool, { text: "mensagem 6" }, ctx)).message).toMatch(/limit of 5 messages/);
    expect(waha.sent).toHaveLength(5);
  });

  it("an unregistered WhatsApp number leaves a clear timeline refusal without sending or consuming a slot", async () => {
    const ctx = await connected("waha sem whatsapp", { trust: true });
    waha.contacts.clear();
    const result = await runTool(wahaTool, { text: "Oi" }, ctx);
    expect(result).toEqual({ ok: false, message: expect.stringContaining(`${CALLER} is not registered with WhatsApp. Nothing was sent.`) as string });
    expect((await eventsOf(app, ctx.callId)).at(-1)?.payload).toMatchObject({ name: "send_whatsapp", ok: false, message: result.message });
    expect(waha.sent).toEqual([]);
  });

  it("a disconnected session records why sending failed without trying to reconnect", async () => {
    const ctx = await connected("waha caiu", { trust: true });
    const session = waha.sessions.get(wahaSessionName(ctx.organizationId));
    if (session) session.status = "FAILED";
    waha.requests.length = 0;
    const result = await runTool(wahaTool, { text: "Oi" }, ctx);
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/^The request could not be completed/) as string });
    expect((await eventsOf(app, ctx.callId)).at(-1)?.payload.error).toBe("The WhatsApp number of this installation is not connected (session is FAILED): connect it in Settings → WhatsApp");
    expect(waha.requests.map((request) => request.method)).toEqual(["GET"]);
    expect(waha.sent).toEqual([]);
  });

  it("continues sending if lookup is unavailable and records the unverified address in the timeline", async () => {
    const ctx = await connected("waha sem consulta", { trust: true });
    waha.override("GET /api/contacts/check-exists", { status: 400, body: { message: "Enable NOWEB store" } });
    const result = await runTool(wahaTool, { text: "Oi" }, ctx);
    waha.override("GET /api/contacts/check-exists", undefined);
    expect(result).toMatchObject({ ok: true, data: { to: CALLER, addressVerified: false } });
    expect(waha.sent).toEqual([{ session: wahaSessionName(ctx.organizationId), chatId: "5531999998888@c.us", text: "Oi" }]);
    expect((await eventsOf(app, ctx.callId)).at(-1)?.payload.message).toMatch(/could not verify the address for this number/);
  });

  it("without the installation key, reports the missing key and does not send", async () => {
    const ctx = await connected("waha sem chave", { trust: true });
    const result = await runTool(createSendWhatsApp({ secretKey: () => secretKey, waha: { apiKey: "" } }), { text: "Oi" }, ctx);
    expect(result.ok).toBe(false);
    expect((await eventsOf(app, ctx.callId)).at(-1)?.payload.error).toMatch(/has no WAHA key/);
  });
});

