// `pnpm demo`: uma chamada inteira no terminal, sem tronco, sem chave de IA e sem Asterisk.
// Sobe um Postgres descartável (o mesmo dos testes de banco), roda a chamada simulada em processo
// e imprime a linha do tempo que o painel mostraria.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { systemClock, withOrg, type Db } from "@deskvoice/core";
import { loadTools, type Tool } from "@deskvoice/tools";
import { loadEngines, SIMULATED_PREFIX, type VoiceEngine } from "@deskvoice/voice-engine";
import { createOrganization, openTestDbs } from "../../../../packages/core/test/helpers";
import startTestDatabase from "../../../../scripts/test-db-setup";
import { startAgentTest, type AgentTestOutcome } from "../agent-test";
import { createApprovalWaiter } from "../approvals";
import { messageOf } from "../log";
import { startSimulatedCall } from "../simulate";
import { LIA_TEST_NAME, LIA_TEST_TURNS, liaTestScript } from "./demo-agent-test";

const APPROVAL_DELAY_MS = 2500;
const TRANSFER_TO = "+5531988887777";

const print = (line = ""): void => void process.stdout.write(`${line}\n`);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const text = (value: unknown): string => (typeof value === "string" ? value : "");

function describeEvent(kind: string, payload: Record<string, unknown>): string {
  switch (kind) {
    case "call_started":
      return "Call received";
    case "call_answered":
      return `Agent answered (${text(payload.engine)} engine)`;
    case "recording_notice":
      return `Recording notice: ${text(payload.text)}`;
    case "transcript_user":
      return `Caller: ${text(payload.text)}`;
    case "transcript_agent":
      return `Agent:  ${text(payload.text)}`;
    case "tool_called":
      return `Called tool ${text(payload.name)}`;
    case "tool_result":
      return `Tool ${text(payload.name)} ${payload.ok ? "completed" : "failed"}`;
    case "human_notified":
      return `Team notified: ${text(payload.message)}`;
    case "approval_requested":
      return `Human approval requested: ${text(payload.question)} (defaults to ${payload.defaultOnTimeout === "approved" ? "approval" : "denial"} on timeout)`;
    case "approval_decided":
      return `Approval outcome: ${{ approved: "approved", denied: "denied", expired: "no response in time" }[text(payload.outcome)] ?? text(payload.outcome)}`;
    case "transfer_started":
      return `Transferring to ${text(payload.to)}: ${text(payload.reason)}`;
    case "call_ended":
      return `Call ended (${text(payload.status)}, reason: ${text(payload.reason)})`;
    case "follow_up_created":
      return "Created a follow-up task with an assignee and due time";
    case "task_queued":
      return `Queued after the call: ${text(payload.kind)}`;
    default:
      return kind;
  }
}

const json = (value: unknown): string => JSON.stringify(value);

function printVerdict(outcome: AgentTestOutcome): void {
  if (outcome.status === "passed") {
    print("Lia’s test passed");
    return;
  }
  print(outcome.status === "failed" ? "Lia’s test failed" : `Lia’s test did not finish (${outcome.errorCode ?? "error"})`);
  for (const [index, turn] of outcome.turns.entries()) {
    for (const failure of turn.verdict.failures) {
      print(`  Turn ${index + 1}: ${failure.reason}`);
      print(`    esperado: ${json(failure.detail.expected)}`);
      print(`    veio:     ${json(failure.detail.got)}`);
    }
  }
}

/**
 * O teste do agente (item 7, fatia 7a): uma conversa escrita, com o que se espera da Lia em cada
 * turno, rodada no motor simulado em modo texto. Nenhuma ferramenta roda: o teste devolve o
 * resultado escrito nele.
 */
async function runLiaTest(db: Db, organizationId: string, agentId: string, engines: Map<string, VoiceEngine>, tools: Map<string, Tool>): Promise<void> {
  const test = await withOrg(db, organizationId, (q) =>
    q.one<{ id: string }>("insert into agent_tests (organization_id, agent_id, name, turns) values ($1, $2, $3, $4) returning id", [organizationId, agentId, LIA_TEST_NAME, JSON.stringify(LIA_TEST_TURNS)]),
  );
  if (!test) throw new Error("Demo agent test was not created");
  print();
  print(`Agent test "${LIA_TEST_NAME}" uses ${LIA_TEST_TURNS.length} text turns in the simulator. No tools run.`);
  const started = await startAgentTest({ db, clock: systemClock, engines, tools }, { organizationId, testId: test.id }, { instructions: SIMULATED_PREFIX + JSON.stringify(liaTestScript()) });
  if (!("runId" in started)) throw new Error(`${started.code}: ${started.message}`);
  const outcome = await started.done;
  for (const [index, turn] of outcome.turns.entries()) {
    print(`  Turn ${index + 1}, caller: ${turn.user}`);
    print(`           agent:  ${turn.says}`);
    for (const tool of turn.tools) print(`           called ${tool.name}. The test returned ${json(tool.result)}`);
  }
  printVerdict(outcome);
  const run = await withOrg(db, organizationId, (q) => q.one<{ status: string; config_hash: string }>("select status, config_hash from agent_test_runs where id = $1", [started.runId]));
  print(`Saved run: ${run?.status ?? "?"}, configuration fingerprint ${run?.config_hash.slice(0, 12) ?? "?"}…`);
}

async function run(db: Db): Promise<void> {
  const organizationId = await createOrganization(db, "Clínica Bem Viver (demo)");
  const agent = await withOrg(db, organizationId, (q) =>
    q.one<{ id: string }>(
      `insert into agents (organization_id, name, role_label, instructions, greeting, engine, tools, transfer_to_e164)
       values ($1, 'Lia', 'Recepção', 'Você é a Lia, da recepção da Clínica Bem Viver.', 'Clínica Bem Viver, bom dia. Aqui é a Lia, assistente virtual da recepção. Como posso ajudar?', 'simulated', $2, $3)
       returning id`,
      [organizationId, ["create_task", "notify_human", "request_approval", "transfer_to_human", "end_call"], TRANSFER_TO],
    ),
  );
  if (!agent) throw new Error("Demo agent was not created");

  const approvals = await createApprovalWaiter(db);
  try {
    const [engines, tools] = await Promise.all([loadEngines(), loadTools()]);
    // A chave só decifra segredos de `settings`, e a demonstração não guarda nenhum.
    const started = await startSimulatedCall({ db, clock: systemClock, engines, tools, secretKey: randomBytes(32), approvals }, { organizationId, agentId: agent.id });
    if (!("callId" in started)) throw new Error(`${started.code}: ${started.message}`);
    const { callId, session } = started;
    print(`Simulated call ${callId} is running without a phone connection.`);

    // No produto, é aqui que alguém abre o painel e decide. A demonstração decide sozinha.
    const decide = (async (): Promise<void> => {
      for (;;) {
        const pending = await withOrg(db, organizationId, (q) => q.one<{ id: string; question: string }>("select id, question from approvals where call_id = $1 and status = 'pending'", [callId]));
        if (pending) {
          print(`The agent asked for approval ("${pending.question}") and is waiting with the caller on the line.`);
          print(`The demo approves automatically after ${APPROVAL_DELAY_MS / 1000} s. In the dashboard, a person makes the decision.`);
          await sleep(APPROVAL_DELAY_MS);
          await withOrg(db, organizationId, (q) => q.exec("update approvals set status = 'approved', decided_at = $2 where id = $1 and status = 'pending'", [pending.id, systemClock.now()]));
          return;
        }
        await sleep(100);
      }
    })();
    const outcome = await session.done;
    await decide;

    const timeline = await withOrg(db, organizationId, async (q) => ({
      events: await q.many<{ at: Date; kind: string; payload: Record<string, unknown> }>("select at, kind, payload from call_events where call_id = $1 order by id", [callId]),
      tasks: await q.many<{ kind: string; status: string }>("select kind, status from tasks where call_id = $1 order by created_at, kind", [callId]),
      notifications: await q.many<{ body: string }>("select body from notifications where call_id = $1 order by created_at", [callId]),
      usage: await q.one<{ seconds: number; cost_cents: number }>("select coalesce(sum(seconds), 0)::int as seconds, coalesce(sum(cost_cents), 0)::int as cost_cents from usage_ledger where call_id = $1", [callId]),
    }));
    const start = timeline.events[0]?.at.getTime() ?? 0;

    print();
    print("Call timeline");
    print("-------------------------");
    for (const event of timeline.events) print(`+${((event.at.getTime() - start) / 1000).toFixed(1).padStart(5)} s  ${describeEvent(event.kind, event.payload)}`);
    print();
    print(`Outcome: ${outcome.status} (${outcome.endReason})`);
    print(`Cost: US$${(outcome.costCents / 100).toFixed(2)} for ${timeline.usage?.seconds ?? 0} s of measured audio. The simulated engine is free. Real engine costs use provider pricing.`);
    print(`Dashboard notifications: ${timeline.notifications.length}`);
    print(`Queued tasks: ${timeline.tasks.map((task) => `${task.kind} (${task.status})`).join(", ")}`);
    print("The routines worker writes the call summary (summarize_call). This demo does not start the worker.");

    await runLiaTest(db, organizationId, agent.id, engines, tools);
  } finally {
    await approvals.close();
  }
}

try {
  execFileSync("docker", ["info"], { stdio: "ignore" });
} catch (error) {
  print(`The demo uses Docker to start a temporary database, but Docker did not respond (${messageOf(error).split("\n")[0]}).`);
  print("Install or start Docker and run `pnpm demo` again.");
  process.exit(1);
}

print("Starting a temporary PostgreSQL database and applying migrations...");
const stopDatabase = await startTestDatabase();
const { app, owner } = openTestDbs();
try {
  await run(app);
} catch (error) {
  print(`The demo failed: ${messageOf(error)}`);
  process.exitCode = 1;
} finally {
  await app.close();
  await owner.close();
  await stopDatabase();
  print("Removed the temporary database.");
}
