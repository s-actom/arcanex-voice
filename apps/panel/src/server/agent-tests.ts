// Agent tests in the panel (Vapi research item 7, slice 7c, section 5.6 of
// docs/specs/2026-11-21-testes-do-agente.md). The panel stores and reads tests and runs. The voice process
// (`POST /agent-tests/run`) runs tests and reports the current configuration snapshot and engine test
// support (`POST /agent-tests/state`) because it owns the tools offered to the engine.
import { agentTestTurns, type OrgQuery } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, notFound, type ServerDeps } from "./context";
import { voiceRequest } from "./voice";

/** Maximum tests per agent (section 5.4). */
export const AGENT_TESTS_PER_AGENT = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ID from a route segment that `handle` does not validate because it checks only `id`. Return 404 for a malformed ID. */
export function segmentId(value: string | undefined): string {
  if (value === undefined || !UUID.test(value)) throw notFound();
  return value;
}

export const agentTestBody = z.strictObject({
  name: z.string().trim().min(1).max(120),
  turns: agentTestTurns,
});

export interface AgentTestRunSummary {
  id: string;
  status: "running" | "passed" | "failed" | "error";
  errorCode: string | null;
  configHash: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface AgentTestRunDetail extends AgentTestRunSummary {
  testId: string;
  engine: string;
  turns: unknown[];
}

const RUN_COLUMNS = `r.id, r.status, r.error_code as "errorCode", r.config_hash as "configHash", r.started_at as "startedAt", r.finished_at as "finishedAt"`;

export async function requireAgentTest(q: OrgQuery, agentId: string, testId: string): Promise<void> {
  if (!(await q.one("select 1 from agent_tests where id = $1 and agent_id = $2", [testId, agentId]))) throw notFound();
}

/** The agent's tests, each with its most recent run. */
export async function listAgentTests(q: OrgQuery, agentId: string) {
  return q.many<{ id: string; name: string; turns: unknown; updatedAt: string; lastRun: AgentTestRunSummary | null }>(
    `select t.id, t.name, t.turns, t.updated_at as "updatedAt",
            (select row_to_json(last) from (
               select ${RUN_COLUMNS} from agent_test_runs r where r.test_id = t.id order by r.started_at desc, r.id desc limit 1
             ) last) as "lastRun"
       from agent_tests t where t.agent_id = $1 order by t.created_at, t.id`,
    [agentId],
  );
}

export async function agentTestRun(q: OrgQuery, testId: string, runId: string): Promise<AgentTestRunDetail> {
  const run = await q.one<AgentTestRunDetail>(`select ${RUN_COLUMNS}, r.test_id as "testId", r.engine, r.turns from agent_test_runs r where r.id = $1 and r.test_id = $2`, [runId, testId]);
  if (!run) throw notFound();
  return run;
}

const stateSchema = z.object({ textMode: z.boolean(), configHash: z.string().nullable() });

/**
 * Current agent state reported by voice. If the process is down, the panel still shows tests and results.
 * `textMode` and `configHash` are null and the configuration change warning is hidden.
 */
export async function agentTestState(deps: ServerDeps, organizationId: string, agentId: string): Promise<{ textMode: boolean | null; configHash: string | null }> {
  try {
    return await voiceRequest(deps, "POST", "/agent-tests/state", stateSchema, { organizationId, agentId });
  } catch (error) {
    if (error instanceof ApiError) return { textMode: null, configHash: null };
    throw error;
  }
}
