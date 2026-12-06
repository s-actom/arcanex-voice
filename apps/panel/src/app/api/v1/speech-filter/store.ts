import { decryptSecret, encryptSecret, recordOrgEvent, storableJsonText, type OrgQuery } from "@deskvoice/core";
// Import types by path because the package index loads directory discovery that the Next bundle does not
// provide.
import { DECISION_MODEL_SETTING, decisionModelKeySetting, decisionModelOf, type DecisionModel, type ProcessingLocation } from "@deskvoice/voice-engine/types";
import { z } from "zod";
import { ApiError, type ServerDeps, type Session } from "../../../../server/context";
import { readKeyCheck, storedKeyCheck, type KeyCheckView } from "../../../../server/engine-key";
import { listDecisionModels } from "../../../../server/pieces";
import { createRateLimiter } from "../../../../server/rate-limit";

/**
 * Speech filter settings (design R12, slice 7b). The selection lives in `calls.decision_model`, which voice
 * has read since slice 6. `decision_model.<id>.api_key` stores the encrypted model key. The generic
 * `settings` route does not handle these keys. Enabling the filter requires provider-specific confirmation
 * through this route.
 */

/** Record who confirmed sending data to the provider and when. Keep the person's name as it was then in case they leave the team. */
export const DECISION_MODEL_CONFIRMATION_SETTING = "calls.decision_model_confirmation";
/** Return the current model key's last test code, tested model, and time. Exclude the secret. */
export const decisionModelKeyCheckSetting = (modelId: string): string => `decision_model.${modelId}.key_check`;

const storedConfirmation = z.object({ model: z.string(), provider: z.string(), userId: z.string(), name: z.string(), at: z.string() });
export type Confirmation = z.infer<typeof storedConfirmation>;

/**
 * Models offered by the panel. Exclude the simulated model because it returns a neutral response without
 * reading input. Tests and simulated calls use it directly, but it does not filter real calls.
 *
 * Laya is also excluded for now (design R12, slice 8a). The component exists, but its image is unpublished
 * and the measured benchmark accuracy still needs to appear beside the option. Slice 9 lifts the filter and
 * adds that copy.
 */
const NOT_OFFERED: ReadonlySet<string> = new Set(["simulated", "laya"]);

export async function offeredModels(): Promise<DecisionModel[]> {
  return (await listDecisionModels()).filter((model) => !NOT_OFFERED.has(model.id)).toSorted((a, b) => a.label.localeCompare(b.label));
}

async function offeredModel(id: string): Promise<DecisionModel> {
  const model = (await offeredModels()).find((candidate) => candidate.id === id);
  if (!model) throw new ApiError(400, "unknown_decision_model", `"${id}" is not a decision model of this installation.`);
  return model;
}

/** This model sends the call transcript off the server. Ask for confirmation naming the provider before enabling it. */
const processesElsewhere = (location: ProcessingLocation): boolean => location.kind !== "this-server";

export interface ModelView {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  keyless: boolean;
  /** Report only whether the key exists. Exclude the value. */
  key: { configured: boolean };
  keyCheck: KeyCheckView | null;
}

export interface SpeechFilterView {
  /** Enabled model, or `null` when disabled (the default). */
  model: string | null;
  confirmation: { provider: string; name: string; at: string } | null;
  models: ModelView[];
}

export async function readSpeechFilter(q: OrgQuery): Promise<SpeechFilterView> {
  // Read only the key name here. The secret value stays in the database.
  const rows = await q.many<{ key: string; value: unknown }>(
    "select key, case when secret then null else value end as value from settings where key = $1 or key = $2 or key like 'decision\\_model.%'",
    [DECISION_MODEL_SETTING, DECISION_MODEL_CONFIRMATION_SETTING],
  );
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const model = decisionModelOf(byKey.get(DECISION_MODEL_SETTING)) ?? null;
  const confirmation = storedConfirmation.safeParse(byKey.get(DECISION_MODEL_CONFIRMATION_SETTING)).data;
  return {
    model,
    // Only show confirmation for the enabled model. Confirmation of a different model does not apply.
    confirmation: confirmation && confirmation.model === model ? { provider: confirmation.provider, name: confirmation.name, at: confirmation.at } : null,
    models: (await offeredModels()).map((each) => ({
      id: each.id,
      label: each.label,
      provider: each.provider,
      processingLocation: each.processingLocation,
      keyless: each.keyless === true,
      key: { configured: byKey.has(decisionModelKeySetting(each.id)) },
      keyCheck: readKeyCheck(byKey.get(decisionModelKeyCheckSetting(each.id))),
    })),
  };
}

export const speechFilterInput = z.object({
  /** `null` desliga. */
  model: z.string().trim().min(1).max(100).nullable(),
  /** The provider name the person read in the notice ("O texto ... vai para a TypeSafe"). */
  confirmedProvider: z.string().trim().min(1).max(80).optional(),
});

async function upsert(q: OrgQuery, key: string, value: unknown, secret: boolean, now: Date): Promise<void> {
  await q.exec(
    `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, $4, $5)
     on conflict (organization_id, key) do update set value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at`,
    [q.organizationId, key, storableJsonText(value), secret, now],
  );
}

/**
 * Enable, switch, or disable the filter. Every change to an externally hosted model or re-enablement
 * requires a fresh `confirmedProvider` matching its provider. Saving the same, already confirmed model
 * retains confirmation. An external model cannot start without its saved key because a call would otherwise
 * open the filter without a key and report the failure only in the timeline.
 */
export async function saveSpeechFilter(q: OrgQuery, session: Session, now: Date, body: z.output<typeof speechFilterInput>): Promise<SpeechFilterView> {
  if (body.model === null) {
    await q.exec("delete from settings where key = $1 or key = $2", [DECISION_MODEL_SETTING, DECISION_MODEL_CONFIRMATION_SETTING]);
    return readSpeechFilter(q);
  }
  const model = await offeredModel(body.model);
  if (!model.keyless && !(await q.one("select 1 from settings where key = $1", [decisionModelKeySetting(model.id)]))) {
    throw new ApiError(400, "decision_model_key_missing", `${model.label} has no key saved: save its key first.`);
  }
  if (processesElsewhere(model.processingLocation)) {
    if (body.confirmedProvider !== undefined && body.confirmedProvider !== model.provider) {
      throw new ApiError(400, "provider_confirmation_invalid", `The confirmation names "${body.confirmedProvider}", but ${model.label} sends the call text to "${model.provider}".`);
    }
    const current = await readSpeechFilter(q);
    const confirmed = current.model === model.id && current.confirmation?.provider === model.provider;
    if (body.confirmedProvider === undefined && !confirmed) {
      throw new ApiError(
        400,
        "provider_confirmation_required",
        `${model.label} sends the text of what the caller says to "${model.provider}", outside this server. Confirm it with confirmedProvider: "${model.provider}".`,
      );
    }
    // Record only new confirmation. Saving the same confirmed model retains the person and timestamp without
    // writing another receipt.
    if (body.confirmedProvider !== undefined && !confirmed) {
      await upsert(q, DECISION_MODEL_CONFIRMATION_SETTING, { model: model.id, provider: model.provider, userId: session.userId, name: session.name, at: now.toISOString() }, false, now);
      // Append the receipt in the same transaction and capture the person's current name. `settings` above
      // is the current approval and clears when the model is disabled or changed. The receipt stays in the
      // privacy log.
      await recordOrgEvent(q, "decision_model_provider_confirmed", { decisionModel: model.id, provider: model.provider, confirmedByName: session.name }, now, session.userId);
    }
  } else {
    await q.exec("delete from settings where key = $1", [DECISION_MODEL_CONFIRMATION_SETTING]);
  }
  await upsert(q, DECISION_MODEL_SETTING, model.id, false, now);
  return readSpeechFilter(q);
}

/** A chave de um modelo oferecido que pede chave. */
export async function keyedModel(id: string): Promise<DecisionModel> {
  const model = await offeredModel(id);
  if (model.keyless || !model.checkKey) throw new ApiError(400, "decision_model_keyless", `${model.label} does not take a key.`);
  return model;
}

/** Save the encrypted key and invalidate the previous key's test. Return the encrypted value for testing. */
export async function saveDecisionModelKey(q: OrgQuery, deps: ServerDeps, model: DecisionModel, apiKey: string): Promise<string> {
  const stored = encryptSecret(apiKey, deps.secretKey);
  await q.exec("delete from settings where key = $1", [decisionModelKeyCheckSetting(model.id)]);
  await upsert(q, decisionModelKeySetting(model.id), stored, true, deps.clock.now());
  return stored;
}

/** Remove the key and its latest result. Disable an active model before removing its key. */
export async function removeDecisionModelKey(q: OrgQuery, model: DecisionModel): Promise<void> {
  const current = decisionModelOf((await q.one<{ value: unknown }>("select value from settings where key = $1", [DECISION_MODEL_SETTING]))?.value);
  if (current === model.id) throw new ApiError(409, "decision_model_in_use", `${model.label} is the speech filter in use: turn the filter off before removing its key.`);
  await q.exec("delete from settings where key = $1 or key = $2", [decisionModelKeySetting(model.id), decisionModelKeyCheckSetting(model.id)]);
}

/**
 * Allow five tests per model and organization every ten minutes, matching the engine key limit. This allows
 * for a mistyped key and retry without letting the button hammer a provider with someone's key.
 */
export const decisionKeyCheckLimiter = createRateLimiter(5, 10 * 60 * 1000);

type Org = <T>(run: (q: OrgQuery) => Promise<T>) => Promise<T>;

/**
 * Test the saved encrypted key (`stored`) through the model's `checkKey`. Save the result only if the tested
 * key is still current. `null` means the limit deferred testing and nothing was sent to the provider. Run
 * outside a transaction. Return a result from the closed vocabulary without the key or the provider's raw
 * text.
 */
export async function testDecisionModelKey(deps: ServerDeps, org: Org, organizationId: string, model: DecisionModel, stored: string): Promise<KeyCheckView | null> {
  if (!model.checkKey || !decisionKeyCheckLimiter.take(`${organizationId}:${model.id}`, deps.clock.now())) return null;
  const check = await model.checkKey(decryptSecret(stored, deps.secretKey), { fetch: deps.fetch });
  const view = storedKeyCheck.parse({ ...check, checkedAt: deps.clock.now().toISOString() });
  await org((q) =>
    q.exec(
      `insert into settings (organization_id, key, value, secret, updated_at)
       select $1, $2, $3, false, $4 where exists (select 1 from settings where key = $5 and value = $6::jsonb)
       on conflict (organization_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [q.organizationId, decisionModelKeyCheckSetting(model.id), storableJsonText(view), deps.clock.now(), decisionModelKeySetting(model.id), storableJsonText(stored)],
    ),
  );
  return view;
}
