import { storableJsonText } from "@deskvoice/core";
import { ApiError, handle } from "../../../../../../server/context";
import { AGENT_TESTS_PER_AGENT, agentTestBody, agentTestState, listAgentTests } from "../../../../../../server/agent-tests";
import { requireAgent } from "../../../../../../server/shapes";

// Agent tests (slice 7c). Anyone who can view the agent can view its tests and results. Anyone who can edit
// it (`configure`, as in `PATCH /agents/{id}`) can create, edit, delete, and run tests.
export const GET = handle(
  {
    // Fetch the current configuration snapshot from the voice process outside the transaction.
    after: async (tests: Awaited<ReturnType<typeof listAgentTests>>, { deps, session, params }) => {
      const state = await agentTestState(deps, session.organizationId, params.id ?? "");
      return {
        textMode: state.textMode,
        configHash: state.configHash,
        tests: tests.map((test) => ({
          ...test,
          // "Não rodado com a configuração atual" means the latest run used a different snapshot. When no
          // current snapshot is available, such as when voice is down or the engine is untested, the panel
          // makes no claim.
          stale: test.lastRun !== null && state.configHash !== null && test.lastRun.configHash !== state.configHash,
        })),
      };
    },
  },
  async ({ q, params }) => {
    await requireAgent(q, params.id ?? "");
    return listAgentTests(q, params.id ?? "");
  },
);

export const POST = handle({ body: agentTestBody, configure: true }, async ({ q, params, body }) => {
  await requireAgent(q, params.id ?? "");
  // Lock the agent so two concurrent requests cannot jointly exceed the cap.
  await q.exec("select 1 from agents where id = $1 for update", [params.id]);
  const count = await q.one<{ n: number }>("select count(*)::int as n from agent_tests where agent_id = $1", [params.id]);
  if ((count?.n ?? 0) >= AGENT_TESTS_PER_AGENT) {
    throw new ApiError(409, "agent_tests_limit", `An agent has at most ${AGENT_TESTS_PER_AGENT} tests.`, { limit: AGENT_TESTS_PER_AGENT });
  }
  return q.one<{ id: string }>(
    "insert into agent_tests (organization_id, agent_id, name, turns) select organization_id, id, $2, $3 from agents where id = $1 returning id",
    [params.id, body.name, storableJsonText(body.turns)],
  );
});
