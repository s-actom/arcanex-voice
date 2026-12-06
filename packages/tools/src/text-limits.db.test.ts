import { withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { openTestDbs } from "../../core/test/helpers";
import { createFixture, eventsOf, notificationsOf, type FakeContext } from "../test/helpers";
import { runTool, toolCalledArgs } from "./run-tool";
import { TEXT_MAX, TOOL_CALLED_ARGS_MAX } from "./text-limits";
import createTask from "./tools/create_task";
import endCall from "./tools/end_call";
import notifyHuman from "./tools/notify_human";
import requestApproval from "./tools/request_approval";
import transferToHuman from "./tools/transfer_to_human";
import type { Tool } from "./types";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const long = (n: number, char = "a"): string => char.repeat(n);

/**
 * Use literal contract values in tests so changing a production constant fails the direct check and both N
 * and N+1 cases.
 */
const CONTRACT = { notifyMessage: 1000, approvalQuestion: 300, approvalContext: 1000, taskDetails: 2000, transferReason: 300, transferSummary: 2000, endCallReason: 300 };
const ARGS_MAX = 16000;

const approvalExpires = async (_approvalId: string, ctx: FakeContext) => {
  ctx.advance(45_000);
  return "expired" as const;
};

/** Read the accepted text where the tool’s effect wrote it. */
const cases = [
  {
    tool: notifyHuman,
    field: "message",
    max: CONTRACT.notifyMessage,
    args: (text: string) => ({ message: text }),
    effect: async (ctx: FakeContext) => (await notificationsOf(app, ctx.organizationId))[0]?.body.replace(/^Notice: /, ""),
  },
  {
    tool: requestApproval,
    field: "question",
    max: CONTRACT.approvalQuestion,
    args: (text: string) => ({ question: text, context: "Cliente antiga." }),
    effect: (ctx: FakeContext) => withSystem(app, async (q) => (await q.one<{ question: string }>("select question from approvals where call_id = $1", [ctx.callId]))?.question),
  },
  {
    tool: requestApproval,
    field: "context",
    max: CONTRACT.approvalContext,
    args: (text: string) => ({ question: "Posso dar desconto?", context: text }),
    effect: (ctx: FakeContext) => withSystem(app, async (q) => (await q.one<{ text: string }>("select context->>'text' as text from approvals where call_id = $1", [ctx.callId]))?.text),
  },
  {
    tool: createTask,
    field: "details",
    max: CONTRACT.taskDetails,
    args: (text: string) => ({ title: "Retornar para Ana", details: text }),
    effect: (ctx: FakeContext) => withSystem(app, async (q) => (await q.one<{ details: string }>("select details from follow_ups where call_id = $1", [ctx.callId]))?.details),
  },
  {
    tool: transferToHuman,
    field: "reason",
    max: CONTRACT.transferReason,
    args: (text: string) => ({ reason: text, summary: "Ana quer falar com o financeiro." }),
    effect: async (ctx: FakeContext) => (await eventsOf(app, ctx.callId)).find((event) => event.kind === "transfer_started")?.payload.reason,
  },
  {
    tool: transferToHuman,
    field: "summary",
    max: CONTRACT.transferSummary,
    args: (text: string) => ({ reason: "Quer falar com o financeiro.", summary: text }),
    effect: async (ctx: FakeContext) => {
      const summary = (await eventsOf(app, ctx.callId)).find((event) => event.kind === "transfer_started")?.payload.summary;
      // The panel notification carries the same full summary.
      expect((await notificationsOf(app, ctx.organizationId))[0]?.body).toContain(String(summary));
      return summary;
    },
  },
  {
    tool: endCall,
    field: "reason",
    max: CONTRACT.endCallReason,
    args: (text: string) => ({ reason: text }),
    // The hangup reason survives only in the tool call event.
    effect: async (ctx: FakeContext) => ((await eventsOf(app, ctx.callId)).find((event) => event.kind === "tool_called")?.payload as { args?: { reason?: string } } | undefined)?.args?.reason,
  },
] as const;

const fixture = (label: string) => createFixture(app, label, { transferTo: "+5531999998888", onWait: approvalExpires });

describe("tool text length limits", () => {
  it("uses the constant limits from the contract", () => {
    expect(TEXT_MAX).toEqual(CONTRACT);
    expect(TOOL_CALLED_ARGS_MAX).toBe(ARGS_MAX);
  });

  for (const { tool, field, max, args, effect } of cases) {
    it(`${tool.name}.${field} over ${max} characters is rejected with the limit, without truncation or effect`, async () => {
      const ctx = await fixture(`teto ${tool.name} ${field}`);
      const result = await runTool(tool, args(long(max + 1)), ctx);

      expect(result.ok).toBe(false);
      expect(result.message).toContain(`${field}: text is too long. The maximum is ${max} characters`);
      expect(await notificationsOf(app, ctx.organizationId)).toEqual([]);
      expect(ctx.transfers).toEqual([]);
      expect(ctx.hangups).toBe(0);
      expect(ctx.waits).toEqual([]);
      expect((await eventsOf(app, ctx.callId)).map((event) => event.kind)).toEqual(["tool_called", "tool_result"]);
    });

    it(`${tool.name}.${field} with exactly ${max} characters passes unchanged to the effect`, async () => {
      const ctx = await fixture(`teto exato ${tool.name} ${field}`);
      const text = long(max);
      expect((await runTool(tool, args(text), ctx)).ok).toBe(true);
      expect(await effect(ctx)).toBe(text);
    });

    it(`${tool.name} tells the model the limit for ${field}`, () => {
      expect((tool.parameters as { properties: Record<string, { maxLength?: number }> }).properties[field]?.maxLength).toBe(max);
    });
  }
});

/** A tool without `personalTextArgs` accepts arbitrary text to isolate the log cap. */
const echo: Tool = {
  name: "eco",
  description: "Devolve o texto (teste).",
  parameters: { type: "object", properties: { x: { type: "string" } } },
  inputSchema: z.object({ x: z.string() }),
  run: async () => ({ ok: true, message: "ok" }),
};

const calledArgs = async (callId: string) => (await eventsOf(app, callId)).find((event) => event.kind === "tool_called")?.payload.args;

describe("argument logging cap for tool_called", () => {
  it("rejects oversized text, records only its size marker in tool_called, and keeps text out of every call event", async () => {
    const ctx = await fixture("tool_called gigante");
    const message = long(200_000);
    const result = await runTool(notifyHuman, { message }, ctx);

    expect(result.ok).toBe(false);
    expect(result.message).toContain(`message: text is too long. The maximum is ${CONTRACT.notifyMessage} characters`);
    expect(await calledArgs(ctx.callId)).toEqual({ omitted: "too_long", chars: JSON.stringify({ message }).length });
    const leaked = await withSystem(app, (q) =>
      q.one<{ n: number }>("select count(*)::int as n from call_events where call_id = $1 and position(repeat('a', $2::int) in payload::text) > 0", [ctx.callId, ARGS_MAX + 1]),
    );
    expect(leaked?.n).toBe(0);
  });

  /** Use the largest valid argument per tool with every text limit reached and worst-case JSON escaping (`\u0001` takes 6 characters). */
  const worst = (n: number) => long(n, "\u0001");
  const largestValid = [
    { tool: transferToHuman, args: { reason: worst(CONTRACT.transferReason), summary: worst(CONTRACT.transferSummary) } },
    { tool: requestApproval, args: { question: worst(CONTRACT.approvalQuestion), context: worst(CONTRACT.approvalContext) } },
    { tool: endCall, args: { reason: worst(CONTRACT.endCallReason) } },
  ];
  for (const { tool, args } of largestValid) {
    it(`the largest valid ${tool.name} argument is logged intact even with control characters requiring the most escaping`, async () => {
      const ctx = await fixture(`tool_called pior escape ${tool.name}`);
      expect((await runTool(tool, args, ctx)).ok).toBe(true);
      expect(await calledArgs(ctx.callId)).toEqual(args);
    });
  }

  it(`a JSON argument of ${ARGS_MAX} characters is stored intact, while ${ARGS_MAX + 1} yields a marker`, async () => {
    const wrapper = JSON.stringify({ x: "" }).length;
    const exact = { x: long(ARGS_MAX - wrapper) };
    expect(JSON.stringify(exact).length).toBe(ARGS_MAX);
    const atLimit = await fixture("tool_called no teto");
    await runTool(echo, exact, atLimit);
    expect(await calledArgs(atLimit.callId)).toEqual(exact);

    const over = { x: long(ARGS_MAX - wrapper + 1) };
    const aboveLimit = await fixture("tool_called acima do teto");
    await runTool(echo, over, aboveLimit);
    expect(await calledArgs(aboveLimit.callId)).toEqual({ omitted: "too_long", chars: ARGS_MAX + 1 });
  });

  it("records the size marker even for unknown tools and still records the separate personal-text marker", () => {
    expect(toolCalledArgs(undefined, { y: long(ARGS_MAX) })).toEqual({ omitted: "too_long", chars: ARGS_MAX + 8 });
    expect(toolCalledArgs(undefined, { y: "curto" })).toEqual({ y: "curto" });
    expect(toolCalledArgs(undefined, undefined)).toBeNull();
    expect(toolCalledArgs(createTask, { details: long(200_000) })).toEqual({ omitted: "personal_text" });
  });

  it("uses the marker for unserializable arguments without throwing", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(toolCalledArgs(undefined, circular)).toEqual({ omitted: "unserializable" });
    expect(toolCalledArgs(undefined, { n: 1n })).toEqual({ omitted: "unserializable" });
  });
});
