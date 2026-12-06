// Agent test runner (item 7, slice 7a, section 5.4 of docs/specs/2026-11-21-testes-do-agente.md) against the
// database with the simulated engine in text mode.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withOrg, withSystem, type AgentTestTurns, type Db } from "@deskvoice/core";
import { runTool } from "@deskvoice/tools";
import { createSimulatedEngine, SIMULATED_PREFIX, type SimulatedScript, type VoiceEngine } from "@deskvoice/voice-engine";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { createFixture, fakeFetch, fakeLookup, putSetting, secretKey } from "../../../packages/tools/test/helpers";
import { createCallWebhook } from "../../../packages/tools/src/tools/call_webhook";
import { loadTools } from "@deskvoice/tools";
import { AGENT_TEST_RUNS_KEPT, AGENT_TEST_TURN_TIMEOUT_MS, NO_WRITTEN_RESULT, startAgentTest, type AgentTestDeps } from "./agent-test";
import { LIA_TEST_TURNS, liaTestScript } from "./cli/demo-agent-test";
import { closeOrphanTestRuns } from "./reconcile";
import { startVoiceServer } from "./server";
import { createAgent, createOrganization, fakeAri, fakeClock, testSchedule } from "./testing/db";
import { waitFor } from "./testing/helpers";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const LIA_GREETING = "Clínica Bem Viver, bom dia. Aqui é a Lia. Como posso ajudar?";
const LIA_TOOLS = ["create_task", "notify_human", "request_approval", "transfer_to_human", "end_call"];
const script = (steps: SimulatedScript): string => SIMULATED_PREFIX + JSON.stringify(steps);

async function harness(engines: VoiceEngine[] = [createSimulatedEngine()], tools?: AgentTestDeps["tools"]) {
  const clock = fakeClock();
  const timers = testSchedule();
  const deps: AgentTestDeps = { db: app, clock, engines: new Map(engines.map((engine) => [engine.id, engine])), tools: tools ?? (await loadTools()), schedule: timers.schedule };
  return { deps, clock, timers };
}

async function createTest(db: Db, organizationId: string, agentId: string, turns: AgentTestTurns = LIA_TEST_TURNS): Promise<string> {
  const row = await withOrg(db, organizationId, (q) =>
    q.one<{ id: string }>("insert into agent_tests (organization_id, agent_id, name, turns) values ($1, $2, 'Teste', $3) returning id", [organizationId, agentId, JSON.stringify(turns)]),
  );
  if (!row) throw new Error("test not created");
  return row.id;
}

interface RunRow {
  id: string;
  status: string;
  error_code: string | null;
  config_hash: string;
  engine: string;
  turns: unknown[];
  started_at: Date;
  finished_at: Date | null;
}
const runsOf = (organizationId: string, testId: string): Promise<RunRow[]> =>
  withOrg(app, organizationId, (q) => q.many<RunRow>("select id, status, error_code, config_hash, engine, turns, started_at, finished_at from agent_test_runs where test_id = $1 order by started_at, id", [testId]));
const countAll = async (table: string, organizationId: string): Promise<number> =>
  (await withSystem(app, (q) => q.one<{ n: number }>(`select count(*)::int as n from ${table} where organization_id = $1`, [organizationId])))?.n ?? -1;

async function liaAgent(label: string, steps: SimulatedScript = liaTestScript()) {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, { name: "Lia", greeting: LIA_GREETING, tools: LIA_TOOLS, instructions: script(steps) });
  return { organizationId, agentId, testId: await createTest(app, organizationId, agentId) };
}

async function run(deps: AgentTestDeps, organizationId: string, testId: string) {
  const started = await startAgentTest(deps, { organizationId, testId });
  if (!("runId" in started)) throw new Error(`${started.code}: ${started.message}`);
  return { ...started, outcome: await started.done };
}

describe("agent tests with the simulated engine", { timeout: 120_000 }, () => {
  it("Lia's test records a `passed` run and snapshot without placing a call, creating a follow-up, or notifying anyone", async () => {
    const lia = await liaAgent("agent-test-pass");
    const { deps, clock } = await harness();
    const { runId, configHash, outcome } = await run(deps, lia.organizationId, lia.testId);

    expect(outcome.status).toBe("passed");
    expect(outcome.turns.map((turn) => turn.verdict)).toEqual([
      { passed: true, failures: [] },
      { passed: true, failures: [] },
    ]);
    // The greeting does not count as part of the first turn. Each turn uses its scripted utterance.
    expect(outcome.turns[0]?.says).toBe("Of course, Marina. I’ll ask reception to confirm a new time with you. Reception has the request and will call you to confirm.");
    // The model received the `result` from the test script without running the tool.
    expect(outcome.turns.map((turn) => turn.tools.map((tool) => [tool.name, tool.result]))).toEqual([
      [["create_task", { ok: true, message: "A follow-up task was opened for reception." }]],
      [["end_call", { ok: true, message: "The call will end." }]],
    ]);

    const [row] = await runsOf(lia.organizationId, lia.testId);
    expect(row).toMatchObject({ id: runId, status: "passed", error_code: null, engine: "simulated", config_hash: configHash, finished_at: clock.now() });
    expect(row?.config_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.turns).toHaveLength(2);
    for (const table of ["calls", "call_events", "follow_ups", "notifications", "tasks", "approvals", "usage_ledger"]) {
      expect(await countAll(table, lia.organizationId), table).toBe(0);
    }
  });

  // Agent tests bypass `runTool`. Model utterances and arguments go directly into the run's `jsonb`, which
  // rejects `U+0000` and lone surrogates.
  it("strips U+0000 from speech and a lone surrogate from the argument before storing the finished run", async () => {
    const steps = liaTestScript().map((step) => {
      if ("say" in step && step.say.startsWith("Thanks")) return { say: "Thanks\u0000 for calling, Marina. Have a good day." };
      if ("toolCall" in step && step.toolCall.name === "create_task") return { toolCall: { name: "create_task", args: { ...(step.toolCall.args as object), details: "Prefers Friday\uD83D morning." } } };
      return step;
    });
    const lia = await liaAgent("agent-test-storable", steps);
    const { deps, clock } = await harness();
    const { outcome } = await run(deps, lia.organizationId, lia.testId);

    expect(outcome.status).toBe("passed");
    const [row] = await runsOf(lia.organizationId, lia.testId);
    expect(row).toMatchObject({ status: "passed", error_code: null, finished_at: clock.now() });
    const turns = row?.turns as { says: string; tools: { name: string; args: { details?: string } }[] }[];
    expect(turns[1]?.says).toBe("Thanks for calling, Marina. Have a good day.");
    expect(turns[0]?.tools[0]?.args.details).toBe("Prefers Friday\uFFFD morning.");
  });

  it("changing the scripted tool fails with tool_missing and tool_unexpected and reports expected and actual values", async () => {
    const steps = liaTestScript().map((step) => ("toolCall" in step && step.toolCall.name === "create_task" ? { toolCall: { name: "notify_human", args: { message: "Marina quer remarcar para sexta.", urgency: "normal" } } } : step));
    const lia = await liaAgent("agent-test-swap-tool", steps);
    const { deps } = await harness();
    const { outcome } = await run(deps, lia.organizationId, lia.testId);

    expect(outcome.status).toBe("failed");
    expect(outcome.turns[0]?.verdict.failures).toEqual([
      { reason: "tool_missing", detail: { expected: { tool: "create_task", args: { title: { contains: "marina" }, details: { contains: "friday" } } }, got: ["notify_human"] } },
      { reason: "tool_unexpected", detail: { expected: ["create_task"], got: { tool: "notify_human", args: { message: "Marina quer remarcar para sexta.", urgency: "normal" } } } },
    ]);
    // A tool without a scripted response gets the test refusal.
    expect(outcome.turns[0]?.tools[0]?.result).toEqual(NO_WRITTEN_RESULT);
    expect(outcome.turns[1]?.verdict.passed).toBe(true);
    expect((await runsOf(lia.organizationId, lia.testId))[0]).toMatchObject({ status: "failed", error_code: null });
  });

  it("changing a scripted argument fails with args_mismatch and reports expected and actual values", async () => {
    const details = "Ela tem limpeza de pele marcada para quinta às 14h e quer outro horário na quinta.";
    const steps = liaTestScript().map((step) => ("toolCall" in step && step.toolCall.name === "create_task" ? { toolCall: { name: "create_task", args: { ...(step.toolCall.args as object), details } } } : step));
    const lia = await liaAgent("agent-test-swap-arg", steps);
    const { deps } = await harness();
    const { outcome } = await run(deps, lia.organizationId, lia.testId);

    expect(outcome.status).toBe("failed");
    expect(outcome.turns[0]?.verdict.failures).toEqual([
      {
        reason: "args_mismatch",
        detail: {
          expected: { tool: "create_task", args: { title: { contains: "marina" }, details: { contains: "friday" } } },
          got: { tool: "create_task", args: { title: "Confirm Marina Duarte’s new facial appointment", details } },
        },
      },
    ]);
  });

  it("keeps call_webhook in the test from reaching the stub server, while the actual tool call reaches it", async () => {
    const net = fakeFetch(() => new Response('{"ok":true}'));
    const webhook = createCallWebhook({ fetch: net.fetch, lookup: fakeLookup(), secretKey: () => secretKey });
    const tools = new Map([...(await loadTools())].map(([name, tool]) => [name, name === "call_webhook" ? webhook : tool]));
    const organizationId = await createOrganization(app, "agent-test-webhook");
    await putSetting(app, organizationId, "webhooks.allowed", [{ name: "abrir_chamado", url: "https://desk.example.com/tickets" }]);
    const agentId = await createAgent(app, organizationId, {
      tools: ["call_webhook", "create_task"],
      instructions: script([
        { expectUserAudio: 1 },
        { toolCall: { name: "call_webhook", args: { name: "abrir_chamado", payload: { assunto: "remarcação" } } } },
        { toolCall: { name: "create_task", args: { title: "x" } } },
      ]),
    });
    const testId = await createTest(app, organizationId, agentId, [
      { user: "Quero abrir um chamado.", expect: { tools: [{ tool: "call_webhook", args: { name: { equals: "abrir_chamado" } }, result: { ok: true, data: { status: 200 } } }], onlyThese: false } },
    ]);
    const { deps } = await harness([createSimulatedEngine()], tools);
    const { outcome } = await run(deps, organizationId, testId);

    expect(outcome.status).toBe("passed");
    expect(outcome.turns[0]?.tools.map((tool) => tool.name)).toEqual(["call_webhook", "create_task"]);
    expect(net.requests).toEqual([]);
    expect(await countAll("follow_ups", organizationId)).toBe(0);

    // For the control, the same tool object reaches the mock server when run through `runTool`.
    const ctx = await createFixture(app, "agent-test-webhook-control");
    await putSetting(app, ctx.organizationId, "webhooks.allowed", [{ name: "abrir_chamado", url: "https://desk.example.com/tickets" }]);
    expect((await runTool(webhook, { name: "abrir_chamado" }, ctx)).ok).toBe(true);
    expect(net.requests).toHaveLength(1);
  });

  it("organization B cannot read or run A's test and the refusal creates no run", async () => {
    const lia = await liaAgent("agent-test-org-a");
    const other = await createOrganization(app, "agent-test-org-b");
    const { deps } = await harness();

    expect(await startAgentTest(deps, { organizationId: other, testId: lia.testId })).toMatchObject({ code: "test_not_found" });
    expect(await withOrg(app, other, (q) => q.many("select id from agent_tests where id = $1", [lia.testId]))).toEqual([]);
    await run(deps, lia.organizationId, lia.testId);
    expect(await withOrg(app, other, (q) => q.many("select id from agent_test_runs where test_id = $1", [lia.testId]))).toEqual([]);
    expect(await countAll("agent_test_runs", other)).toBe(0);
    expect(await countAll("agent_test_runs", lia.organizationId)).toBe(1);
  });

  it("keeps the newest 20 runs, removes the oldest on the 21st, and cascades test deletion to its runs", async () => {
    const lia = await liaAgent("agent-test-retention");
    const { deps, clock } = await harness();
    const old = await withOrg(app, lia.organizationId, async (q) => {
      const ids: string[] = [];
      for (let i = 0; i < AGENT_TEST_RUNS_KEPT; i++) {
        const row = await q.one<{ id: string }>(
          "insert into agent_test_runs (organization_id, test_id, status, engine, config_hash, started_at, finished_at) values ($1, $2, 'passed', 'simulated', 'x', $3, $3) returning id",
          [lia.organizationId, lia.testId, new Date(clock.now().getTime() - (AGENT_TEST_RUNS_KEPT - i) * 60_000)],
        );
        if (row) ids.push(row.id);
      }
      return ids;
    });
    const { runId } = await run(deps, lia.organizationId, lia.testId);

    const kept = (await runsOf(lia.organizationId, lia.testId)).map((row) => row.id);
    expect(kept).toHaveLength(AGENT_TEST_RUNS_KEPT);
    expect(kept).not.toContain(old[0]);
    expect(kept).toEqual([...old.slice(1), runId]);

    await withOrg(app, lia.organizationId, (q) => q.exec("delete from agent_tests where id = $1", [lia.testId]));
    expect(await countAll("agent_test_runs", lia.organizationId)).toBe(0);
  });

  it("stops the run with error/tool_loop when a turn makes more than 8 tool calls", async () => {
    const organizationId = await createOrganization(app, "agent-test-loop");
    const agentId = await createAgent(app, organizationId, {
      tools: ["create_task"],
      instructions: script([{ expectUserAudio: 1 }, ...Array.from({ length: 9 }, () => ({ toolCall: { name: "create_task", args: { title: "x" } } }))]),
    });
    const testId = await createTest(app, organizationId, agentId, [{ user: "Oi", expect: { tools: [{ tool: "create_task", result: { ok: true } }], onlyThese: false } }, { user: "De novo" }]);
    const { deps } = await harness();
    const { outcome } = await run(deps, organizationId, testId);
    expect(outcome).toMatchObject({ status: "error", errorCode: "tool_loop" });
    expect(outcome.turns[0]?.tools).toHaveLength(9);
    expect((await runsOf(organizationId, testId))[0]).toMatchObject({ status: "error", error_code: "tool_loop" });
  });

  it("stops the run with error/turn_timeout after 30 s without a response for the turn", async () => {
    const simulated = createSimulatedEngine();
    // An engine that accepts a text session and never replies.
    const mute: VoiceEngine = {
      ...simulated,
      id: "mute",
      async connect(config, key) {
        const session = await simulated.connect(config, key);
        return {
          on: (event, handler) => (event === "turnDone" ? undefined : session.on(event, handler)),
          sendAudio: () => undefined,
          sendToolResult: () => undefined,
          say: () => undefined,
          closeCallerTurn: () => undefined,
          sendUserText: () => undefined,
          close: () => session.close(),
        };
      },
    };
    const organizationId = await createOrganization(app, "agent-test-timeout");
    const agentId = await createAgent(app, organizationId, { engine: "mute", instructions: script([{ expectUserAudio: 1 }]) });
    const testId = await createTest(app, organizationId, agentId, [{ user: "Oi" }]);
    const { deps, timers } = await harness([mute]);
    const started = await startAgentTest(deps, { organizationId, testId });
    if (!("runId" in started)) throw new Error(started.message);
    await waitFor(async () => timers.held().includes(AGENT_TEST_TURN_TIMEOUT_MS), "the turn deadline to be armed");
    expect(timers.fire(AGENT_TEST_TURN_TIMEOUT_MS)).toBe(1);
    expect(await started.done).toMatchObject({ status: "error", errorCode: "turn_timeout" });
    expect((await runsOf(organizationId, testId))[0]).toMatchObject({ status: "error", error_code: "turn_timeout" });
  });

  it("stops the run with error/engine_failed when the engine fails mid-run", async () => {
    const organizationId = await createOrganization(app, "agent-test-engine-failed");
    const agentId = await createAgent(app, organizationId, { instructions: script([{ expectUserAudio: 1 }, { fail: "o provedor caiu" }]) });
    const testId = await createTest(app, organizationId, agentId, [{ user: "Oi" }, { user: "Alô?" }]);
    const { deps } = await harness();
    expect((await run(deps, organizationId, testId)).outcome).toMatchObject({ status: "error", errorCode: "engine_failed" });
  });

  it("an engine without text mode cannot run the test and the refusal creates no run", async () => {
    const organizationId = await createOrganization(app, "agent-test-no-text");
    const { textMode: _textMode, ...audioOnly } = { ...createSimulatedEngine(), id: "audio-only" };
    const agentId = await createAgent(app, organizationId, { engine: "audio-only" });
    const testId = await createTest(app, organizationId, agentId, [{ user: "Oi" }]);
    const { deps } = await harness([audioOnly]);
    expect(await startAgentTest(deps, { organizationId, testId })).toMatchObject({ code: "engine_no_text_mode" });
    expect(await countAll("agent_test_runs", organizationId)).toBe(0);
  });
});

describe("orphaned test runs at process startup", { timeout: 120_000 }, () => {
  it("changes `running` to error/process_restarted, keeps `passed` intact, and changes nothing on replay", async () => {
    const clock = fakeClock();
    const first = await liaAgent("agent-test-orphan-a");
    const second = await liaAgent("agent-test-orphan-b");
    const insertRun = (org: { organizationId: string; testId: string }, status: string) =>
      withOrg(app, org.organizationId, (q) =>
        q.one<{ id: string }>(
          "insert into agent_test_runs (organization_id, test_id, status, engine, config_hash, started_at, finished_at) values ($1, $2, $3, 'simulated', 'x', $4, case when $3 = 'running' then null else $4::timestamptz end) returning id",
          [org.organizationId, org.testId, status, clock.now()],
        ),
      );
    const runningA = await insertRun(first, "running");
    const runningB = await insertRun(second, "running");
    const passed = await insertRun(first, "passed");
    const before = (await runsOf(first.organizationId, first.testId)).find((row) => row.id === passed?.id);

    clock.advance(5000);
    const logs: string[] = [];
    expect(await closeOrphanTestRuns(app, clock, (_level, message) => void logs.push(message))).toBeGreaterThanOrEqual(2);
    for (const [org, runRow] of [[first, runningA], [second, runningB]] as const) {
      expect((await runsOf(org.organizationId, org.testId)).find((row) => row.id === runRow?.id)).toMatchObject({ status: "error", error_code: "process_restarted", finished_at: clock.now() });
    }
    expect((await runsOf(first.organizationId, first.testId)).find((row) => row.id === passed?.id)).toEqual(before);
    expect(logs).toContain("agent test runs left open by the previous process were closed");

    clock.advance(5000);
    expect(await closeOrphanTestRuns(app, clock, () => undefined)).toBe(0);
    expect((await runsOf(first.organizationId, first.testId)).find((row) => row.id === runningA?.id)?.finished_at).not.toEqual(clock.now());
  });

  // Test startup wiring separately from the function above. Without the call in `startVoiceServer`, the
  // orphaned run remains `running` after the process starts.
  it("startup closes a `running` test left by the previous voice process", async () => {
    const org = await liaAgent("agent-test-orphan-startup");
    const clock = fakeClock();
    const orphan = await withOrg(app, org.organizationId, (q) =>
      q.one<{ id: string }>("insert into agent_test_runs (organization_id, test_id, status, engine, config_hash, started_at) values ($1, $2, 'running', 'simulated', 'x', $3) returning id", [org.organizationId, org.testId, clock.now()]),
    );
    clock.advance(5000);
    const scratch = await mkdtemp(path.join(tmpdir(), "deskvoice-agent-test-"));
    const timers = testSchedule();
    const server = await startVoiceServer({
      db: app,
      clock,
      engines: new Map([["simulated", createSimulatedEngine()]]),
      tools: await loadTools(),
      ari: fakeAri(),
      secretKey,
      audioSocketPort: 0,
      internalPort: 0,
      webPort: 0,
      internalToken: "token-de-teste",
      trunksFile: path.join(scratch, "trunks.conf"),
      publicIp: "203.0.113.10",
      host: "127.0.0.1",
      schedule: timers.schedule,
      resolveName: async () => ["192.0.2.53"],
      now: timers.now,
    });
    try {
      expect((await runsOf(org.organizationId, org.testId)).find((row) => row.id === orphan?.id)).toMatchObject({ status: "error", error_code: "process_restarted", finished_at: clock.now() });
    } finally {
      await server.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
