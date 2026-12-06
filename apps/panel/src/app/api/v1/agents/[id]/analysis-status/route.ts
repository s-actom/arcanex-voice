import { analysisStatus, toAnalysisDraft, type AnalysisStatus, type BrainModelOption, type BrainOption } from "../../../../../(app)/agents/[id]/analysis-choice";
import { handle, notFound } from "../../../../../../server/context";
import { brainKeyCheckSetting, brainKeySetting, brainModelsSetting, listBrains, readBrainKeyCheck, readBrainModels } from "../../../../../../server/brains";

/**
 * Anyone in the organization can view the choice, brain label, and notices for the agent whose calls are
 * analyzed (R4, slice 5b adjustment). `analysisStatus` uses the same rule (`analysisView`) as the settings
 * screen. `GET /brains` and `GET /brains/{brain}/models` read only whether a key exists, its test outcome,
 * and the cached model list. This read makes no external call and does not count toward the read limit. The
 * response omits the key, raw test result, model list, and other agents.
 */
export const GET = handle({}, async ({ q, params }): Promise<AnalysisStatus> => {
  const agent = await q.one<{ analysisBrain: unknown }>(`select analysis_brain as "analysisBrain" from agents where id = $1`, [params.id]);
  if (!agent) throw notFound();
  const analysis = toAnalysisDraft(agent.analysisBrain);
  if (analysis.kind !== "brain") return analysisStatus({ analysis, brains: undefined, models: undefined });

  // Do not read the key value. The secret column comes back null, as in `GET /brains`.
  const rows = await q.many<{ key: string; value: unknown }>("select key, case when secret then null else value end as value from settings where key like 'brain.%'");
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const discovered = await listBrains();
  const brains: BrainOption[] = discovered.map((brain) => ({
    id: brain.id,
    label: brain.label,
    configured: byKey.has(brainKeySetting(brain.id)),
    keyCheck: readBrainKeyCheck(byKey.get(brainKeyCheckSetting(brain.id))),
  }));
  // As in `GET /brains/{brain}/models`, an undiscovered brain has no list (404). If no list is cached,
  // return an empty list.
  const models: BrainModelOption[] | undefined = discovered.some((brain) => brain.id === analysis.brain)
    ? (readBrainModels(byKey.get(brainModelsSetting(analysis.brain)))?.models ?? [])
    : undefined;
  return analysisStatus({ analysis, brains, models });
});
