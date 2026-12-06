import { z } from "zod";
import { handle } from "../../../../../../../../server/context";
import { requireAgentTest, segmentId } from "../../../../../../../../server/agent-tests";
import { requireActiveOrganization } from "../../../../../../../../server/shapes";
import { voiceRequest } from "../../../../../../../../server/voice";

// The panel requests the test run. The voice process rejects runs before they start if the monthly cap has
// been reached, another run is in progress, or the engine is untested or lacks a key. The panel receives its
// error code.
export const POST = handle(
  {
    configure: true,
    after: (_test, { deps, session, params }) =>
      voiceRequest(deps, "POST", "/agent-tests/run", z.object({ runId: z.string() }), { organizationId: session.organizationId, testId: params.testId, requestedBy: session.userId }),
  },
  async ({ q, params }) => {
    await requireActiveOrganization(q);
    await requireAgentTest(q, params.id ?? "", segmentId(params.testId));
  },
);
