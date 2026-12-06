import { decryptSecret, encryptSecret, storableJsonText, type OrgQuery } from "@deskvoice/core";
// Import types by path because the package index loads directory discovery that the Next bundle does not
// provide.
import type { Brain, BrainFailure, BrainModel } from "@deskvoice/voice-engine/brain";
import { z } from "zod";
import { ApiError, type ServerDeps } from "./context";
import { createRateLimiter } from "./rate-limit";

// `loadBrains()` reads a directory at runtime, but it does not exist in Next's compiled bundle (the same
// issue as `pieces.ts`). Use the same directory discovery through the bundler, without a central list. New
// brains appear without edits here. A test checks that both implementations discover the same brains.
const brainModules = import.meta.glob<{ default: Brain }>(["../../../../packages/voice-engine/src/brains/*.ts", "!../../../../packages/voice-engine/src/brains/*.test.ts"]);

let brains: Promise<Brain[]> | undefined;

/** Discovered brains sorted by name so the panel order stays stable between versions. */
export function listBrains(): Promise<Brain[]> {
  return (brains ??= Promise.all(Object.values(brainModules).map(async (load) => (await load()).default)).then((all) =>
    all.toSorted((a, b) => a.label.localeCompare(b.label)),
  ));
}

export async function findBrain(id: string): Promise<Brain | undefined> {
  return (await listBrains()).find((brain) => brain.id === id);
}

/** The brain key, encrypted with `encryptSecret` and separate from that provider's engine key. */
export const brainKeySetting = (brainId: string): string => `brain.${brainId}.api_key`;
/** The current key's latest test code, HTTP status, and timestamp. Exclude the secret. */
export const brainKeyCheckSetting = (brainId: string): string => `brain.${brainId}.key_check`;
/** Models reachable with the current key, as returned by the provider in the last test. */
export const brainModelsSetting = (brainId: string): string => `brain.${brainId}.models`;

const BRAIN_FAILURES = ["rejected", "no_credit", "region_unavailable", "rate_limited", "unreachable", "provider_error", "unexpected_response"] as const satisfies readonly BrainFailure[];
// Adding a code to `BrainFailure` stops this line from compiling until the list and panel message are
// updated.
type Missing = Exclude<BrainFailure, (typeof BRAIN_FAILURES)[number]>;
const everyFailureListed: Missing extends never ? true : false = true;
void everyFailureListed;

export const brainKeyCheck = z.object({
  result: z.enum(["accepted", ...BRAIN_FAILURES]),
  status: z.number().int().nullable(),
  checkedAt: z.string(),
});
export type BrainKeyCheck = z.infer<typeof brainKeyCheck>;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const cents = z.number().finite().nonnegative();
const brainModel = z.object({
  id: z.string().min(1).max(300),
  label: z.string().min(1).max(300),
  contextTokens: z.number().int().positive().optional(),
  price: z
    .object({
      centsPerMillionInputTokens: cents,
      centsPerMillionOutputTokens: cents,
      centsPerMillionCachedInputTokens: cents.optional(),
      source: z.string().min(1).max(500),
      checkedOn: z.string().regex(DAY),
    })
    .optional(),
}) satisfies z.ZodType<BrainModel>;

/** Validate on writes and reads so malformed stored values never reach the panel or analysis. */
export const storedBrainModels = z.object({ fetchedAt: z.string(), models: z.array(brainModel).max(5000) });
export type StoredBrainModels = z.infer<typeof storedBrainModels>;

export const readBrainKeyCheck = (value: unknown): BrainKeyCheck | null => brainKeyCheck.safeParse(value).data ?? null;
export const readBrainModels = (value: unknown): StoredBrainModels | null => storedBrainModels.safeParse(value).data ?? null;

/** Refresh lists older than this when requested by the panel. */
export const MODELS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Allow five list reads per brain and organization every ten minutes. Count tests after saving, the
 * "Atualizar lista" button, and stale-list refreshes. This matches the engine key test limit.
 */
export const brainCheckLimiter = createRateLimiter(5, 10 * 60 * 1000);

type Org = <T>(run: (q: OrgQuery) => Promise<T>) => Promise<T>;

/**
 * Save the new encrypted key and remove the old test and list in one transaction so the list always reflects
 * the current key. Return the encrypted value so the test can check that it has not changed.
 */
export async function saveBrainKey(q: OrgQuery, deps: ServerDeps, brain: Brain, apiKey: string): Promise<string> {
  const stored = encryptSecret(apiKey, deps.secretKey);
  await q.exec("delete from settings where key = any($1)", [[brainKeyCheckSetting(brain.id), brainModelsSetting(brain.id)]]);
  await q.exec(
    `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, true, $4)
     on conflict (organization_id, key) do update set value = excluded.value, secret = true, updated_at = excluded.updated_at`,
    [q.organizationId, brainKeySetting(brain.id), storableJsonText(stored), deps.clock.now()],
  );
  return stored;
}

/** Remove the key, test, and list together. Return `false` if there was no key. */
export async function removeBrainKey(q: OrgQuery, brain: Brain): Promise<boolean> {
  const removed = await q.many<{ key: string }>("delete from settings where key = any($1) returning key", [
    [brainKeySetting(brain.id), brainKeyCheckSetting(brain.id), brainModelsSetting(brain.id)],
  ]);
  return removed.some((row) => row.key === brainKeySetting(brain.id));
}

/** Encrypted saved key or `null`. Never include it in a response. */
export async function storedBrainKey(q: OrgQuery, brain: Brain): Promise<string | null> {
  const row = await q.one<{ value: unknown }>("select value from settings where key = $1", [brainKeySetting(brain.id)]);
  return typeof row?.value === "string" ? row.value : null;
}

export async function readStoredModels(q: OrgQuery, brain: Brain): Promise<StoredBrainModels | null> {
  const row = await q.one<{ value: unknown }>("select value from settings where key = $1", [brainModelsSetting(brain.id)]);
  return row ? readBrainModels(row.value) : null;
}

export interface BrainTest {
  check: BrainKeyCheck;
  /** Models returned when the key was accepted. */
  models: StoredBrainModels | null;
  /** `false` means the key changed during testing. The result was not stored and does not apply to the current key. */
  saved: boolean;
}

/**
 * Read the model list with the saved encrypted key (`stored`) to test the key, then store the result. `null`
 * means the limit was reached and no provider request was made. Run outside a transaction because it takes
 * up to 10 seconds.
 */
export async function testBrainKey(deps: ServerDeps, org: Org, organizationId: string, brain: Brain, stored: string): Promise<BrainTest | null> {
  if (!brainCheckLimiter.take(`${organizationId}:${brain.id}`, deps.clock.now())) return null;
  const now = deps.clock.now();
  const result = await brain.listModels(decryptSecret(stored, deps.secretKey), { fetch: deps.fetch, today: now.toISOString().slice(0, 10) });
  const checkedAt = now.toISOString();
  const check: BrainKeyCheck = result.ok ? { result: "accepted", status: 200, checkedAt } : { result: result.failure, status: result.status, checkedAt };
  // Also discard malformed items here. The component already filters them, and the database only receives
  // values that can be read back.
  const models = result.ok ? storedBrainModels.parse({ fetchedAt: checkedAt, models: result.models.flatMap((model) => brainModel.safeParse(model).data ?? []) }) : null;
  const saved = await org(async (q) => {
    // Write only if the tested key is still saved and keep the row locked through the transaction. A change
    // during the test cannot inherit another key's result or model list.
    const same = await q.one("select 1 from settings where key = $1 and value = $2::jsonb for update", [brainKeySetting(brain.id), storableJsonText(stored)]);
    if (!same) return false;
    const write = (key: string, value: unknown) =>
      q.exec(
        `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, false, $4)
         on conflict (organization_id, key) do update set value = excluded.value, secret = false, updated_at = excluded.updated_at`,
        [q.organizationId, key, storableJsonText(value), now],
      );
    await write(brainKeyCheckSetting(brain.id), check);
    // A failure keeps the cached list because it still belongs to the same key. Mark it stale in the panel.
    if (models) await write(brainModelsSetting(brain.id), models);
    return true;
  });
  return { check, models, saved };
}

export const isStale = (models: StoredBrainModels, now: Date): boolean => now.getTime() - new Date(models.fetchedAt).getTime() > MODELS_MAX_AGE_MS;

/**
 * Validate the call analysis choice for the organization (`calls.analysis_brain`) and each agent
 * (`agents.analysis_brain`) using one rule. The brain must be discovered and have a saved key, and the model
 * must be in its cached list. A model without a known price also requires `acceptUnmeasured: true` after the
 * warning. Throw `ApiError` with the reason.
 */
export async function checkAnalysisBrain(q: OrgQuery, choice: { brain: string; model: string; acceptUnmeasured?: boolean | undefined }): Promise<void> {
  const brain = await findBrain(choice.brain);
  if (!brain) throw new ApiError(400, "unknown_brain", `"${choice.brain}" is not a known brain.`);
  const key = await q.one("select 1 from settings where key = $1", [brainKeySetting(brain.id)]);
  if (!key) throw new ApiError(400, "brain_no_key", "This brain has no key saved: save and test the key in Settings → Brains first.");
  const model = (await readStoredModels(q, brain))?.models.find((item) => item.id === choice.model);
  if (!model) throw new ApiError(400, "brain_model_not_listed", "This model is not in the saved list for this brain's key: refresh the list in Settings → Brains.");
  if (model.price === undefined && choice.acceptUnmeasured !== true)
    throw new ApiError(
      400,
      "brain_model_unmeasured",
      "This model's price is not known: its cost will not be measured, and it only reads calls of agents with a cost ceiling. Send acceptUnmeasured: true to choose it anyway.",
    );
}
