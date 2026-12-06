// Agent test runner (Vapi research item 7, sections 5.4 and 5.5 in
// docs/specs/2026-11-21-testes-do-agente.md). Slice 7a added the simulated engine; 7b added a keyed
// engine (OpenAI Realtime in text mode), `POST /agent-tests/run`, pre-run refusal reasons, ledger
// entries (`usage_ledger`, `source = 'test'`), and the run's spending cap.
//
// Test runs execute no tools. The fence in `fences/agent-test-runs-no-tool.test.ts` checks that
// this file does not import `runTool`. When the model requests a tool, record the request in its
// turn and return the test's configured `result`. Test runs write nothing to `calls` or
// `call_events`.
import {
  agentTestTurns,
  configHash,
  decryptSecret,
  judgeTurn,
  SPEND_CAP_REACHED,
  spendCapReached,
  storableJsonText,
  withOrg,
  type AgentTestTurn,
  type Clock,
  type Db,
  type HappenedTurn,
  type OrgQuery,
  type ToolExpectation,
  type TurnVerdict,
} from "@deskvoice/core";
import { handoffTargetsOf, type Tool } from "@deskvoice/tools";
import { estimateCostMicrocents, MICROCENTS_PER_CENT, type Usage, type VoiceEngine, type VoiceSession, type VoiceSessionConfig } from "@deskvoice/voice-engine";
import { messageOf, silentLogger, type Logger } from "./log";
import { composeInstructions, enabledToolsFor, engineKeySetting, inboundOpening, RECORDING_NOTICE_SETTING, recordingNoticeOf, sessionConfig, sessionMcpServers, type SessionAgent } from "./session-config";
import { realSchedule, type Schedule } from "./transport";

/** Quanto um turno espera a resposta do agente terminar. Estourou: `error`, `turn_timeout`. */
export const AGENT_TEST_TURN_TIMEOUT_MS = 30_000;
/** Quantos pedidos de ferramenta cabem num turno. Passou: `error`, `tool_loop`. */
export const AGENT_TEST_MAX_TOOL_CALLS_PER_TURN = 8;
/** Number of runs retained for each test. Saving a new run removes the oldest excess runs. */
export const AGENT_TEST_RUNS_KEPT = 20;
/** Maximum turns per test, matching `agentTestTurns`. */
const AGENT_TEST_MAX_TURNS = 12;
/**
 * Run deadline: 12 turns at 30 s plus 60 s of slack (7 minutes). A `running` row older than that is
 * orphaned, for example after a restart or uncaught exception. It does not cause `test_run_busy`
 * and is closed as `process_restarted` before a new run.
 */
export const AGENT_TEST_STALE_MS = AGENT_TEST_MAX_TURNS * AGENT_TEST_TURN_TIMEOUT_MS + 60_000;

/** Response sent when the model asks for a tool without a configured test result. */
export const NO_WRITTEN_RESULT = { ok: false, message: "This tool has no scripted response in the test." } as const;

export type AgentTestErrorCode = "turn_timeout" | "tool_loop" | "cost_ceiling" | "engine_failed";
export type AgentTestStatus = "passed" | "failed" | "error";

export interface AgentTestDeps {
  db: Db;
  clock: Clock;
  engines: Map<string, VoiceEngine>;
  tools: Map<string, Tool>;
  /**
   * Key that decrypts organization secrets such as the engine key. Without it, only keyless engines
   * can run.
   */
  secretKey?: Buffer;
  schedule?: Schedule;
  log?: Logger;
}

/** One run turn in the form stored by `agent_test_runs.turns`. */
export interface AgentTestRunTurn {
  user: string;
  says: string;
  tools: { name: string; args: unknown; result: unknown }[];
  verdict: TurnVerdict;
}

export interface AgentTestOutcome {
  status: AgentTestStatus;
  errorCode: AgentTestErrorCode | null;
  turns: AgentTestRunTurn[];
}

/**
 * Reasons a run did not start. No refusal creates a run or connects the engine. `test_not_found`
 * also covers a missing agent because its tests are removed by `on delete cascade`.
 */
export type AgentTestRefusalCode = "test_not_found" | "invalid_test" | typeof SPEND_CAP_REACHED | "test_run_busy" | "engine_no_text_mode" | "engine_not_configured";

export type StartedAgentTest = { runId: string; configHash: string; done: Promise<AgentTestOutcome> } | { code: AgentTestRefusalCode; message: string };

interface TestRow extends SessionAgent {
  agent_id: string;
  turns: unknown;
  instructions: string;
  greeting: string | null;
  engine: string;
  agent_tools: string[];
  cost_ceiling_cents: number;
}

type Refusal = { code: AgentTestRefusalCode; message: string };

/** Agent fields needed to assemble a test session. */
interface AssembledAgent extends SessionAgent {
  instructions: string;
  greeting: string | null;
  agent_tools: string[];
}

/**
 * Builds the test session and configuration fingerprint (`configHash`). Both the actual run and
 * dashboard state (`agentTestState`) use it, so the state describes what the next run will record.
 * Uses the inbound call assembly (`session-config.ts`) in text mode, with the same instructions,
 * handoff destinations, tools including `transfer_to_agent`, and recording notice before greeting.
 * No caller number means no number memory. A handoff request in a test receives its configured
 * `result` like any other tool without switching agents.
 */
async function assemble(
  q: OrgQuery,
  deps: Pick<AgentTestDeps, "tools" | "secretKey" | "log">,
  organizationId: string,
  agentId: string,
  agent: AssembledAgent,
  engine: VoiceEngine,
  instructionsOverride: string | undefined,
): Promise<{ config: VoiceSessionConfig; hash: string }> {
  const { targets } = await handoffTargetsOf(q, agentId);
  const instructions = composeInstructions(instructionsOverride ?? agent.instructions, targets);
  const log = deps.log ?? silentLogger;
  // `sessionMcpServers` reads MCP servers as it does for a call, offering the same tools.
  const mcpServers = await sessionMcpServers(q, deps.secretKey, log);
  const enabled = enabledToolsFor({ installed: deps.tools, names: agent.agent_tools, targets, canTransfer: true, returned: false, mcpServers, log });
  const notice = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, RECORDING_NOTICE_SETTING]);
  const config = sessionConfig(agent, instructions, inboundOpening(recordingNoticeOf(notice?.value, agent.language), agent.greeting), enabled, "text");
  return { config, hash: configHash({ instructions, tools: config.tools, engine: engine.id, model: null, language: agent.language }) };
}

/** Test status read by the dashboard from the voice process (slice 7c). */
export type AgentTestState = { textMode: boolean; configHash: string | null } | { code: "agent_not_found"; message: string };

/**
 * Reports test support and current configuration fingerprint without creating a run, opening the
 * engine, or reading its key. An engine without `textMode` returns `configHash: null`.
 */
export async function agentTestState(deps: Pick<AgentTestDeps, "db" | "engines" | "tools" | "secretKey" | "log">, input: { organizationId: string; agentId: string }): Promise<AgentTestState> {
  return withOrg(deps.db, input.organizationId, async (q) => {
    const agent = await q.one<AssembledAgent & { engine: string }>(
      `select instructions, greeting, engine, language, tools as agent_tools, voice_id, vocabulary, listening_environment from agents where id = $1`,
      [input.agentId],
    );
    if (!agent) return { code: "agent_not_found", message: "This agent does not exist in this organization." };
    const engine = deps.engines.get(agent.engine);
    if (!engine?.textMode) return { textMode: false, configHash: null };
    const { hash } = await assemble(q, deps, input.organizationId, input.agentId, agent, engine, undefined);
    return { textMode: true, configHash: hash };
  });
}

/**
 * Starts a test and returns after the row is `running`, with the conversation continuing through
 * `done`. Pre-run refusals create no row. `overrides.instructions` replaces instructions as the
 * simulated call script does through `SIMULATED_PREFIX`. The fingerprint (`config_hash`) represents
 * what the engine received.
 */
export async function startAgentTest(
  deps: AgentTestDeps,
  input: { organizationId: string; testId: string; requestedBy?: string | null },
  overrides: { instructions?: string } = {},
): Promise<StartedAgentTest> {
  const { db, clock } = deps;
  const { organizationId } = input;
  const log = deps.log ?? silentLogger;
  const schedule = deps.schedule ?? realSchedule;

  // Handle refusals and run creation in one transaction locked by organization, so parallel
  // requests cannot create two runs and the second sees the first result.
  const prepared = await withOrg(db, organizationId, async (q): Promise<Refusal | { runId: string; row: TestRow; turns: AgentTestTurn[]; engine: VoiceEngine; apiKey: string; config: VoiceSessionConfig; hash: string }> => {
    await q.exec("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`agent_test_runs:${organizationId}`]);
    const row = await q.one<TestRow>(
      `select t.agent_id, t.turns, a.instructions, a.greeting, a.engine, a.language, a.tools as agent_tools, a.voice_id, a.vocabulary,
              a.listening_environment, a.cost_ceiling_cents
         from agent_tests t join agents a on a.organization_id = t.organization_id and a.id = t.agent_id
        where t.id = $1`,
      [input.testId],
    );
    if (!row) return { code: "test_not_found", message: "This test does not exist in this organization." };
    const parsed = agentTestTurns.safeParse(row.turns);
    if (!parsed.success) return { code: "invalid_test", message: `The saved test is not valid: ${parsed.error.issues[0]?.message ?? "unknown problem"}` };
    // The test contributes to the same organization monthly cap as any call.
    if ((await spendCapReached(q, clock.now())).reached) {
      return { code: SPEND_CAP_REACHED, message: "This organization reached its monthly spending cap. The installation administration can change the cap." };
    }
    // Allow one active run per organization. Close a past-deadline run here as on startup
    // (`closeOrphanTestRuns`) so it does not block future tests.
    const now = clock.now();
    await q.exec(
      "update agent_test_runs set status = 'error', error_code = 'process_restarted', finished_at = $1 where status = 'running' and started_at <= $2",
      [now, new Date(now.getTime() - AGENT_TEST_STALE_MS)],
    );
    if (await q.one("select 1 from agent_test_runs where status = 'running' limit 1")) {
      return { code: "test_run_busy", message: "Another test of this organization is running. Wait for it to finish, and run again." };
    }
    const engine = deps.engines.get(row.engine);
    if (!engine?.textMode) return { code: "engine_no_text_mode", message: `The voice engine "${row.engine}" does not run tests yet.` };
    let apiKey = "";
    if (!engine.keyless) {
      const stored = await q.one<{ value: unknown }>("select value from settings where organization_id = $1 and key = $2", [organizationId, engineKeySetting(engine.id)]);
      if (typeof stored?.value !== "string" || !deps.secretKey) return { code: "engine_not_configured", message: `No API key is saved for the voice engine "${engine.label}".` };
      try {
        apiKey = decryptSecret(stored.value, deps.secretKey);
      } catch (error) {
        return { code: "engine_not_configured", message: `The saved API key of the voice engine "${engine.label}" cannot be read (${messageOf(error)}).` };
      }
    }

    const { config, hash } = await assemble(q, deps, organizationId, row.agent_id, row, engine, overrides.instructions);

    const run = await q.one<{ id: string }>(
      "insert into agent_test_runs (organization_id, test_id, status, engine, model, config_hash, requested_by, started_at) values ($1, $2, 'running', $3, null, $4, $5, $6) returning id",
      [organizationId, input.testId, engine.id, hash, input.requestedBy ?? null, now],
    );
    if (!run) throw new Error("Agent test run was not created");
    // Keep the newest runs including the current one. Cost records for pruned runs remain, using
    // `on delete set null (test_run_id)`.
    await q.exec(
      `delete from agent_test_runs where test_id = $1 and id not in (
         select id from agent_test_runs where test_id = $1 order by started_at desc, id desc limit $2)`,
      [input.testId, AGENT_TEST_RUNS_KEPT],
    );
    return { runId: run.id, row, turns: parsed.data, engine, apiKey, config, hash };
  });
  if ("code" in prepared) return prepared;
  const { runId, row, engine, apiKey, config, hash } = prepared;

  // Each engine `usage` produces a ledger row in emission order, charged at its own rate. The
  // agent's call `cost_ceiling_cents` also caps a test run. Zero means uncapped.
  let spentMicrocents = 0;
  let ledger: Promise<unknown> = Promise.resolve();
  const meter = (usage: Usage): boolean => {
    const microcents = estimateCostMicrocents(engine.pricing, usage);
    spentMicrocents += microcents;
    const at = clock.now();
    ledger = ledger.then(() =>
      withOrg(db, organizationId, (q) =>
        q.exec(
          `insert into usage_ledger (organization_id, test_run_id, engine, agent_id, seconds, input_tokens, output_tokens, cost_cents, cost_microcents, source, at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'test', $10)`,
          [
            organizationId,
            runId,
            engine.id,
            row.agent_id,
            Math.round(usage.seconds ?? 0),
            (usage.inputTokens ?? 0) + (usage.textInputTokens ?? 0) + (usage.cachedInputTokens ?? 0),
            (usage.outputTokens ?? 0) + (usage.textOutputTokens ?? 0),
            Math.round(microcents / MICROCENTS_PER_CENT),
            microcents,
            at,
          ],
        ),
      ).catch((error: unknown) => log("error", "could not record the cost of an agent test", { runId, error: messageOf(error) })),
    );
    return row.cost_ceiling_cents > 0 && spentMicrocents >= row.cost_ceiling_cents * MICROCENTS_PER_CENT;
  };

  const done = converse(engine, apiKey, config, prepared.turns, schedule, meter)
    .catch((error: unknown): AgentTestOutcome => {
      log("error", "agent test run failed", { runId, error: messageOf(error) });
      return { status: "error", errorCode: "engine_failed", turns: [] };
    })
    .then(async (outcome) => {
      await ledger;
      await withOrg(db, organizationId, (q) =>
        q.exec("update agent_test_runs set status = $2, error_code = $3, turns = $4, finished_at = $5 where id = $1 and status = 'running'", [
          runId,
          outcome.status,
          outcome.errorCode,
          storableJsonText(outcome.turns),
          clock.now(),
        ]),
      );
      return outcome;
    });
  return { runId, configHash: hash, done };
}

/**
 * Runs the test conversation one turn at a time in text mode without executing tools. `meter`
 * writes each `usage` event and blocks the next turn if the cap is reached.
 */
async function converse(
  engine: VoiceEngine,
  apiKey: string,
  config: VoiceSessionConfig,
  turns: AgentTestTurn[],
  schedule: Schedule,
  meter: (usage: Usage) => boolean,
): Promise<AgentTestOutcome> {
  const voice: VoiceSession = await engine.connect(config, apiKey);
  const recorded: AgentTestRunTurn[] = [];
  // Agent activity between caller text and `turnDone`. Before the initial caller text, opening
  // speech is not scored, but any tool request during opening counts in turn one.
  let bucket: { says: string[]; tools: AgentTestRunTurn["tools"] } = { says: [], tools: [] };
  let expectations: ToolExpectation[] = [];
  let used = new Set<ToolExpectation>();
  type Ended = "done" | "closed" | "tool_loop" | "cost_ceiling";
  let waiter: ((ended: Ended) => void) | undefined;
  let closed = false;
  let failed = false;
  // Later engine events do not change a finished run's outcome. Their costs still belong to that
  // run.
  let finished = false;
  let ceiling = false;
  const settle = (ended: Ended): void => {
    const resolve = waiter;
    waiter = undefined;
    resolve?.(ended);
  };

  voice.on("transcript", (turn) => {
    if (turn.speaker === "agent") bucket.says.push(turn.text);
  });
  voice.on("toolCall", (call) => {
    // Match the tool name to an unused scripted response in this turn.
    const written = expectations.find((expectation) => expectation.tool === call.name && !used.has(expectation));
    if (written) used.add(written);
    const result = written ? written.result : NO_WRITTEN_RESULT;
    bucket.tools.push({ name: call.name, args: call.args, result });
    if (bucket.tools.length > AGENT_TEST_MAX_TOOL_CALLS_PER_TURN) {
      settle("tool_loop");
      return;
    }
    voice.sendToolResult(call.id, result);
  });
  voice.on("turnDone", () => settle("done"));
  // Record each turn's usage immediately on emission, such as OpenAI `response.done` before turn
  // end. If `response.done` arrives during close after timeout, tool loop, or spending cap, the
  // provider still billed it. Add it to the ledger and monthly cap without changing the outcome. A
  // zero `usage` event from the text simulator on close makes no ledger row.
  voice.on("usage", (usage) => {
    if (Object.values(usage).every((amount) => !amount)) return;
    const reached = meter(usage);
    if (finished) return;
    if (reached && !ceiling) {
      ceiling = true;
      settle("cost_ceiling");
    }
  });
  voice.on("error", () => {
    failed = true;
  });
  voice.on("closed", () => {
    closed = true;
    settle("closed");
  });

  const wait = (): Promise<Ended | "timeout"> =>
    new Promise((resolve) => {
      if (ceiling) return resolve("cost_ceiling");
      if (closed) return resolve("closed");
      const cancel = schedule(() => {
        waiter = undefined;
        resolve("timeout");
      }, AGENT_TEST_TURN_TIMEOUT_MS);
      waiter = (ended) => {
        cancel();
        resolve(ended);
      };
    });

  const finish = async (outcome: AgentTestOutcome): Promise<AgentTestOutcome> => {
    finished = true;
    await voice.close();
    return outcome;
  };
  const verdicts = (): AgentTestStatus => (recorded.every((turn) => turn.verdict.passed) ? "passed" : "failed");

  try {
    // If there is a greeting, the agent speaks first as in a call. Turn 1 starts after opening.
    if (config.greeting) {
      const opened = await wait();
      if (opened === "timeout") return await finish({ status: "error", errorCode: "turn_timeout", turns: recorded });
      if (opened === "tool_loop") return await finish({ status: "error", errorCode: "tool_loop", turns: recorded });
      if (opened === "cost_ceiling") return await finish({ status: "error", errorCode: "cost_ceiling", turns: recorded });
      if (opened === "closed") return await finish({ status: "error", errorCode: "engine_failed", turns: recorded });
    }
    for (const [index, turn] of turns.entries()) {
      bucket = { says: [], tools: index === 0 ? bucket.tools : [] };
      expectations = turn.expect?.tools ?? [];
      used = new Set();
      if (closed) return await finish({ status: "error", errorCode: "engine_failed", turns: recorded });
      const ended = wait();
      voice.sendUserText?.(turn.user);
      const how = await ended;
      const happened: HappenedTurn = { tools: bucket.tools.map(({ name, args }) => ({ name, args })), says: bucket.says.join(" ") };
      const record: AgentTestRunTurn = { user: turn.user, says: happened.says, tools: bucket.tools, verdict: judgeTurn(turn.expect, happened) };
      if (how === "timeout") return await finish({ status: "error", errorCode: "turn_timeout", turns: [...recorded, record] });
      if (how === "tool_loop") return await finish({ status: "error", errorCode: "tool_loop", turns: [...recorded, record] });
      // Keep the turn that reached the run cap, then skip the next turn.
      if (how === "cost_ceiling") return await finish({ status: "error", errorCode: "cost_ceiling", turns: [...recorded, record] });
      recorded.push(record);
      // An engine error or closure before the last turn means the test did not finish.
      if (how === "closed" && (failed || index < turns.length - 1)) return await finish({ status: "error", errorCode: "engine_failed", turns: recorded });
    }
    return await finish({ status: verdicts(), errorCode: null, turns: recorded });
  } catch (error) {
    finished = true;
    await voice.close().catch(() => undefined);
    throw error;
  }
}
