import { handle } from "../../../../server/context";
import { brainKeyCheckSetting, brainKeySetting, brainModelsSetting, listBrains, readBrainKeyCheck, readBrainModels } from "../../../../server/brains";

/**
 * Return the discovered brains and whether each has a key. `agents` lists the agents that selected this
 * brain for call analysis (IDs and names only) so the key removal confirmation can name the affected
 * analysis.
 */
export const GET = handle({ configure: true }, async ({ q }) => {
  const rows = await q.many<{ key: string; value: unknown }>("select key, case when secret then null else value end as value from settings where key like 'brain.%'");
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const choosers = await q.many<{ id: string; name: string; brain: string }>(
    "select id, name, analysis_brain->>'brain' as brain from agents where analysis_brain->>'kind' = 'brain' order by name, id",
  );
  return (await listBrains()).map((brain) => {
    const models = readBrainModels(byKey.get(brainModelsSetting(brain.id)));
    return {
      id: brain.id,
      label: brain.label,
      keyUrl: brain.keyUrl,
      // Only a brain with `chat` can speak in a pipeline call (slice 5b-1).
      chat: brain.chat !== undefined,
      configured: byKey.has(brainKeySetting(brain.id)),
      keyCheck: readBrainKeyCheck(byKey.get(brainKeyCheckSetting(brain.id))),
      modelCount: models?.models.length ?? null,
      fetchedAt: models?.fetchedAt ?? null,
      agents: choosers.filter((agent) => agent.brain === brain.id).map((agent) => ({ id: agent.id, name: agent.name })),
    };
  });
});
