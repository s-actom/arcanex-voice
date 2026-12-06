import { decryptSecret, storableJsonText, type OrgQuery } from "@deskvoice/core";
// Import types by path because the package index loads directory discovery that the Next bundle does not
// provide.
import { KEY_CHECK_RESULTS, type VoiceEngine } from "@deskvoice/voice-engine/types";
import { z } from "zod";
import type { ServerDeps } from "./context";
import type { EngineKeys } from "./health";
import { engineKeySetting, listEngines } from "./pieces";
import { createRateLimiter } from "./rate-limit";

/**
 * The engine key's latest test is stored beside the key in `settings`, with code, model, and time only.
 * Changing or removing the key clears its test so the result always describes the current key. Health reads
 * the result and never tests by itself because each open tab would otherwise call the provider each minute.
 */
export const keyCheckSetting = (engineId: string): string => `engine.${engineId}.key_check`;

export const storedKeyCheck = z.object({ result: z.enum(KEY_CHECK_RESULTS), model: z.string().optional(), checkedAt: z.string() });
export type KeyCheckView = z.infer<typeof storedKeyCheck>;

export const readKeyCheck = (value: unknown): KeyCheckView | null => storedKeyCheck.safeParse(value).data ?? null;

/**
 * Allow five tests per engine and organization every ten minutes. This allows for a mistyped key and retry
 * without letting the button hammer a provider with someone's key.
 */
export const keyCheckLimiter = createRateLimiter(5, 10 * 60 * 1000);

type Org = <T>(run: (q: OrgQuery) => Promise<T>) => Promise<T>;

/**
 * Test the encrypted saved key (`stored`) and store the result. `null` means the test limit was reached and
 * no provider request was made. Run outside a transaction because it takes up to 10 seconds.
 */
export async function testEngineKey(deps: ServerDeps, org: Org, organizationId: string, engine: VoiceEngine, stored: string): Promise<KeyCheckView | null> {
  if (!keyCheckLimiter.take(`${organizationId}:${engine.id}`, deps.clock.now())) return null;
  const check = await engine.checkKey(decryptSecret(stored, deps.secretKey), { fetch: deps.fetch });
  const view: KeyCheckView = { ...check, checkedAt: deps.clock.now().toISOString() };
  // Store the result only if the tested key is still saved, so a replacement key cannot inherit the result.
  await org((q) =>
    q.exec(
      `insert into settings (organization_id, key, value, secret, updated_at)
       select $1, $2, $3, false, $4 where exists (select 1 from settings where key = $5 and value = $6::jsonb)
       on conflict (organization_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [q.organizationId, keyCheckSetting(engine.id), storableJsonText(view), deps.clock.now(), engineKeySetting(engine.id), storableJsonText(stored)],
    ),
  );
  return view;
}

/**
 * Engine keys for the transaction and the latest test for each, used by the engine row on Health
 * (`engineLine`) and the Engine column of the installation overview. Return only the latest test code. Never
 * return the key itself.
 */
export async function readEngineKeys(q: OrgQuery): Promise<EngineKeys> {
  const labels = new Map((await listEngines()).map((engine) => [keyCheckSetting(engine.id), engine.label]));
  const rows = await q.many<{ key: string; value: unknown }>(
    "select key, case when secret then null else value end as value from settings where key like 'engine.%.api_key' or key like 'engine.%.key_check'",
  );
  return {
    keys: rows.filter((row) => row.key.endsWith(".api_key")).length,
    checks: rows.flatMap((row) => {
      const check = readKeyCheck(row.value);
      return check ? [{ engine: labels.get(row.key) ?? row.key, check }] : [];
    }),
  };
}
