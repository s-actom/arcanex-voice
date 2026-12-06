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

// Fatia 8c do item 8: a aprovação humana opcional por ferramenta MCP (spec 2026-11-22, 5.5).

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
    // Um servidor pode ter um campo com o mesmo nome do ajuste: o modelo o preenche, e ele chega ao `run`.
    snapshot("agendar", {
      needsApproval: true,
      inputSchema: { type: "object", properties: { pedido: { type: "string" }, default_on_timeout: { type: "string" }, defaultOnTimeout: { type: "string" } }, required: ["pedido"] },
    }),
  ],
};

/** Um segundo servidor com aprovação: o teto de pedidos soma todos. */
const crm = { ...server, slug: "crm", label: "CRM da loja", tools: [snapshot("criar_lead", { needsApproval: true })] };

type Wait = (approvalId: string, ctx: FakeContext) => Promise<ApprovalOutcome>;

/** Um humano decide pelo painel enquanto a ferramenta espera. */
const humanDecides =
  (decision: "approved" | "denied"): Wait =>
  async (approvalId, ctx) => {
    ctx.advance(20_000);
    await withSystem(app, (q) => q.exec("update approvals set status = $2, decided_at = $3 where id = $1", [approvalId, decision, ctx.clock.now()]));
    return decision;
  };
/** Ninguém responde: o prazo passa. */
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

describe("ferramenta MCP com aprovação ligada", () => {
  it("negada: noEffect, a vaga volta, o servidor não recebe tools/call e há frase para quem está na linha", async () => {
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
    // Enquanto espera, a linha não fica muda.
    expect(ctx.said).toEqual([MCP_APPROVAL_WAIT_LINES["pt-BR"]]);
  });

  it("o pedido nomeia a ferramenta como <slug>__<nome>, mostra os dados e não leva o endereço do servidor", async () => {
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

  it("aprovada: o servidor recebe o tools/call e a vaga é gasta", async () => {
    const { ctx, fake, get } = await setup("mcp aprov aprovada", humanDecides("approved"));
    const result = await runTool(get("erp__abrir_chamado"), { pedido: "1234" }, ctx);

    expect(result).toMatchObject({ ok: true, data: { text: "Chamado 77 aberto" } });
    expect(calls(fake)).toBe(1);
    expect(await lastResult(ctx)).toMatchObject({ ok: true, spent: true, budget: "mcp:erp" });
  });

  it("vencida sem ajuste do operador: vale negar, noEffect, e o servidor não recebe tools/call", async () => {
    const { ctx, fake, get } = await setup("mcp aprov vencida sem ajuste", nobodyAnswers);
    const result = await runTool(get("erp__abrir_chamado"), { pedido: "1234" }, ctx);

    expect(result).toMatchObject({ ok: false, noEffect: true, data: { outcome: "expired", decision: "denied" } });
    expect(result.message).toMatch(/No one responded in time/);
    expect(result.message).toMatch(/was not called/);
    expect(calls(fake)).toBe(0);
    expect(await lastResult(ctx)).not.toHaveProperty("spent");
    expect(await approvalRow(ctx.waits[0]?.approvalId ?? "")).toMatchObject({ status: "expired", default_on_timeout: "denied" });
  });

  // A fonte do padrão é o `approvals.default_on_timeout` do operador. Os dois sentidos juntos quebram
  // com qualquer outra fonte: um valor fixo erra um deles.
  it.each([
    ["denied", "denied", 0],
    ["approved", "approved", 1],
  ] as const)("vencida com o operador em %s: vale %s", async (operatorDefault, decision, served) => {
    const { ctx, fake, get } = await setup(`mcp aprov vencida operador ${operatorDefault}`, nobodyAnswers, operatorDefault);
    const result = await runTool(get("erp__abrir_chamado"), { pedido: "1234" }, ctx);

    const decided = (await eventsOf(app, ctx.callId)).find((event) => event.kind === "approval_decided");
    expect(decided?.payload).toMatchObject({ outcome: "expired", decision });
    expect(calls(fake)).toBe(served);
    expect(result.ok).toBe(decision === "approved");
    expect(result.noEffect).toBe(decision === "denied" ? true : undefined);
    expect(await approvalRow(ctx.waits[0]?.approvalId ?? "")).toMatchObject({ status: "expired", default_on_timeout: operatorDefault });
  });

  it("o modelo não escolhe o padrão: um argumento pedindo aprovar não muda o negar do operador", async () => {
    const { ctx, fake, get } = await setup("mcp aprov modelo", nobodyAnswers, "denied");
    const result = await runTool(get("erp__agendar"), { pedido: "1234", default_on_timeout: "approved", defaultOnTimeout: "approved" }, ctx);

    expect(result).toMatchObject({ ok: false, noEffect: true, data: { decision: "denied" } });
    expect(calls(fake)).toBe(0);
  });

  it("a negativa devolve a vaga de chamadas do servidor: negadas e aprovadas dentro do teto de pedidos chegam ao servidor", async () => {
    const answers: ("approved" | "denied")[] = ["denied", "approved", "approved"];
    const { ctx, fake, get } = await setup("mcp aprov vaga do servidor", (approvalId, current) => humanDecides(answers.shift() ?? "denied")(approvalId, current));
    expect(await runTool(get("erp__abrir_chamado"), { pedido: "0" }, ctx)).toMatchObject({ noEffect: true });
    for (let i = 1; i < MAX_MCP_APPROVALS_PER_CALL; i += 1) expect(await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx)).toMatchObject({ ok: true });
    expect(calls(fake)).toBe(MAX_MCP_APPROVALS_PER_CALL - 1);
    // Só as aprovadas gastaram a vaga do servidor.
    const results = (await eventsOf(app, ctx.callId)).filter((event) => event.kind === "tool_result").map((event) => event.payload);
    expect(results.filter((payload) => payload.spent === true)).toHaveLength(MAX_MCP_APPROVALS_PER_CALL - 1);
  });

  it("vale também para a que só lê", async () => {
    const { ctx, fake, get } = await setup("mcp aprov leitura", humanDecides("denied"));
    expect(await runTool(get("erp__ver_estoque"), { pedido: "1" }, ctx)).toMatchObject({ ok: false, noEffect: true });
    expect(calls(fake)).toBe(0);
    expect(await lastResult(ctx)).toMatchObject({ budget: "mcp:erp:leitura" });
    expect(await lastResult(ctx)).not.toHaveProperty("spent");
  });

  it.each([
    ["en-US", "en"],
    ["es", "es"],
  ] as const)("a frase de espera sai no idioma do agente (%s)", async (language, spoken) => {
    const { ctx, get } = await setup(`mcp aprov idioma ${language}`, humanDecides("denied"), undefined, language);
    await runTool(get("erp__abrir_chamado"), { pedido: "1" }, ctx);
    expect(ctx.said).toEqual([MCP_APPROVAL_WAIT_LINES[spoken]]);
  });
});

describe("ferramenta MCP com aprovação desligada", () => {
  it("needsApproval: false não pergunta a ninguém e chama o servidor, como na 8a", async () => {
    // Sem `onWait`, o contexto falso lança se alguém esperar aprovação.
    const { ctx, fake, get } = await setup("mcp sem aprov", undefined, "denied");
    const result = await runTool(get("erp__consultar_pedido"), { pedido: "1234" }, ctx);

    expect(result).toMatchObject({ ok: true, data: { text: "Chamado 77 aberto" } });
    expect(calls(fake)).toBe(1);
    expect(ctx.waits).toHaveLength(0);
    expect(ctx.said).toEqual([]);
    expect((await eventsOf(app, ctx.callId)).some((event) => event.kind === "approval_requested")).toBe(false);
  });
});

describe("o teto de pedidos de aprovação das MCP (decisão B de 29/11)", () => {
  const requestedOf = async (ctx: FakeContext) => (await eventsOf(app, ctx.callId)).filter((event) => event.kind === "approval_requested");

  it("negar gasta o teto: depois de 3 pedidos negados, o 4º não pergunta a ninguém, não chama o servidor e devolve noEffect com a frase", async () => {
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
    // A recusa do teto não gasta a vaga de chamadas do servidor.
    expect(await lastResult(ctx)).not.toHaveProperty("spent");
  });

  it("o pedido aprovado também gasta o teto, e o vencido também", async () => {
    const answers: Wait[] = [humanDecides("approved"), nobodyAnswers, humanDecides("approved")];
    const { ctx, fake, get } = await setup("mcp teto aprovadas", (approvalId, current) => (answers.shift() ?? humanDecides("approved"))(approvalId, current));
    for (let i = 0; i < MAX_MCP_APPROVALS_PER_CALL; i += 1) await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx);
    expect(calls(fake)).toBe(2);
    expect(await runTool(get("erp__abrir_chamado"), { pedido: "4" }, ctx)).toMatchObject({ ok: false, noEffect: true });
    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(calls(fake)).toBe(2);
  });

  it("soma todas as ferramentas e todos os servidores: a que escreve, a que só lê e a de outro servidor dividem as 3 vagas", async () => {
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

  it("as 5 vagas de escrita do servidor seguem intactas para uma ferramenta sem aprovação do mesmo servidor", async () => {
    const { ctx, fake, get } = await setup("mcp teto escritas intactas", humanDecides("denied"));
    for (let i = 0; i <= MAX_MCP_APPROVALS_PER_CALL; i += 1) expect(await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx)).toMatchObject({ noEffect: true });
    expect(calls(fake)).toBe(0);

    for (let i = 0; i < MAX_MCP_WRITES_PER_CALL; i += 1) expect(await runTool(get("erp__consultar_pedido"), { pedido: String(i) }, ctx)).toMatchObject({ ok: true });
    expect(calls(fake)).toBe(MAX_MCP_WRITES_PER_CALL);
    // A 6ª escrita esbarra no teto do servidor, e não no de pedidos.
    const sixth = await runTool(get("erp__consultar_pedido"), { pedido: "6" }, ctx);
    expect(sixth.ok).toBe(false);
    expect(sixth.message).not.toContain(MCP_APPROVAL_CAP_LINES["pt-BR"]);
    expect(calls(fake)).toBe(MAX_MCP_WRITES_PER_CALL);
  });

  it("pedidos em paralelo não passam juntos: de 5 ao mesmo tempo, exatamente 3 perguntam", async () => {
    const { ctx, fake, get } = await setup("mcp teto paralelo", humanDecides("denied"));
    const results = await Promise.all([0, 1, 2, 3, 4].map((i) => runTool(get(i % 2 === 0 ? "erp__abrir_chamado" : "erp__agendar"), { pedido: String(i) }, ctx)));

    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(await requestedOf(ctx)).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(results.filter((result) => result.message.includes(MCP_APPROVAL_CAP_LINES["pt-BR"]))).toHaveLength(5 - MAX_MCP_APPROVALS_PER_CALL);
    expect(calls(fake)).toBe(0);
  });

  // A entrada em memória de uma ligação parada é esquecida quando outra ligação reserva um pedido. A
  // que volta a pedir conta pelo banco, e não do zero: a sondagem do Verificador 2 (DESA-578).
  async function forgotten(label: string) {
    const x = await setup(`${label} x`, humanDecides("denied"));
    for (let i = 0; i < MAX_MCP_APPROVALS_PER_CALL - 1; i += 1) await runTool(x.get("erp__abrir_chamado"), { pedido: String(i) }, x.ctx);
    const y = await setup(`${label} y`, humanDecides("denied"));
    y.ctx.advance(10 * 60_000);
    await runTool(y.get("erp__abrir_chamado"), { pedido: "y" }, y.ctx);
    x.ctx.advance(10 * 60_000);
    return x;
  }

  it("a ligação esquecida na memória volta contando pelo banco: só cabe 1 pedido", async () => {
    const { ctx, get } = await forgotten("mcp teto esquecida");
    expect(await runTool(get("erp__abrir_chamado"), { pedido: "8" }, ctx)).toMatchObject({ noEffect: true, data: { outcome: "denied" } });
    expect((await runTool(get("erp__abrir_chamado"), { pedido: "9" }, ctx)).message).toContain(MCP_APPROVAL_CAP_LINES["pt-BR"]);
    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
  });

  it("a ligação esquecida na memória, com 2 pedidos em paralelo: só 1 pergunta", async () => {
    const { ctx, get } = await forgotten("mcp teto esquecida paralelo");
    const results = await Promise.all([8, 9].map((i) => runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx)));
    expect(ctx.waits).toHaveLength(MAX_MCP_APPROVALS_PER_CALL);
    expect(results.filter((result) => result.message.includes(MCP_APPROVAL_CAP_LINES["pt-BR"]))).toHaveLength(1);
  });

  it("à parte do request_approval: 3 pedidos dele não tiram vaga das MCP, nem as MCP tiram a dele", async () => {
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
  ] as const)("a frase do teto sai no idioma do agente (%s)", async (language, spoken) => {
    const { ctx, get } = await setup(`mcp teto idioma ${language}`, humanDecides("denied"), undefined, language);
    for (let i = 0; i < MAX_MCP_APPROVALS_PER_CALL; i += 1) await runTool(get("erp__abrir_chamado"), { pedido: String(i) }, ctx);
    const extra = await runTool(get("erp__abrir_chamado"), { pedido: "4" }, ctx);
    expect(extra.message).toContain(MCP_APPROVAL_CAP_LINES[spoken]);
    expect(extra.message).not.toContain(MCP_APPROVAL_CAP_LINES["pt-BR"]);
  });
});
