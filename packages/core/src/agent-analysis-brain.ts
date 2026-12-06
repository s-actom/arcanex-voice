import { z } from "zod";

/**
 * Provider that reads the agent's call to produce the outcome and analysis after it ends, stored in
 * `agents.analysis_brain`. A null value follows the organization (`calls.analysis_brain`). `engine`
 * uses the agent's own engine even when the organization selected a brain. `brain` names a brain
 * and a model from its saved list. The panel validates on write and the routine validates on read.
 * An invalid selection skips call analysis without falling back to the organization or the engine.
 */
export const agentAnalysisBrain = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("engine") }).strict(),
  z.object({ kind: z.literal("brain"), brain: z.string().trim().min(1).max(100), model: z.string().trim().min(1).max(300) }).strict(),
]);
export type AgentAnalysisBrain = z.infer<typeof agentAnalysisBrain>;
