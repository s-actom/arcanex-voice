// Open turn at caller hang-up (design 2026-11-16-follow-up-da-ligacao-que-caiu, section 3.1). Use a real
// session and database with a test-controlled engine. Read the value before `finish` releases tools and
// stops the guard, which would otherwise make every turn appear closed.
import { withOrg, withSystem } from "@deskvoice/core";
import type { Tool } from "@deskvoice/tools";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { startCallSession } from "./call-session";
import { reviewCall } from "../../routines/src/routines/review_call";
import { AFTER_CLOSE_MS, AFTER_WORDS_MS, ASK_TO_REPEAT } from "./silence-guard";
import {
  createAgent,
  createCall,
  createOrganization,
  eventsOf,
  kindsOf,
  manualEngine,
  manualTransport,
  sessionHarness,
  setHandoffTargets,
  type ManualEngine,
  type ManualTransport,
  type SessionHarness,
} from "./testing/db";
import { waitFor } from "./testing/helpers";

const { app, owner } = openTestDbs();
let harness: SessionHarness | undefined;
afterEach(async () => {
  await harness?.approvals.close();
  harness = undefined;
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

/** Block the tool until the test releases it. It is the "ferramenta em curso" when the caller hangs up. */
function slowTool(): { tool: Tool; release(): void; started: () => boolean } {
  let release: () => void = () => undefined;
  let started = false;
  const tool: Tool = {
    name: "consulta_lenta",
    description: "Consulta que demora.",
    parameters: { type: "object", properties: {} },
    inputSchema: z.object({}),
    run: () =>
      new Promise((resolve) => {
        started = true;
        release = () => resolve({ ok: true, message: "pronto" });
      }),
  };
  return { tool, release: () => release(), started: () => started };
}

interface Scene {
  organizationId: string;
  callId: string;
  manual: ManualEngine;
  transport: ManualTransport;
  done: Promise<unknown>;
}

async function answered(label: string, tools: string[] = [], extra: Tool[] = [], maxCallSeconds?: number): Promise<Scene> {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, { engine: "manual", tools, ...(maxCallSeconds !== undefined && { maxCallSeconds }) });
  const manual = manualEngine({ keyless: true });
  harness = await sessionHarness(app, [manual.engine]);
  for (const tool of extra) harness.deps.tools.set(tool.name, tool);
  const callId = await createCall(app, organizationId, agentId, harness.clock.now());
  const transport = manualTransport();
  const session = startCallSession(harness.deps, { organizationId, callId, agentId, transport });
  await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
  return { organizationId, callId, manual, transport, done: session.done };
}

const endedOf = async (callId: string): Promise<Record<string, unknown> | undefined> => (await eventsOf(app, callId)).find((event) => event.kind === "call_ended")?.payload;

describe("openTurn no fim por caller_hangup", { timeout: 120_000 }, () => {
  it("records null openTurn after a complete reply has played and no action remains", async () => {
    const s = await answered("open-turn-closed");
    s.manual.emit("callerActivity", { words: true });
    s.manual.emit("audio", Buffer.alloc(16 * 200));
    // Advance beyond the agent's utterance so it finished playing.
    harness?.clock.advance(1000);
    s.transport.callerHangup();
    await s.done;
    const ended = await endedOf(s.callId);
    expect(ended).toMatchObject({ reason: "caller_hangup" });
    expect(ended).toHaveProperty("openTurn", null);
    // With no "pode repetir?" on the call, do not record the session fact.
    expect(ended).not.toHaveProperty("callerSpokeAfterAsk");
  });

  it("records agent_speaking if the agent's audio was still playing when the caller hung up", async () => {
    const s = await answered("open-turn-agent");
    s.manual.emit("callerActivity", { words: true });
    // 2 seconds of speech arrived without advancing the clock, so almost all of it is still queued.
    s.manual.emit("audio", Buffer.alloc(16 * 2000));
    s.transport.callerHangup();
    await s.done;
    expect(await endedOf(s.callId)).toMatchObject({ reason: "caller_hangup", openTurn: "agent_speaking" });
  });

  it("records null openTurn if the caller says goodbye and hangs up before the guard's deadline", async () => {
    const s = await answered("open-turn-goodbye");
    s.manual.emit("callerActivity", { words: true });
    s.transport.callerHangup();
    await s.done;
    const ended = await endedOf(s.callId);
    expect(ended).toMatchObject({ reason: "caller_hangup" });
    expect(ended).toHaveProperty("openTurn", null);
  });

  it("records caller_waiting when the caller hangs up after the guard closed an unanswered turn", async () => {
    const s = await answered("open-turn-caller");
    s.manual.emit("callerActivity", { words: true });
    expect(harness?.timers.fire(AFTER_WORDS_MS)).toBe(1);
    s.transport.callerHangup();
    await s.done;
    expect(await endedOf(s.callId)).toMatchObject({ reason: "caller_hangup", openTurn: "caller_waiting" });
  });

  it("records tool_running for an active tool before finish releases it", async () => {
    const slow = slowTool();
    const s = await answered("open-turn-tool", [slow.tool.name], [slow.tool]);
    s.manual.emit("toolCall", { id: "t1", name: slow.tool.name, args: {} });
    await waitFor(() => slow.started(), "the tool to start");
    s.transport.callerHangup();
    // `finish` waits for the tool. It finishes after hang-up, by which time the turn value has already been
    // read.
    slow.release();
    await s.done;
    expect(await endedOf(s.callId)).toMatchObject({ reason: "caller_hangup", openTurn: "tool_running" });
    // The tool finishes before call_ended. No work remains in progress after finish.
    const kinds = await kindsOf(app, s.callId);
    expect(kinds.indexOf("tool_result")).toBeLessThan(kinds.indexOf("call_ended"));
  });

  it("leaves the turn closed when the caller hangs up during an end_call farewell", async () => {
    const s = await answered("open-turn-farewell", ["end_call"]);
    s.manual.emit("toolCall", { id: "t1", name: "end_call", args: { reason: "a pessoa se despediu", farewell: "Até logo!" } });
    await waitFor(() => s.manual.toolResults.length === 1, "the end_call result");
    // O modelo fala a despedida, e a pessoa desliga no meio dela.
    s.manual.emit("audio", Buffer.alloc(16 * 2000));
    s.transport.callerHangup();
    await s.done;
    const ended = await endedOf(s.callId);
    expect(ended).toMatchObject({ reason: "caller_hangup" });
    expect(ended).toHaveProperty("openTurn", null);
  });
});

describe("openTurn fora do caller_hangup", { timeout: 120_000 }, () => {
  it("omits the field for end_call even with queued agent speech", async () => {
    const s = await answered("open-turn-end-call", ["end_call"]);
    s.manual.emit("audio", Buffer.alloc(16 * 2000));
    s.manual.emit("toolCall", { id: "t1", name: "end_call", args: { reason: "fim" } });
    await s.done;
    const ended = await endedOf(s.callId);
    expect(ended).toMatchObject({ reason: "end_call" });
    expect(ended).not.toHaveProperty("openTurn");
  });

  it("omits the field after an engine failure", async () => {
    const s = await answered("open-turn-engine");
    s.manual.emit("callerActivity", { words: true });
    s.manual.emit("closed", "error");
    await s.done;
    const ended = await endedOf(s.callId);
    expect(ended).toMatchObject({ reason: "engine_failed" });
    expect(ended).not.toHaveProperty("openTurn");
  });
});

/**
 * Condition 2(c) (decision 17/11): the caller speaks, waits, hears "pode repetir?", and hangs up. Asking
 * disarms the guard, and `openTurn` becomes `null`. Review counts the case from its events.
 */
describe("hang-up after a repeat prompt (condition 2(c))", { timeout: 120_000 }, () => {
  const ask = async (label: string, mode: "off" | "task"): Promise<Scene> => {
    const s = await answered(label);
    await withSystem(app, async (q) => {
      await q.exec("update calls set from_e164 = '+5511988887777' where id = $1", [s.callId]);
      await q.exec("update agents set drop_follow_up = $2 where organization_id = $1", [s.organizationId, mode]);
    });
    s.manual.emit("callerActivity", { words: true });
    s.manual.emit("transcript", { speaker: "user", text: "Queria saber do meu pedido." });
    expect(harness?.timers.fire(AFTER_WORDS_MS)).toBe(1);
    expect(harness?.timers.fire(AFTER_CLOSE_MS)).toBe(1);
    expect(s.manual.said).toContain(ASK_TO_REPEAT["pt-BR"]);
    await waitFor(async () => (await eventsOf(app, s.callId)).some((event) => event.kind === "caller_unanswered" && event.payload.action === "asked_to_repeat"), "the request to repeat");
    return s;
  };
  const hangUpAndReview = async (s: Scene) => {
    s.transport.callerHangup();
    await s.done;
    const now = harness?.clock.now();
    if (!now) throw new Error("no harness");
    const result = await withOrg(app, s.organizationId, (q) => reviewCall(q, s.callId, now));
    const events = await eventsOf(app, s.callId);
    const followUps = await withSystem(app, (q) => q.many<{ title: string }>("select title from follow_ups where call_id = $1", [s.callId]));
    return { result, ended: events.find((event) => event.kind === "call_ended")?.payload, drops: events.filter((event) => event.kind === "drop_follow_up").map((event) => event.payload), followUps };
  };

  it("in task mode, a silent hang-up opens case 5 immediately after the request or after 20 s", async () => {
    for (const waitMs of [0, 20_000]) {
      const s = await ask(`after-ask task ${waitMs}`, "task");
      // Allow at most one transcript of the repeat prompt itself, if the engine records one.
      s.manual.emit("transcript", { speaker: "agent", text: ASK_TO_REPEAT["pt-BR"] });
      harness?.clock.advance(waitMs);
      const r = await hangUpAndReview(s);
      expect(r.ended).toMatchObject({ reason: "caller_hangup" });
      expect(r.ended).toHaveProperty("openTurn", null);
      expect(r.ended).toHaveProperty("callerSpokeAfterAsk", false);
      expect(r.result).toBe("opened");
      expect(r.followUps).toEqual([{ title: "Call back +5511988887777: the call dropped mid-conversation" }]);
      expect(r.drops).toEqual([{ case: "call_dropped", mode: "task", action: "task_opened", simulated: false, openTurn: "caller_waiting" }]);
      await harness?.approvals.close();
      harness = undefined;
    }
  });

  it("takes no action when the caller speaks after the request", async () => {
    const s = await ask("after-ask spoke", "task");
    s.manual.emit("transcript", { speaker: "user", text: "Meu pedido." });
    const r = await hangUpAndReview(s);
    expect(r.result).toBe("no_case");
    expect(r.followUps).toEqual([]);
    expect(r.drops).toEqual([]);
  });

  it("takes no action with two transcript_agent events after the request because the agent answered", async () => {
    const s = await ask("after-ask answered", "task");
    s.manual.emit("transcript", { speaker: "agent", text: ASK_TO_REPEAT["pt-BR"] });
    s.manual.emit("transcript", { speaker: "agent", text: "Encontrei o seu pedido." });
    const r = await hangUpAndReview(s);
    expect(r.result).toBe("no_case");
    expect(r.followUps).toEqual([]);
    expect(r.drops).toEqual([]);
  });

  // 17/11 decision after failure number 3 on #367. "não falou mais" is the session fact
  // (`callerSpokeAfterAsk`). An absent `transcript_user` is insufficient because it can be lost at hang-up.
  it("takes no action with words:true after the request and a hang-up 0,8 s later, even without transcription", async () => {
    const s = await ask("after-ask words no transcript", "task");
    s.manual.emit("callerActivity", { words: true });
    harness?.clock.advance(800);
    const r = await hangUpAndReview(s);
    expect(r.ended).toHaveProperty("openTurn", null);
    expect(r.ended).toHaveProperty("callerSpokeAfterAsk", true);
    expect(r.result).toBe("no_case");
    expect(r.followUps).toEqual([]);
    expect(r.drops).toEqual([]);
  });

  it("counts caller speech over the repeat prompt even when the guard ignores it, and opens no follow-up", async () => {
    const s = await ask("after-ask words over audio", "task");
    // "pode repetir?" audio (0,5 seconds) is still playing when the caller speaks, so the guard ignores the
    // signal.
    s.manual.emit("audio", Buffer.alloc(16 * 500));
    s.manual.emit("callerActivity", { words: true });
    // By hang-up, playback has finished and the turn is closed. Only the session fact distinguishes this
    // case.
    harness?.clock.advance(800);
    const r = await hangUpAndReview(s);
    expect(r.ended).toHaveProperty("openTurn", null);
    expect(r.ended).toHaveProperty("callerSpokeAfterAsk", true);
    expect(r.result).toBe("no_case");
    expect(r.followUps).toEqual([]);
    expect(r.drops).toEqual([]);
  });

  it("uses the last request: speech after the 1st and silence after the 2nd opens case 5", async () => {
    const s = await ask("after-ask second ask", "task");
    s.manual.emit("callerActivity", { words: true });
    // The caller speaks and gets no reply again. The guard asks again and resets the fact.
    expect(harness?.timers.fire(AFTER_WORDS_MS)).toBe(1);
    expect(harness?.timers.fire(AFTER_CLOSE_MS)).toBe(1);
    await waitFor(async () => (await eventsOf(app, s.callId)).filter((event) => event.kind === "caller_unanswered" && event.payload.action === "asked_to_repeat").length === 2, "the second request to repeat");
    const r = await hangUpAndReview(s);
    expect(r.ended).toHaveProperty("callerSpokeAfterAsk", false);
    expect(r.result).toBe("opened");
  });

  it("in task mode, words:false after the request means noise without speech and opens case 5", async () => {
    const s = await ask("after-ask noise only", "task");
    s.manual.emit("callerActivity", { words: false });
    harness?.clock.advance(800);
    s.manual.emit("callerActivity", { words: false });
    const r = await hangUpAndReview(s);
    expect(r.ended).toHaveProperty("openTurn", null);
    expect(r.ended).toHaveProperty("callerSpokeAfterAsk", false);
    expect(r.result).toBe("opened");
    expect(r.drops).toEqual([{ case: "call_dropped", mode: "task", action: "task_opened", simulated: false, openTurn: "caller_waiting" }]);
  });

  it("in off mode, the same hang-up opens nothing", async () => {
    const s = await ask("after-ask off", "off");
    harness?.clock.advance(20_000);
    const r = await hangUpAndReview(s);
    expect(r.result).toBe("no_case");
    expect(r.followUps).toEqual([]);
    expect(r.drops).toEqual([]);
  });
});

/** The caller speaks without a reply, and the guard asks them to repeat. `callerSpokeAfterAsk` becomes `false`. */
async function askToRepeat(engine: ManualEngine, callId: string, asks = 1): Promise<void> {
  engine.emit("callerActivity", { words: true });
  engine.emit("transcript", { speaker: "user", text: "Queria saber do meu pedido." });
  expect(harness?.timers.fire(AFTER_WORDS_MS)).toBe(1);
  expect(harness?.timers.fire(AFTER_CLOSE_MS)).toBe(1);
  await waitFor(
    async () => (await eventsOf(app, callId)).filter((event) => event.kind === "caller_unanswered" && event.payload.action === "asked_to_repeat").length === asks,
    "the request to repeat",
  );
}

// Verifier caveat Q7 in #367: the two fields are present only when the ending is `caller_hangup`.
describe("repeat request followed by a different end reason", { timeout: 120_000 }, () => {
  const MAX_SECONDS = 45;
  const ends: [string, (s: Scene) => void][] = [
    ["engine_failed", (s) => s.manual.emit("closed", "error")],
    ["script_finished", (s) => s.manual.emit("closed", "ended")],
    [
      "max_duration",
      () => {
        expect(harness?.timers.fire(MAX_SECONDS * 1000)).toBe(1);
        // A despedida do tempo máximo e o fim dela.
        expect(harness?.timers.fire(6000)).toBe(1);
      },
    ],
  ];

  for (const [reason, end] of ends) {
    it(`${reason}: call_ended contains neither openTurn nor callerSpokeAfterAsk`, async () => {
      const s = await answered(`after-ask then ${reason}`, [], [], MAX_SECONDS);
      await askToRepeat(s.manual, s.callId);
      end(s);
      await s.done;
      const ended = await endedOf(s.callId);
      expect(ended).toMatchObject({ reason });
      expect(ended).not.toHaveProperty("openTurn");
      expect(ended).not.toHaveProperty("callerSpokeAfterAsk");
    });
  }
});

// Verifier caveat Q8 on #367: accept only the current session's signal (`current()`).
describe("callerSpokeAfterAsk numa passagem entre agentes", { timeout: 120_000 }, () => {
  async function handedOff(label: string): Promise<{ callId: string; first: ManualEngine; second: ManualEngine; transport: ManualTransport; done: Promise<unknown> }> {
    const organizationId = await createOrganization(app, label);
    const first = manualEngine({ id: "first", keyless: true });
    const second = manualEngine({ id: "second", keyless: true });
    const reception = await createAgent(app, organizationId, { name: "Recepção", engine: "first" });
    const scheduling = await createAgent(app, organizationId, { name: "Agendamento", engine: "second" });
    await setHandoffTargets(app, reception, [scheduling]);
    harness = await sessionHarness(app, [first.engine, second.engine]);
    const callId = await createCall(app, organizationId, reception, harness.clock.now());
    const transport = manualTransport();
    const session = startCallSession(harness.deps, { organizationId, callId, agentId: reception, transport });
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
    first.emit("toolCall", { id: "t1", name: "transfer_to_agent", args: { agent: "Agendamento", reason: "agenda", summary: "Quer marcar." } });
    await waitFor(async () => (await kindsOf(app, callId)).includes("agent_handoff"), "the handoff");
    expect(first.closed).toBe(1);
    return { callId, first, second, transport, done: session.done };
  }

  it("ignores speech emitted by the replaced session after the request and leaves callerSpokeAfterAsk false", async () => {
    const s = await handedOff("after-ask stale leg");
    await askToRepeat(s.second, s.callId);
    // The first agent's session has closed but still emits a speech event with words.
    s.first.emit("callerActivity", { words: true });
    s.transport.callerHangup();
    await s.done;
    const ended = await endedOf(s.callId);
    expect(ended).toMatchObject({ reason: "caller_hangup", openTurn: null, callerSpokeAfterAsk: false });
  });

  it("speech from the active session sets callerSpokeAfterAsk true", async () => {
    const s = await handedOff("after-ask current leg");
    await askToRepeat(s.second, s.callId);
    s.second.emit("callerActivity", { words: true });
    s.transport.callerHangup();
    await s.done;
    expect(await endedOf(s.callId)).toMatchObject({ reason: "caller_hangup", callerSpokeAfterAsk: true });
  });
});
