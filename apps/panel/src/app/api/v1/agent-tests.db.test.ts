// Agent test page flow (item 7, slice 7c, section 6.1 of docs/specs/2026-11-21-testes-do-agente.md) through
// panel routes and the real voice process. It covers internal API, the 7b runner, and the simulated engine
// in text mode. Create a test through the form using `toTurns` to build its body, use the run button, and
// read the run as the panel does until it ends.
import { withOrg, withSystem } from "@deskvoice/core";
import { loadTools } from "@deskvoice/tools";
import { createSimulatedEngine, SIMULATED_PREFIX, type SimulatedScript } from "@deskvoice/voice-engine";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { agentTestState, startAgentTest, type AgentTestDeps } from "../../../../../voice/src/agent-test";
import { startInternalApi } from "../../../../../voice/src/internal-api";
import { createAgent, fakeClock, manualEngine, testSchedule } from "../../../../../voice/src/testing/db";
import { call, createOrganization, createUser, startPanel } from "../../../../test/kit";
import { blankTest, blankTool, toTurns, type TestDraft } from "../../(app)/agents/[id]/tests/form";
import { pollRun } from "../../(app)/agents/[id]/tests/poll";
import type { RunDetail, TestsList } from "../../(app)/agents/[id]/tests/view";
import { PATCH as patchAgent } from "./agents/[id]/route";
import { GET as listTests, POST as createTest } from "./agents/[id]/tests/route";
import { DELETE as deleteTest, PATCH as editTest } from "./agents/[id]/tests/[testId]/route";
import { POST as runTest } from "./agents/[id]/tests/[testId]/run/route";
import { GET as readRun } from "./agents/[id]/tests/[testId]/runs/[runId]/route";

const panel = startPanel();
const INTERNAL_TOKEN = "internal-test-token";
const unused = async (): Promise<never> => {
  throw new Error("not part of this test");
};
const timers = testSchedule();
const clock = fakeClock();
const deps: AgentTestDeps = {
  db: panel.app,
  clock,
  // The simulated engine runs tests. The manual engine lacks `textMode` and cannot run them.
  engines: new Map([
    ["simulated", createSimulatedEngine()],
    ["manual", manualEngine({ keyless: true }).engine],
  ]),
  tools: await loadTools(),
  schedule: timers.schedule,
};
const started: Promise<unknown>[] = [];
// Use the same wiring as `server.ts`. The run continues in the background and the route returns only its ID.
const voice = await startInternalApi({
  port: 0,
  host: "127.0.0.1",
  token: INTERNAL_TOKEN,
  handlers: {
    health: unused,
    applyTrunks: unused,
    outbound: unused,
    simulate: unused,
    web: unused,
    stopRecording: unused,
    whatsappCalls: { state: unused, connect: unused, disconnect: unused },
    async runAgentTest(input) {
      const run = await startAgentTest(deps, input);
      if (!("runId" in run)) return run;
      started.push(run.done);
      return { runId: run.runId };
    },
    agentTestState: (input) => agentTestState(deps, input),
  },
});

beforeEach(() => {
  panel.deps.fetch = (input, init) => fetch(input, init);
  panel.deps.voiceUrl = `http://127.0.0.1:${voice.port}`;
  panel.deps.internalToken = INTERNAL_TOKEN;
});
afterAll(async () => {
  await Promise.allSettled(started);
  await voice.close();
  await panel.close();
});

const script = (steps: SimulatedScript): string => SIMULATED_PREFIX + JSON.stringify(steps);
/** Simulated "modelo" creates Marina's follow-up and confirms it. `title` changes during the sabotage case. */
const marina = (title = "Remarcar a limpeza de pele da Marina", closing = "Pronto, a recepção retorna."): SimulatedScript => [
  { expectUserAudio: 1000 },
  { say: "Vou anotar o pedido para a recepção." },
  { toolCall: { name: "create_task", args: { title, details: "Prefere sexta de manhã." } } },
  { say: closing },
];

/** Fill the agent test as an editor would: an utterance, a tool, a field, and a snippet. */
function formDraft(): TestDraft {
  const draft = blankTest();
  draft.name = "Remarcação da Marina";
  const [turn] = draft.turns;
  if (!turn) throw new Error("blank test without a turn");
  turn.user = "Aqui é a Marina, preciso remarcar a limpeza de pele para sexta.";
  turn.tools = [{ ...blankTool("create_task"), args: [{ field: "title", kind: "contains", value: "Marina" }], answer: "Pendência aberta." }];
  turn.says = "recepção";
  return draft;
}

async function organization(label: string, options: { engine?: string; steps?: SimulatedScript } = {}) {
  const organizationId = await createOrganization(panel.app, label);
  const admin = await createUser(panel.app, organizationId, "admin");
  const operator = await createUser(panel.app, organizationId, "operator");
  const agentId = await createAgent(panel.app, organizationId, { engine: options.engine ?? "simulated", tools: ["create_task", "end_call"], instructions: script(options.steps ?? marina()) });
  return { organizationId, admin, operator, agentId };
}

const list = async (cookie: string, agentId: string): Promise<TestsList> => {
  const answer = await call(listTests, { cookie, params: { id: agentId } });
  expect(answer.status).toBe(200);
  return answer.data as TestsList;
};
const create = (cookie: string, agentId: string, draft: TestDraft = formDraft()) => call(createTest, { method: "POST", cookie, params: { id: agentId }, body: { name: draft.name, turns: toTurns(draft) } });
const run = (cookie: string, agentId: string, testId: string) => call(runTest, { method: "POST", cookie, params: { id: agentId, testId } });
const read = (cookie: string, agentId: string, testId: string, runId: string) => call(readRun, { cookie, params: { id: agentId, testId, runId } });

/** Run from the button and poll the same way as the panel (`pollRun`) until it finishes. */
async function runAndFollow(cookie: string, agentId: string, testId: string): Promise<RunDetail> {
  const answer = await run(cookie, agentId, testId);
  expect(answer.status).toBe(200);
  const { runId } = answer.data as { runId: string };
  const outcome = await pollRun(
    async () => {
      const got = await read(cookie, agentId, testId, runId);
      expect(got.status).toBe(200);
      return got.data as RunDetail;
    },
    { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), intervalMs: 20, giveUpMs: 30_000 },
  );
  if (!outcome.finished) throw new Error("the run did not finish");
  return outcome.run;
}

describe("Agent test panel through the routes", { timeout: 180_000 }, () => {
  it("An editor creates and runs the test from the form and sees 'passou'. The saved test matches the form", async () => {
    const org = await organization("agent-tests-pass");
    const created = await create(org.admin.cookie, org.agentId);
    expect(created.status).toBe(200);
    const testId = (created.data as { id: string }).id;

    const before = await list(org.admin.cookie, org.agentId);
    expect(before.textMode).toBe(true);
    expect(before.configHash).toMatch(/^[0-9a-f]{64}$/);
    expect(before.tests).toEqual([expect.objectContaining({ id: testId, name: "Remarcação da Marina", lastRun: null, stale: false, turns: toTurns(formDraft()) })]);

    const result = await runAndFollow(org.admin.cookie, org.agentId, testId);
    expect(result.status).toBe("passed");
    expect(result.turns).toEqual([
      expect.objectContaining({
        user: "Aqui é a Marina, preciso remarcar a limpeza de pele para sexta.",
        tools: [{ name: "create_task", args: expect.objectContaining({ title: "Remarcar a limpeza de pele da Marina" }), result: { ok: true, message: "Pendência aberta." } }],
        verdict: { passed: true, failures: [] },
      }),
    ]);
    // The run snapshot is the one the list reports as current.
    expect(result.configHash).toBe(before.configHash);
    expect((await list(org.admin.cookie, org.agentId)).tests[0]).toMatchObject({ lastRun: { id: result.id, status: "passed" }, stale: false });
  });

  it("A script that changes the argument fails and returns expected and actual values for side-by-side display", async () => {
    const org = await organization("agent-tests-fail", { steps: marina("Remarcar a limpeza de pele") });
    const testId = ((await create(org.admin.cookie, org.agentId)).data as { id: string }).id;

    const result = await runAndFollow(org.admin.cookie, org.agentId, testId);

    expect(result.status).toBe("failed");
    expect(result.turns[0]?.verdict.failures).toEqual([
      {
        reason: "args_mismatch",
        detail: {
          expected: { tool: "create_task", args: { title: { contains: "Marina" } } },
          got: { tool: "create_task", args: expect.objectContaining({ title: "Remarcar a limpeza de pele" }) },
        },
      },
    ]);
  });

  it("Editing the instructions shows 'não rodado com a configuração atual', and rerunning the test clears it", async () => {
    const org = await organization("agent-tests-stale");
    const testId = ((await create(org.admin.cookie, org.agentId)).data as { id: string }).id;
    await runAndFollow(org.admin.cookie, org.agentId, testId);
    expect((await list(org.admin.cookie, org.agentId)).tests[0]?.stale).toBe(false);

    // Apply the change from the agent page like an editor would.
    const patched = await call(patchAgent, { method: "PATCH", cookie: org.admin.cookie, params: { id: org.agentId }, body: { instructions: script(marina(undefined, "Pronto, a recepção retorna ainda hoje.")) } });
    expect(patched.status).toBe(200);
    const changed = await list(org.admin.cookie, org.agentId);
    expect(changed.tests[0]?.stale).toBe(true);
    // Users who can only view the agent see the same warning.
    expect((await list(org.operator.cookie, org.agentId)).tests[0]?.stale).toBe(true);

    // Start the second run later than the first. With a fixed time, both runs would share `started_at` and
    // "última" would be picked by the ID tiebreaker arbitrarily.
    clock.advance(60_000);
    const again = await runAndFollow(org.admin.cookie, org.agentId, testId);
    expect(again.configHash).toBe(changed.configHash);
    expect((await list(org.admin.cookie, org.agentId)).tests[0]).toMatchObject({ lastRun: { id: again.id }, stale: false });
  });

  it("Read-only users see the tests and results. Create, edit, run, and delete return 403 without changing anything", async () => {
    const org = await organization("agent-tests-viewer");
    const testId = ((await create(org.admin.cookie, org.agentId)).data as { id: string }).id;
    const result = await runAndFollow(org.admin.cookie, org.agentId, testId);

    expect((await list(org.operator.cookie, org.agentId)).tests).toEqual([expect.objectContaining({ id: testId, lastRun: expect.objectContaining({ status: "passed" }) })]);
    expect((await read(org.operator.cookie, org.agentId, testId, result.id)).data).toMatchObject({ status: "passed", turns: result.turns });

    const draft = formDraft();
    const body = { name: "Outro", turns: toTurns(draft) };
    const refused = [
      await call(createTest, { method: "POST", cookie: org.operator.cookie, params: { id: org.agentId }, body }),
      await call(editTest, { method: "PATCH", cookie: org.operator.cookie, params: { id: org.agentId, testId }, body }),
      await run(org.operator.cookie, org.agentId, testId),
      await call(deleteTest, { method: "DELETE", cookie: org.operator.cookie, params: { id: org.agentId, testId } }),
    ];
    expect(refused.map((answer) => [answer.status, answer.code])).toEqual([
      [403, "forbidden"],
      [403, "forbidden"],
      [403, "forbidden"],
      [403, "forbidden"],
    ]);
    const after = await list(org.admin.cookie, org.agentId);
    expect(after.tests.map((test) => [test.name, test.lastRun?.id])).toEqual([["Remarcação da Marina", result.id]]);
  });

  it("An editor updates and deletes a test and its runs. Another organization cannot see or run it", async () => {
    const org = await organization("agent-tests-edit");
    const other = await organization("agent-tests-edit-other");
    const testId = ((await create(org.admin.cookie, org.agentId)).data as { id: string }).id;

    const renamed = { ...formDraft(), name: "Marina, sexta" };
    expect((await call(editTest, { method: "PATCH", cookie: org.admin.cookie, params: { id: org.agentId, testId }, body: { name: renamed.name, turns: toTurns(renamed) } })).status).toBe(200);
    expect((await list(org.admin.cookie, org.agentId)).tests.map((test) => test.name)).toEqual(["Marina, sexta"]);

    // The other organization cannot access it through its own agent or this organization's agent.
    expect((await call(listTests, { cookie: other.admin.cookie, params: { id: org.agentId } })).status).toBe(404);
    expect((await run(other.admin.cookie, other.agentId, testId)).status).toBe(404);
    expect((await run(other.admin.cookie, org.agentId, testId)).status).toBe(404);
    expect((await call(deleteTest, { method: "DELETE", cookie: other.admin.cookie, params: { id: other.agentId, testId } })).status).toBe(404);

    await runAndFollow(org.admin.cookie, org.agentId, testId);
    expect((await call(deleteTest, { method: "DELETE", cookie: org.admin.cookie, params: { id: org.agentId, testId } })).status).toBe(200);
    expect((await list(org.admin.cookie, org.agentId)).tests).toEqual([]);
    const runsLeft = await withOrg(panel.app, org.organizationId, (q) => q.one<{ n: number }>("select count(*)::int as n from agent_test_runs where test_id = $1", [testId]));
    expect(runsLeft?.n).toBe(0);
  });

  it("A form the panel accepts but the database rejects returns 400. Agent test number 21 returns 409 with the limit", async () => {
    const org = await organization("agent-tests-limits");
    const invalid = await call(createTest, { method: "POST", cookie: org.admin.cookie, params: { id: org.agentId }, body: { name: "Vazio", turns: [] } });
    expect([invalid.status, invalid.code]).toEqual([400, "validation_error"]);

    for (let index = 0; index < 20; index += 1) expect((await create(org.admin.cookie, org.agentId)).status).toBe(200);
    const over = await create(org.admin.cookie, org.agentId);
    expect([over.status, over.code]).toEqual([409, "agent_tests_limit"]);
    expect(JSON.parse(over.text).error.detail).toEqual({ limit: 20 });
  });

  it("For an engine without textMode, the list shows `textMode: false` and the run returns the voice process refusal without creating a run", async () => {
    const org = await organization("agent-tests-no-text", { engine: "manual" });
    const testId = ((await create(org.admin.cookie, org.agentId)).data as { id: string }).id;

    const listed = await list(org.admin.cookie, org.agentId);
    expect([listed.textMode, listed.configHash]).toEqual([false, null]);
    const refused = await run(org.admin.cookie, org.agentId, testId);
    expect([refused.status, refused.code]).toEqual([422, "engine_no_text_mode"]);
    const runs = await withSystem(panel.app, (q) => q.one<{ n: number }>("select count(*)::int as n from agent_test_runs where test_id = $1", [testId]));
    expect(runs?.n).toBe(0);
  });

  it("When the voice process is down, the list still loads without claiming that the configuration changed", async () => {
    const org = await organization("agent-tests-voice-down");
    const testId = ((await create(org.admin.cookie, org.agentId)).data as { id: string }).id;
    await runAndFollow(org.admin.cookie, org.agentId, testId);

    panel.deps.voiceUrl = "http://127.0.0.1:9";
    const listed = await list(org.admin.cookie, org.agentId);
    expect([listed.textMode, listed.configHash]).toEqual([null, null]);
    expect(listed.tests[0]).toMatchObject({ lastRun: { status: "passed" }, stale: false });
  });

  it("Polling stops when the run closes as `process_restarted` and the panel stops spinning", async () => {
    const org = await organization("agent-tests-orphan");
    const testId = ((await create(org.admin.cookie, org.agentId)).data as { id: string }).id;
    const runId = await withOrg(panel.app, org.organizationId, async (q) => {
      const row = await q.one<{ id: string }>(
        "insert into agent_test_runs (organization_id, test_id, status, engine, config_hash, started_at) values ($1, $2, 'running', 'simulated', 'x', $3) returning id",
        [org.organizationId, testId, new Date("2026-03-01T14:00:00Z")],
      );
      return row?.id ?? "";
    });
    let reads = 0;
    const poll = pollRun(
      async () => {
        reads += 1;
        // On the second read, voice has restarted and closed the orphaned run.
        if (reads === 2) {
          await withOrg(panel.app, org.organizationId, (q) =>
            q.exec("update agent_test_runs set status = 'error', error_code = 'process_restarted', finished_at = $2 where id = $1", [runId, new Date("2026-03-01T14:08:00Z")]),
          );
        }
        return (await read(org.operator.cookie, org.agentId, testId, runId)).data as RunDetail;
      },
      { sleep: async () => undefined, intervalMs: 10, giveUpMs: 10_000 },
    );
    const outcome = await poll;
    expect(outcome).toMatchObject({ finished: true, run: { status: "error", errorCode: "process_restarted" } });
    expect(reads).toBe(2);
  });
});
