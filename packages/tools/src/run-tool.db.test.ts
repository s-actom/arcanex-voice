import { MAX_CALLER_NOTES_PER_CALL } from "@deskvoice/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { openTestDbs } from "../../core/test/helpers";
import { createFixture, eventsOf, t0, type FakeContext } from "../test/helpers";
import { defineTool } from "./define-tool";
import { MAX_AGENDA_MARCAR_PER_CALL, MAX_AGENDA_REMARCAR_PER_CALL, MAX_CALL_WEBHOOK_PER_CALL, MAX_CREATE_TASK_PER_CALL, MAX_NOTIFY_HUMAN_PER_CALL, runTool } from "./run-tool";
import endCall from "./tools/end_call";

const { app, owner } = openTestDbs();
let ctx: FakeContext;

beforeAll(async () => {
  ctx = await createFixture(app, "run-tool");
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

const lastTwo = async (): Promise<{ kind: string; payload: Record<string, unknown>; at: Date }[]> => (await eventsOf(app, ctx.callId)).slice(-2);

describe("runTool", () => {
  it("executes the tool, records arguments in tool_called, and records the outcome in tool_result", async () => {
    const result = await runTool(endCall, { reason: "a pessoa se despediu" }, ctx);
    expect(result).toEqual({ ok: true, message: expect.stringContaining("The call has ended") });
    expect(ctx.hangups).toBe(1);
    expect(await lastTwo()).toEqual([
      { kind: "tool_called", at: t0, payload: { name: "end_call", args: { reason: "a pessoa se despediu" } } },
      { kind: "tool_result", at: t0, payload: { name: "end_call", ok: true, message: result.message } },
    ]);
  });

  it("invalid input returns ok: false and a fix without executing or throwing", async () => {
    const before = ctx.hangups;
    for (const bad of [{}, { reason: 42 }, undefined, "texto solto"]) {
      const result = await runTool(endCall, bad, ctx);
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/Invalid arguments for end_call/);
      expect(result.message).toMatch(/try again/);
    }
    expect((await runTool(endCall, {}, ctx)).message).toContain("reason");
    expect(ctx.hangups).toBe(before);
    const [called, finished] = await lastTwo();
    expect(called).toMatchObject({ kind: "tool_called", payload: { name: "end_call", args: {} } });
    expect(finished).toMatchObject({ kind: "tool_result", payload: { name: "end_call", ok: false } });
  });

  it("turns the tool exception into a spoken response without exposing the error to the model", async () => {
    const exploding = defineTool({
      name: "exploding",
      description: "Ferramenta de teste",
      inputSchema: z.object({}),
      async run() {
        throw new Error("connect ECONNREFUSED 10.0.0.7:5432 at Socket.internal");
      },
    });
    const result = await runTool(exploding, {}, ctx);
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/^The request could not be completed/) });
    expect(JSON.stringify(result)).not.toMatch(/ECONNREFUSED|Socket|10\.0\.0\.7/);
    const [, finished] = await lastTwo();
    // Put the reason in the operator’s timeline.
    expect(finished).toEqual({ kind: "tool_result", at: t0, payload: { name: "exploding", ok: false, message: result.message, error: "connect ECONNREFUSED 10.0.0.7:5432 at Socket.internal" } });
  });

  it("passes validated arguments and applied defaults to the tool", async () => {
    let received: unknown;
    const echo = defineTool({
      name: "echo",
      description: "Ferramenta de teste",
      inputSchema: z.object({ times: z.number().int().default(3) }),
      async run(input) {
        received = input;
        return { ok: true, message: "ok" };
      },
    });
    await runTool(echo, {}, ctx);
    expect(received).toEqual({ times: 3 });
  });
  it("rejects calls over the per-call success cap without executing the tool", async () => {
    let runs = 0;
    const fake = defineTool({
      name: "notify_human",
      description: "Ferramenta de teste, com o teto de produção",
      inputSchema: z.object({}),
      async run() {
        runs += 1;
        return { ok: true, message: "avisado" };
      },
    });

    const allowed = MAX_NOTIFY_HUMAN_PER_CALL;
    for (let i = 0; i < allowed; i += 1) expect((await runTool(fake, {}, ctx)).ok).toBe(true);

    const refusedResult = await runTool(fake, {}, ctx);
    expect(refusedResult.ok).toBe(false);
    expect(refusedResult.message).toContain(`limit of ${allowed} uses of notify_human`);
    // A refusal cannot imply that the new request was handled.
    expect(refusedResult.message).toContain("this request was not recorded");
    expect(refusedResult.message).toContain("Do not say this request was handled");
    // The tool does not run again because enforcement happens before the write.
    expect(runs).toBe(allowed);
    // The timeline records the refusal like any other outcome.
    const [, finished] = await lastTwo();
    expect(finished).toMatchObject({ kind: "tool_result", payload: { name: "notify_human", ok: false } });
  });

  // Verifier note K4 on #295: `runTool` itself enforces the note cap. The test tool uses the production name
  // but never calls `saveCallerNote`, so the database cap is irrelevant here.
  it(`runTool rejects note ${MAX_CALLER_NOTES_PER_CALL + 1} for the call without relying on the database cap`, async () => {
    const own = await createFixture(app, "run-tool notes");
    let runs = 0;
    const fake = defineTool({
      name: "remember_caller_note",
      description: "Ferramenta de teste, com o teto de produção e sem o banco",
      inputSchema: z.object({ text: z.string() }),
      personalTextArgs: true,
      async run() {
        runs += 1;
        return { ok: true, message: "anotado" };
      },
    });
    for (let i = 0; i < MAX_CALLER_NOTES_PER_CALL; i += 1) expect((await runTool(fake, { text: `nota ${i}` }, own)).ok).toBe(true);
    const refused = await runTool(fake, { text: "a décima primeira" }, own);
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain(`limit of ${MAX_CALLER_NOTES_PER_CALL} uses of remember_caller_note`);
    expect(runs).toBe(MAX_CALLER_NOTES_PER_CALL);
  });

  it("invalid arguments do not consume the quota", async () => {
    let runs = 0;
    const fake = defineTool({
      name: "create_task",
      description: "Ferramenta de teste, com o teto de produção",
      inputSchema: z.object({ quando: z.string() }),
      async run() {
        runs += 1;
        return { ok: true, message: "anotado" };
      },
    });

    const allowed = MAX_CREATE_TASK_PER_CALL;
    for (let i = 0; i < allowed + 2; i += 1) expect((await runTool(fake, {}, ctx)).ok).toBe(false);
    expect(runs).toBe(0);
    for (let i = 0; i < allowed; i += 1) expect((await runTool(fake, { quando: "amanhã" }, ctx)).ok).toBe(true);
    expect(runs).toBe(allowed);
  });

  it("executes only up to the cap when calls run in parallel in one turn", async () => {
    const parallel = await createFixture(app, "run-tool-paralelo");
    const allowed = MAX_AGENDA_MARCAR_PER_CALL;
    const total = allowed + 3;
    let runs = 0;
    const refused: Array<{ ok: boolean; message: string }> = [];
    // Resolve when every call has either entered the tool or returned a refusal.
    let allDecided: () => void = () => undefined;
    const decided = new Promise<void>((resolve) => (allDecided = resolve));
    const checkDecided = (): void => {
      if (runs + refused.length === total) allDecided();
    };
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    const fake = defineTool({
      name: "agenda_marcar",
      description: "Ferramenta de teste, com o teto de produção",
      inputSchema: z.object({}),
      async run() {
        runs += 1;
        checkDecided();
        await gate;
        return { ok: true, message: "marcado" };
      },
    });

    const pending = Array.from({ length: total }, () =>
      runTool(fake, {}, parallel).then((result) => {
        if (runs + refused.length < total) {
          refused.push(result);
          checkDecided();
        }
        return result;
      }),
    );
    await decided;
    openGate();
    const all = await Promise.all(pending);

    expect(runs).toBe(allowed);
    expect(refused).toHaveLength(3);
    for (const result of refused) expect(result).toMatchObject({ ok: false, message: expect.stringContaining(`limit of ${allowed} uses of agenda_marcar`) });
    expect(all.filter((result) => result.ok)).toHaveLength(allowed);
  });

  it("returns the slot when a tool refuses before making a change (noEffect)", async () => {
    const own = await createFixture(app, "run-tool-vaga");
    const allowed = MAX_CALL_WEBHOOK_PER_CALL;
    let refusals = 3;
    const fake = defineTool({
      name: "call_webhook",
      description: "Ferramenta de teste, com o teto de produção",
      inputSchema: z.object({}),
      async run() {
        if (refusals > 0) {
          refusals -= 1;
          return { ok: false, noEffect: true, message: "nada foi chamado" };
        }
        return { ok: true, message: "chamado" };
      },
    });

    const results = [];
    for (let i = 0; i < allowed + 3; i += 1) results.push(await runTool(fake, {}, own));
    expect(results.map((result) => result.ok)).toEqual([false, false, false, ...Array<boolean>(allowed).fill(true)]);
    expect((await runTool(fake, {}, own)).message).toContain(`limit of ${allowed} uses of call_webhook`);
  });

  it("charges the slot on ambiguous outcomes, including ok: false without noEffect or a thrown error", async () => {
    const own = await createFixture(app, "run-tool-efeito");
    const allowed = MAX_CREATE_TASK_PER_CALL;
    let runs = 0;
    const fake = defineTool({
      name: "create_task",
      description: "Ferramenta de teste, com o teto de produção",
      inputSchema: z.object({}),
      async run() {
        runs += 1;
        if (runs === 1) return { ok: false, message: "escrevi, mas a confirmação falhou" };
        if (runs === 2) throw new Error("falha simulada depois de escrever");
        return { ok: true, message: "anotado" };
      },
    });

    for (let i = 0; i < allowed; i += 1) await runTool(fake, {}, own);
    const refusedResult = await runTool(fake, {}, own);
    expect(runs).toBe(allowed);
    expect(refusedResult.message).toContain(`limit of ${allowed} uses of create_task`);
  });

  it("includes stored successes in the parallel call budget even after clearing the call from memory", async () => {
    const own = await createFixture(app, "run-tool-gravados");
    const allowed = MAX_AGENDA_REMARCAR_PER_CALL;
    const total = 3;
    let runs = 0;
    let parallelRuns = 0;
    const refused: Array<{ ok: boolean; message: string }> = [];
    let allDecided: () => void = () => undefined;
    const decided = new Promise<void>((resolve) => (allDecided = resolve));
    const checkDecided = (): void => {
      if (parallelRuns + refused.length === total) allDecided();
    };
    let gate: Promise<void> = Promise.resolve();
    const fake = defineTool({
      name: "agenda_remarcar",
      description: "Ferramenta de teste, com o teto de produção",
      inputSchema: z.object({}),
      async run() {
        runs += 1;
        if (runs >= allowed) {
          parallelRuns += 1;
          checkDecided();
        }
        await gate;
        return { ok: true, message: "remarcado" };
      },
    });

    for (let i = 0; i < allowed - 1; i += 1) expect((await runTool(fake, {}, own)).ok).toBe(true);
    // After one minute of inactivity memory prunes the call, leaving only the database count.
    own.advance(60_000);

    let openGate: () => void = () => undefined;
    gate = new Promise<void>((resolve) => (openGate = resolve));
    const pending = Array.from({ length: total }, () =>
      runTool(fake, {}, own).then((result) => {
        if (parallelRuns + refused.length < total) {
          refused.push(result);
          checkDecided();
        }
        return result;
      }),
    );
    await decided;
    openGate();
    const all = await Promise.all(pending);

    expect(parallelRuns).toBe(1);
    expect(refused).toHaveLength(2);
    for (const result of refused) expect(result).toMatchObject({ ok: false, message: expect.stringContaining(`limit of ${allowed} uses of agenda_remarcar`) });
    expect(all.filter((result) => result.ok)).toHaveLength(1);
  });
});
