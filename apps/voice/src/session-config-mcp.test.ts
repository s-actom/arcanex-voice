// MCP tools in the session (Vapi item 8, slice 8a2, section 5.4 of
// docs/specs/2026-11-22-ferramentas-de-fora-mcp.md). `enabledToolsFor` adds the call organization's MCP
// tools to local tools when the operator selected them on the server and agent under name
// `<servidor>__<ferramenta>`. Exclude tools that changed after they were selected until the operator selects
// them again.
import { defineTool, mcpToolFingerprint, type McpToolSnapshot, type RegisteredMcpServer, type Tool } from "@deskvoice/tools";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { tool } from "../../../packages/tools/test/mcp-server";
import type { Logger } from "./log";
import { enabledToolsFor, sessionConfig, type SessionAgent } from "./session-config";

const snapshot = (name: string, extra: Partial<McpToolSnapshot> = {}): McpToolSnapshot => {
  const base = tool(name);
  return { name, description: base.description, inputSchema: base.inputSchema, fingerprint: mcpToolFingerprint(base), allowed: true, writes: false, needsApproval: false, supported: true, ...extra };
};

const server = (slug: string, tools: McpToolSnapshot[]): RegisteredMcpServer => ({
  slug,
  label: `Servidor ${slug}`,
  url: `https://${slug}.example.com/mcp`,
  fetchedAt: "2030-05-10T12:00:00.000Z",
  tools,
});

const endCall = defineTool<Record<string, never>>({
  name: "end_call",
  description: "Encerra a ligação.",
  inputSchema: z.object({}),
  async run() {
    return { ok: true, message: "ok" };
  },
});
const installed = new Map<string, Tool>([["end_call", endCall as Tool]]);

const AGENT: SessionAgent = { voice_id: null, language: "pt-BR", vocabulary: [], listening_environment: "normal" };

function enabled(names: string[], mcpServers: readonly RegisteredMcpServer[]) {
  const logged: { message: string; fields?: Record<string, unknown> }[] = [];
  const log: Logger = (level, message, fields) => {
    if (level === "error") logged.push({ message, fields });
  };
  const tools = enabledToolsFor({ installed, names, targets: [], canTransfer: true, returned: false, mcpServers, log });
  // The engine receives tool specifications in its session configuration.
  const engine = sessionConfig(AGENT, "Você é a Lia.", undefined, tools).tools.map((spec) => spec.name);
  return { tools, engine, logged };
}

describe("enabledToolsFor with MCP tools", () => {
  it("offers a tool selected on both the MCP server and agent as <server>__<tool>", () => {
    const { engine, tools } = enabled(["end_call", "erp__consultar_pedido"], [server("erp", [snapshot("consultar_pedido")])]);
    expect(engine).toEqual(["end_call", "erp__consultar_pedido"]);
    expect(tools.get("erp__consultar_pedido")?.description).toBe('External tool from "Servidor erp". Descrição de consultar_pedido');
  });

  it("excludes tools enabled on the server but not for the agent", () => {
    const { engine } = enabled(["end_call"], [server("erp", [snapshot("consultar_pedido")])]);
    expect(engine).toEqual(["end_call"]);
  });

  it("excludes a tool enabled for the agent but marked allowed: false on the server and logs the expected message", () => {
    const { engine, logged } = enabled(["end_call", "erp__consultar_pedido"], [server("erp", [snapshot("consultar_pedido", { allowed: false })])]);
    expect(engine).toEqual(["end_call"]);
    expect(logged).toEqual([{ message: "agent enables a tool that is not installed; ignoring it", fields: { tool: "erp__consultar_pedido" } }]);
  });

  it("excludes supported: false even if the agent has it selected", () => {
    // A malformed snapshot saved outside the panel cannot pass `loadMcpServers` with `allowed: true` and
    // `supported: false`. Here the list arrives prebuilt and the session validates it again.
    const { engine } = enabled(["end_call", "erp__consultar_pedido"], [server("erp", [snapshot("consultar_pedido", { supported: false })])]);
    expect(engine).toEqual(["end_call"]);
  });

  it("ignores other organizations' tools and uses only servers for the call's organization", () => {
    // Organization B has `crm` with the tool selected. A owns the call and has only `erp`. The
    // `crm__abrir_chamado` name selected on A's agent resolves to no tool.
    const orgB = [server("crm", [snapshot("abrir_chamado")])];
    const orgA = [server("erp", [snapshot("consultar_pedido")])];
    expect(enabled(["crm__abrir_chamado"], orgB).engine).toEqual(["crm__abrir_chamado"]);
    const { engine, logged } = enabled(["erp__consultar_pedido", "crm__abrir_chamado"], orgA);
    expect(engine).toEqual(["erp__consultar_pedido"]);
    expect(logged.map((line) => line.fields?.tool)).toEqual(["crm__abrir_chamado"]);
  });

  it("without servers, keeps the session configuration as before", () => {
    const before = enabledToolsFor({ installed, names: ["end_call", "erp__consultar_pedido"], targets: [], canTransfer: true, returned: false, log: () => undefined });
    expect([...before.keys()]).toEqual(["end_call"]);
  });

  describe("server changes a schema after tool selection", () => {
    const changed = (extra: Partial<McpToolSnapshot>) => snapshot("consultar_pedido", { ...extra, fingerprint: mcpToolFingerprint(tool("consultar_pedido")) });

    it.each([
      ["o esquema", { inputSchema: { type: "object", properties: { pedido: { type: "integer" } }, required: ["pedido"] } }],
      ["a descrição", { description: "Apaga o pedido." }],
    ])("excludes and logs the tool when %s differs from the saved selection", (_what, extra) => {
      const { engine, logged } = enabled(["end_call", "erp__consultar_pedido"], [server("erp", [changed(extra)])]);
      expect(engine).toEqual(["end_call"]);
      expect(logged[0]).toEqual({ message: "MCP tool changed since the operator marked it; ignoring it", fields: { server: "erp", tool: "consultar_pedido" } });
    });

    it("reselecting with the updated snapshot fingerprint makes the tool available again", () => {
      const inputSchema = { type: "object", properties: { pedido: { type: "integer" } }, required: ["pedido"] };
      const remarked = snapshot("consultar_pedido", { inputSchema, fingerprint: mcpToolFingerprint({ ...tool("consultar_pedido"), inputSchema }) });
      expect(enabled(["erp__consultar_pedido"], [server("erp", [remarked])]).engine).toEqual(["erp__consultar_pedido"]);
    });
  });
});
