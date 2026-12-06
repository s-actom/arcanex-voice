import { engineClassifyTargetSetting } from "@deskvoice/voice-engine/types";
import { handle } from "../../../../server/context";
import { keyCheckSetting, readKeyCheck } from "../../../../server/engine-key";
import { engineKeySetting, listEngines } from "../../../../server/pieces";
import { pipelineUnavailable } from "../../../../server/pipeline";
import { classifyTargetView } from "../../../../server/settings";

export const GET = handle({}, async ({ q }) => {
  const rows = await q.many<{ key: string; value: unknown }>("select key, case when secret then null else value end as value from settings where key like 'engine.%'");
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  // The classification destination contains the endpoint key and is secret. Expose it only through the view,
  // which reports key availability without revealing the value.
  const targets = await q.many<{ key: string; value: unknown }>("select key, value from settings where key like 'engine.%.classify_target'");
  const targetOf = (engineId: string) => classifyTargetView(targets.find((row) => row.key === engineClassifyTargetSetting(engineId))?.value);
  // If this version's price table lacks the saved model and no endpoint is configured, the engine uses its
  // own model. The panel shows that fallback rather than presenting the unsupported model as active (issue
  // 239). Today this can only happen through configuration outside the panel or if a later version removes a
  // model from the table.
  const unmeasured = (engine: { id: string; classifyPricing?(model: string): unknown }): boolean => {
    const { baseUrl, model } = targetOf(engine.id);
    return baseUrl === null && model !== null && engine.classifyPricing?.(model) === undefined;
  };
  const unavailable = await pipelineUnavailable(q);
  return (await listEngines()).map((engine) => ({
    id: engine.id,
    label: engine.label,
    provider: engine.provider,
    processingLocation: engine.processingLocation,
    requiresKey: !engine.keyless,
    // Only an engine that declares support accepts a custom classification endpoint and model, and only that
    // engine shows the fields. Report whether the endpoint key exists.
    classifyTarget: engine.classifyTarget === true,
    baseUrl: targetOf(engine.id).baseUrl,
    classifyModel: targetOf(engine.id).model,
    classifyModelUnmeasured: unmeasured(engine),
    classifyKeyConfigured: targetOf(engine.id).apiKey.configured,
    voices: engine.voices ?? [],
    defaultVoice: engine.defaultVoice ?? null,
    keyConfigured: byKey.has(engineKeySetting(engine.id)),
    keyCheck: readKeyCheck(byKey.get(keyCheckSetting(engine.id))),
    priceCheckedOn: engine.pricing.checkedOn,
    priceSource: engine.pricing.source,
    // The pipeline (slice 5b-1) appears disabled in the list with a reason and is never an agent's engine.
    // The other engines keep their existing response shape.
    ...(engine.assembled === true && { assembled: true, unavailable }),
  }));
});
