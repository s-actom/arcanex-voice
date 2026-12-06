import { encryptSecret, withSystem, type ApprovalOutcome } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../core/test/helpers";
import { createFixture, eventsOf, fakeLookup, notificationsOf, putSetting, secretKey, type FakeContext } from "../../test/helpers";
import { fakeMcp, tool } from "../../test/mcp-server";
import { APPROVAL_DEFAULT_KEY } from "../approval";
import { runTool } from "../run-tool";
import requestApproval from "../tools/request_approval";
import type { Tool } from "../types";
import { mcpToolFingerprint } from "./client";
import { loadMcpServers, MCP_SERVERS_KEY, type McpToolSnapshot } from "./servers";
import { MAX_MCP_APPROVALS_PER_CALL, MAX_MCP_WRITES_PER_CALL, MCP_APPROVAL_BUDGET, MCP_APPROVAL_CAP_LINES, MCP_APPROVAL_TIMEOUT_SECONDS, MCP_APPROVAL_WAIT_LINES, mcpTools } from "./tool";

// Item 8, slice 8c: optional human approval per MCP tool (November 22, 2026 spec, section 5.5).

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const snapshot = (name: string, extra: Partial<McpToolSnapshot> = {}): McpToolSnapshot => {
  const base = tool(name);
  return { name, description: base.description, inputSchema: base.inputSchema, fingerprint: mcpToolFingerprint(base), allowed: true, writes: true, needsApproval: false, supported: true, ...extra };
};

const server = {
  slug: "erp",
  label: "ERP da loja",
  url: "https://mcp.example.com/mcp?key=na-url",
  secret: encryptSecret("Bearer s3cret", secretKey),
  fetchedAt: "2030-05-10T12:00:00.000Z",
  tools: [
    snapshot("abrir_chamado", { needsApproval: true }),
    snapshot("consultar_pedido"),
    snapshot("ver_estoque", { writes: false, needsApproval: true }),
    // A server may define an input with the same name as the setting. The model supplies the input and `run`
    // receives it.
    snapshot("agendar", {
      needsApproval: true,
      inputSchema: { type: "object", properties: { pedido: { type: "string" }, default_on_timeout: { type: "string" }, defaultOnTimeout: { type: "string" } }, required: ["pedido"] },
    }),
  ],
};

/** Add another server with approval enabled to prove the request cap spans servers. */
const crm = { ...server, slug: "crm", label: "CRM da loja", tools: [snapshot("criar_lead", { needsApproval: true })] };

type Wait = (approvalId: string, ctx: FakeContext) => Promise<ApprovalOutcome>;

/** An operator decides in the panel while the tool waits. */
const humanDecides =
  (decision: "approved" | "denied"): Wait =>
  async (approvalId, ctx) => {
    ctx.advance(20_000);
    await withSystem(app, (q) => q.exec("update approvals set status = $2, decided_at = $3 where id = $1", [approvalId, decision, ctx.clock.now()]));
    return decision;
  };
/** The deadline expires without a human response. */
const nobodyAnswers: Wait = async (_approvalId, ctx) => {
  ctx.advance(MCP_APPROVAL_TIMEOUT_SECONDS * 1000);
  return "expired";
};

async function setup(label: string, onWait: Wait | undefined, operatorDefault?: unknown, language = "pt-BR", registered: unknown[] = [server]) {
  const ctx = await createFixture(app, label, onWait ? { onWait } : {});
  ctx.language = language;
  await putSetting(app, ctx.organizationId, MCP_SERVERS_KEY, registered);
  if (operatorDefault !== undefined) await putSetting(app, ctx.organizationId, APPROVAL_DEFAULT_KEY, operatorDefault, false);
  const fake = fakeMcp({ call: () => ({ content: [{ type: "text", text: "Chamado 77 aberto" }] }) });
  const servers = await loadMcpServers(ctx.q, secretKey);
  const tools = new Map<string, Tool>(servers.flatMap((item) => mcpTools(item, { fetch: fake.fetch, lookup: fakeLookup() })).map((item) => [item.name, item]));
  const get = (name: string): Tool => {
    const found = tools.get(name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  };
  return { ctx, fake, get };
}

const calls = (fake: ReturnType<typeof fakeMcp>): number => fake.requests.filter((request) => request.rpc.method === "tools/call").length;

async function lastResult(ctx: FakeContext): Promise<Record<string, unknown>> {
  return (await eventsOf(app, ctx.callId)).filter((event) => event.kind === "tool_result").at(-1)?.payload ?? {};
}

const approvalRow = (id: string) =>
  withSystem(app, (q) => q.one<{ status: string; question: string; default_on_timeout: string; expires_at: Date }>("select status, question, default_on_timeout, expires_at from approvals where id = $1", [id]));

describe("MCP tool with approval enabled", () => {
  it("denial returns noEffect, restores the slot, skips tools/call, and gives the caller a spoken response", async () => {
    const { ctx, fake, get } = await setup("mcp aprov negada", humanDecides("denied"));
    const result = await runTool(get("erp__abrir_chamado"), { pedido: "1234" }, ctx);

    expect(result).toMatchObject({ ok: false, noEffect: true, data: { outcome: "denied", decision: "denied" } });
    expect(result.message).toMatch(/The approver declined/);
    expect(result.message).toMatch(/was not called/);
    expect(result.message).toMatch(/Tell the caller/);
    expect(calls(fake)).toBe(0);
    expect(fake.requests).toHaveLength(0);
    expect(await lastResult(ctx)).toMatchObject({ name: "erp__abrir_chamado", ok: false, budget: "mcp:erp" });
    expect(await lastResult(ctx)).not.toHaveProperty("spent");
    // The caller hears a response while waiting.
    expect(ctx.said).toEqual([MCP_APPROVAL_WAIT_LINES["pt-BR"]]);
  });

  it("names the tool as <slug>__<name>, shows the inputs, and omits the server address", async () => {
    const { ctx, get } = await setup("mcp aprov pedido", humanDecides("denied"));
    await runTool(get("erp__abrir_chamado"), { pedido: "1234" }, ctx);

    const requested = (await eventsOf(app, ctx.callId)).find((event) => event.kind === "approval_requested");
    expect(requested?.payload).toMatchObject({ tool: "erp__abrir_chamado" });
    const row = await approvalRow(ctx.waits[0]?.approvalId ?? "");
    expect(row?.question).toContain('"abrir_chamado"');
    expect(row?.question).toContain('"ERP da loja"');
    expect(row?.question).toContain('{"pedido":"1234"}');
    expect(JSON.stringify(requested?.payload)).not.toContain("na-url");
    expect(row?.question).not.toContain("na-url");
    expect(ctx.waits[0]?.timeoutMs).toBe(MCP_APPROVAL_TIMEOUT_SECONDS * 1000);
  });

  it("approval calls tools/call on the server and consumes the slot", async () => {
    const { ctx, fake, get } = await setup("mcp aprov aprovada", humanDecides("approved"));
    const result = await runTool(get("erp__abrir_chamado"), { pedido: "1234" }, ctx);

    expect(result).toMatchObject({ ok: true, data: { text: "Chamado 77 aberto" } });
    expect(calls(fake)).toBe(1);
    expect(await lastResult(ctx)).toMatchObject({ ok: true, spent: true, budget: "mcp:erp" });
  });

  it("on timeout without an operator default, denies with noEffect without sending tools/call", async () => {
    const { ctx, fake, get } = await setup("mcp aprov vencida sem ajuste", nobodyAnswers);
    const result = await runTool(get("erp__abrir_chamado"), { pedido: "1234" }, ctx);

    expect(result).toMatchObject({ ok: false, noEffect: true, data: { outcome: "expired", decision: "denied" } });
    expect(result.message).toMatch(/No one responded in time/);
    expect(result.message).toMatch(/was not called/);
    expect(calls(fake)).toBe(0);
    expect(await lastResult(ctx)).not.toHaveProperty("spent");
    expect(await approvalRow(ctx.waits[0]?.approvalId ?? "")).toMatchObject({ status: "expired", default_on_timeout: "denied" });
  });

  // Read the operator default from `approvals.default_on_timeout`. Testing approve and deny catches any
  // fixed default.
  it.each([
    ["denied", "denied", 0],
    ["approved", "approved", 1],
  ] as const)("on timeout with the operator default %s, applies %s", async (operatorDefault, decision, served) => {
    const { ctx, fake, get } = await setup(`mcp aprov vencida operador ${operatorDefault}`, nobodyAnswers, operatorDefault);
    const result = await runTool(get("erp__abrir_chamado"), { pedido: "1234" }, ctx);

    const decided = (await eventsOf(app, ctx.callId)).find((event) => event.kind === "approval_decided");
    expect(decided?.payload).toMatchObject({ outcome: "expired", decision });
    expect(calls(fake)).toBe(served);
    expect(result.ok).toBe(decision === "approved");
    expect(result.noEffect).toBe(decision === "denied" ? true : undefined);
    expect(await approvalRow(ctx.waits[0]?.approvalId ?? "")).toMatchObject({ status: "expired", default_on_timeout: operatorDefault });
  });

  it("does not let a model argument override the operator’s default denial", async () => {
    const { ctx, fake, get } = await setup("mcp aprov modelo", nobodyAnswers, "denied");
    const result = await runTool(get("erp__agendar"), { pedido: "1234", default_on_timeout: "approved", defaultOnTimeout: "approved" }, ctx);

    expect(result).toMatchObject({ ok: false, noEffect: true, data: { decision: "denied" } });
    expect(calls(fake)).toBe(0);
  });

  it("denial restores the server call slot so approved requests still reach the server within the request cap", async () => {
    const answers: ("approved" | "denied")[] = ["denied", "approved", "approved"];
    const { ctx, fake, get } = await setup("mcp aprov vaga do servidor", (approvalId, current) => humanDecides(answers.shift() ?? "denied")(approvalId, current));
    expect(await runTool(get("erp__abrir_chamado"), { pedido: "0" }, ctx)).toMatchObject({ noEffect: true });
    for (let i = 1; i < MAX_MCP_APPROVALS_PER_CALL; i += 1) expect(await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx)).toMatchObject({ ok: true });
    expect(calls(fake)).toBe(MAX_MCP_APPROVALS_PER_CALL - 1);
    // Only approved requests consumed server slots.
    const results = (await eventsOf(app, ctx.callId)).filter((event) => event.kind === "tool_result").map((event) => event.payload);
    expect(results.filter((payload) => payload.spent === true)).toHaveLength(MAX_MCP_APPROVALS_PER_CALL - 1);
  });

  it("also requires approval for read-only tools", async () => {
    const { ctx, fake, get } = await setup("mcp aprov leitura", humanDecides("denied"));
    expect(await runTool(get("erp__ver_estoque"), { pedido: "1" }, ctx)).toMatchObject({ ok: false, noEffect: true });
    expect(calls(fake)).toBe(0);
    expect(await lastResult(ctx)).toMatchObject({ budget: "mcp:erp:leitura" });
    expect(await lastResult(ctx)).not.toHaveProperty("spent");
  });

  it.each([
    ["en-US", "en"],
    ["es", "es"],
  ] as const)("the wait prompt uses the agent’s language (%s)", async (language, spoken) => {
    const { ctx, get } = await setup(`mcp aprov idioma ${language}`, humanDecides("denied"), undefined, language);
    await runTool(get("erp__abrir_chamado"), { pedido: "1" }, ctx);
    expect(ctx.said).toEqual([MCP_APPROVAL_WAIT_LINES[spoken]]);
  });
});

describe("MCP tool with approval disabled", () => {
  it("needsApproval: false calls the server without asking for approval, as in slice 8a", async () => {
    // Without `onWait`, the stub context throws if anyone waits for approval.
    const { ctx, fake, get } = await setup("mcp sem aprov", undefined, "denied");
    const result = await runTool(get("erp__consultar_pedido"), { pedido: "1234" }, ctx);

    expect(result).toMatchObject({ ok: true, data: { text: "Chamado 77 aberto" } });
    expect(calls(fake)).toBe(1);
    expect(ctx.waits).toHaveLength(0);
    expect(ctx.said).toEqual([]);
    expect((await eventsOf(app, ctx.callId)).some((event) => event.kind === "approval_requested")).toBe(false);
  });
});

describe("MCP approval request cap (decision B, November 29)", () => {
  const requestedOf = async (ctx: FakeContext) => (await eventsOf(app, ctx.callId)).filter((event) => event.kind === "approval_requested");

  it("counts denied requests toward the cap, so the fourth after 3 denials asks nobody, skips the server, and returns noEffect with spoken feedback", async () => {
    const { ctx, fake, get } = await setup("mcp teto negadas", humanDecides("denied"));
    for (let i = 0; i < MAX_MCP_APPROVALS_PER_CALL; i += 1) expect(await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx)).toMatchObject({ noEffect: true, data: { outcome: "denied" } });
    const notices = (await notificationsOf(app, ctx.organizationId)).length;
    expect(notices).toBeGreaterThan(0);

    const extra = await runTool(get("erp__abrir_chamado"), { pedido: "4" }, ctx);
    expect(extra).toMatchObject({ ok: false, noEffect: true });
    expect(extra).not.toHaveProperty("data");
    expect(extra.message).toContain(MCP_APPROVAL_CAP_LINES["pt-BR"]);
    expect(extra.message).toMatch(/was not called/);
    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(await notificationsOf(app, ctx.organizationId)).toHaveLength(notices);
    expect(calls(fake)).toBe(0);
    const requested = await requestedOf(ctx);
    expect(requested).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(requested.map((event) => event.payload.budget)).toEqual(Array(MAX_MCP_APPROVALS_PER_CALL).fill(MCP_APPROVAL_BUDGET));
    // Denying a request at the cap does not consume a server call slot.
    expect(await lastResult(ctx)).not.toHaveProperty("spent");
  });

  it("counts approved and expired requests toward the cap too", async () => {
    const answers: Wait[] = [humanDecides("approved"), nobodyAnswers, humanDecides("approved")];
    const { ctx, fake, get } = await setup("mcp teto aprovadas", (approvalId, current) => (answers.shift() ?? humanDecides("approved"))(approvalId, current));
    for (let i = 0; i < MAX_MCP_APPROVALS_PER_CALL; i += 1) await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx);
    expect(calls(fake)).toBe(2);
    expect(await runTool(get("erp__abrir_chamado"), { pedido: "4" }, ctx)).toMatchObject({ ok: false, noEffect: true });
    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(calls(fake)).toBe(2);
  });

  it("shares the 3 slots across read, write, and other-server tools", async () => {
    const { ctx, fake, get } = await setup("mcp teto soma", humanDecides("denied"), undefined, "pt-BR", [server, crm]);
    await runTool(get("erp__abrir_chamado"), { pedido: "1" }, ctx);
    await runTool(get("erp__ver_estoque"), { pedido: "1" }, ctx);
    await runTool(get("crm__criar_lead"), { pedido: "1" }, ctx);
    for (const name of ["erp__abrir_chamado", "erp__ver_estoque", "erp__agendar", "crm__criar_lead"]) {
      const result = await runTool(get(name), { pedido: "2" }, ctx);
      expect(result.message).toContain(MCP_APPROVAL_CAP_LINES["pt-BR"]);
    }
    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(calls(fake)).toBe(0);
  });

  it("keeps all 5 server write slots available for a tool on the same server without approval enabled", async () => {
    const { ctx, fake, get } = await setup("mcp teto escritas intactas", humanDecides("denied"));
    for (let i = 0; i <= MAX_MCP_APPROVALS_PER_CALL; i += 1) expect(await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx)).toMatchObject({ noEffect: true });
    expect(calls(fake)).toBe(0);

    for (let i = 0; i < MAX_MCP_WRITES_PER_CALL; i += 1) expect(await runTool(get("erp__consultar_pedido"), { pedido: String(i) }, ctx)).toMatchObject({ ok: true });
    expect(calls(fake)).toBe(MAX_MCP_WRITES_PER_CALL);
    // The sixth write hits the server limit rather than the approval request cap.
    const sixth = await runTool(get("erp__consultar_pedido"), { pedido: "6" }, ctx);
    expect(sixth.ok).toBe(false);
    expect(sixth.message).not.toContain(MCP_APPROVAL_CAP_LINES["pt-BR"]);
    expect(calls(fake)).toBe(MAX_MCP_WRITES_PER_CALL);
  });

  it("with 5 parallel requests, asks for approval on exactly 3", async () => {
    const { ctx, fake, get } = await setup("mcp teto paralelo", humanDecides("denied"));
    const results = await Promise.all([0, 1, 2, 3, 4].map((i) => runTool(get(i % 2 === 0 ? "erp__abrir_chamado" : "erp__agendar"), { pedido: String(i) }, ctx)));

    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(await requestedOf(ctx)).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(results.filter((result) => result.message.includes(MCP_APPROVAL_CAP_LINES["pt-BR"]))).toHaveLength(5 - MAX_MCP_APPROVALS_PER_CALL);
    expect(calls(fake)).toBe(0);
  });

  // Another call reserving approval flushes an inactive call from memory. When the original call requests
  // approval again, derive its count from the database instead of starting from zero (Verifier 2 probe,
  // DESA-578).
  async function forgotten(label: string) {
    const x = await setup(`${label} x`, humanDecides("denied"));
    for (let i = 0; i < MAX_MCP_APPROVALS_PER_CALL - 1; i += 1) await runTool(x.get("erp__abrir_chamado"), { pedido: String(i) }, x.ctx);
    const y = await setup(`${label} y`, humanDecides("denied"));
    y.ctx.advance(10 * 60_000);
    await runTool(y.get("erp__abrir_chamado"), { pedido: "y" }, y.ctx);
    x.ctx.advance(10 * 60_000);
    return x;
  }

  it("counts prior approvals from the database after dropping the call from memory, leaving only 1 slot", async () => {
    const { ctx, get } = await forgotten("mcp teto esquecida");
    expect(await runTool(get("erp__abrir_chamado"), { pedido: "8" }, ctx)).toMatchObject({ noEffect: true, data: { outcome: "denied" } });
    expect((await runTool(get("erp__abrir_chamado"), { pedido: "9" }, ctx)).message).toContain(MCP_APPROVAL_CAP_LINES["pt-BR"]);
    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
  });

  it("asks only once when 2 requests race after the call was removed from memory", async () => {
    const { ctx, get } = await forgotten("mcp teto esquecida paralelo");
    const results = await Promise.all([8, 9].map((i) => runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx)));
    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(results.filter((result) => result.message.includes(MCP_APPROVAL_CAP_LINES["pt-BR"]))).toHaveLength(1);
  });

  it("counts MCP and request_approval separately so 3 requests in one do not consume the other’s slots", async () => {
    const { ctx, get } = await setup("mcp teto request_approval", humanDecides("denied"));
    for (let i = 0; i < MAX_MCP_APPROVALS_PER_CALL; i += 1) await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx);
    expect(await runTool(requestApproval, { question: "Posso dar desconto?", context: "Cliente antigo." }, ctx)).toMatchObject({ ok: true });
    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL + 1);

    const other = await setup("mcp teto request_approval antes", humanDecides("denied"));
    for (let i = 0; i < MAX_MCP_APPROVALS_PER_CALL; i += 1) await runTool(requestApproval, { question: `Pergunta ${i}?`, context: "Contexto." }, other.ctx);
    expect(await runTool(other.get("erp__abrir_chamado"), { pedido: "1" }, other.ctx)).toMatchObject({ noEffect: true, data: { outcome: "denied" } });
    expect(other.ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL + 1);
  });

  it.each([
    ["en-US", "en"],
    ["es", "es"],
  ] as const)("the cap prompt uses the agent’s language (%s)", async (language, spoken) => {
    const { ctx, get } = await setup(`mcp teto idioma ${language}`, humanDecides("denied"), undefined, language);
    for (let i = 0; i < MAX_MCP_APPROVALS_PER_CALL; i += 1) await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx);
    const extra = await runTool(get("erp__abrir_chamado"), { pedido: "4" }, ctx);
    expect(extra.message).toContain(MCP_APPROVAL_CAP_LINES[spoken]);
    expect(extra.message).not.toContain(MCP_APPROVAL_CAP_LINES["pt-BR"]);
  });
});
