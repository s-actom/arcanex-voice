import { decryptSecret, encryptSecret, recordOrgEvent, storableJsonText, type OrgQuery } from "@deskvoice/core";
// Import types by path because the package index loads directory discovery that the Next bundle does not
// provide.
import type { SpeechSynthesizer, SynthesizerVoice } from "@deskvoice/voice-engine/types";
import { z } from "zod";
import { ApiError, type ServerDeps, type Session } from "./context";
import { readKeyCheck, storedKeyCheck, type KeyCheckView } from "./engine-key";
import { createRateLimiter } from "./rate-limit";
import { readConsent, synthesizerConsentSetting, type PieceConsent } from "@deskvoice/voice-engine/pipeline-choice";

/**
 * Pipeline voice settings (design R5, slice 1b) include the encrypted voice key, confirmation naming the
 * provider, and the voice list. `loadSynthesizers()` reads a directory at runtime, which is absent from
 * Next's bundle, as with `pieces.ts` and `brains.ts`. Use the same directory discovery through the bundler.
 * A test checks both implementations find the same voices.
 */
const synthesizerModules = import.meta.glob<{ default: SpeechSynthesizer }>([
  "../../../../packages/voice-engine/src/synthesizers/*.ts",
  "!../../../../packages/voice-engine/src/synthesizers/*.test.ts",
]);

let synthesizers: Promise<SpeechSynthesizer[]> | undefined;

/** All voices in the directory, sorted by name. */
export function listAllSynthesizers(): Promise<SpeechSynthesizer[]> {
  return (synthesizers ??= Promise.all(Object.values(synthesizerModules).map(async (load) => (await load()).default)).then((all) =>
    all.toSorted((a, b) => a.label.localeCompare(b.label)),
  ));
}

/**
 * The panel offers voices that need keys. The simulated voice has no key or provider and only serves the
 * benchmark and simulated calls.
 */
export async function listOfferedSynthesizers(): Promise<SpeechSynthesizer[]> {
  return (await listAllSynthesizers()).filter((synthesizer) => synthesizer.keyless !== true);
}

export async function offeredSynthesizer(id: string): Promise<SpeechSynthesizer> {
  const synthesizer = (await listOfferedSynthesizers()).find((candidate) => candidate.id === id);
  if (!synthesizer) throw new ApiError(404, "not_found", "Not found.");
  return synthesizer;
}

/** The voice key is encrypted with `encryptSecret` and separate from the engine and brain keys. */
export const synthesizerKeySetting = (id: string): string => `synthesizer.${id}.api_key`;
/** Current key's latest test code and time. Exclude the secret. */
export const synthesizerKeyCheckSetting = (id: string): string => `synthesizer.${id}.key_check`;
/**
 * Confirmation that names the current key's provider (design section 9.1) includes who confirmed and when.
 * It clears with the key. The `synthesizer_provider_confirmed` receipt stays in the privacy log.
 */
export { readConsent, synthesizerConsentSetting };
export type Consent = PieceConsent;

export interface SynthesizerView {
  id: string;
  label: string;
  provider: string;
  processingLocation: SpeechSynthesizer["processingLocation"];
  keyUrl: string | null;
  /** Report only whether the key exists. Exclude the value. */
  configured: boolean;
  keyCheck: KeyCheckView | null;
  /** Who confirmed the current key and when. Null `name` means the person left the team. */
  consent: { name: string | null; at: string } | null;
}

/** Return the stored confirmation with the person's current name, null if they left the team, or `null`. */
export async function consentView(q: OrgQuery, value: unknown): Promise<{ name: string | null; at: string } | null> {
  const consent = readConsent(value);
  if (!consent) return null;
  const name = (await q.one<{ name: string }>("select u.name from users u where u.id::text = $1", [consent.userId]))?.name ?? null;
  return { name, at: consent.confirmedAt };
}

export async function readSynthesizers(q: OrgQuery): Promise<SynthesizerView[]> {
  // Read only the key name here. The secret value stays in the database.
  const rows = await q.many<{ key: string; value: unknown }>("select key, case when secret then null else value end as value from settings where key like 'synthesizer.%'");
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const views: SynthesizerView[] = [];
  for (const synthesizer of await listOfferedSynthesizers()) {
    const configured = byKey.has(synthesizerKeySetting(synthesizer.id));
    const consent = configured ? await consentView(q, byKey.get(synthesizerConsentSetting(synthesizer.id))) : null;
    views.push({
      id: synthesizer.id,
      label: synthesizer.label,
      provider: synthesizer.provider,
      processingLocation: synthesizer.processingLocation,
      keyUrl: synthesizer.keyUrl ?? null,
      configured,
      keyCheck: configured ? readKeyCheck(byKey.get(synthesizerKeyCheckSetting(synthesizer.id))) : null,
      consent,
    });
  }
  return views;
}

export const synthesizerKeyInput = z.object({
  apiKey: z.string().trim().min(1).max(500),
  /** The provider name the person read in the confirmation ("O texto que o agente fala na ligação vai para a ElevenLabs"). */
  confirmedProvider: z.string().trim().min(1).max(80).optional(),
});

async function upsert(q: OrgQuery, key: string, value: unknown, secret: boolean, now: Date): Promise<void> {
  await q.exec(
    `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, $4, $5)
     on conflict (organization_id, key) do update set value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at`,
    [q.organizationId, key, storableJsonText(value), secret, now],
  );
}

/** Encrypted saved key or `null`. Never include it in a response. */
export async function storedSynthesizerKey(q: OrgQuery, synthesizer: SpeechSynthesizer): Promise<string | null> {
  const row = await q.one<{ value: unknown }>("select value from settings where key = $1", [synthesizerKeySetting(synthesizer.id)]);
  return typeof row?.value === "string" ? row.value : null;
}

/**
 * Save the voice key. A first or changed key requires `confirmedProvider` matching the voice provider.
 * Without it, return 422 and save nothing. Save the key, confirmation, and receipt in one transaction.
 * Saving the same confirmed key only retests it without asking again or adding a receipt. Return the current
 * encrypted value for testing.
 */
export async function saveSynthesizerKey(q: OrgQuery, deps: ServerDeps, session: Session, synthesizer: SpeechSynthesizer, body: z.output<typeof synthesizerKeyInput>): Promise<string> {
  const current = await storedSynthesizerKey(q, synthesizer);
  const consent = readConsent((await q.one<{ value: unknown }>("select value from settings where key = $1", [synthesizerConsentSetting(synthesizer.id)]))?.value);
  if (current !== null && consent !== null && decryptSecret(current, deps.secretKey) === body.apiKey) return current;
  if (body.confirmedProvider !== synthesizer.provider) {
    throw new ApiError(
      422,
      body.confirmedProvider === undefined ? "provider_confirmation_required" : "provider_confirmation_invalid",
      `${synthesizer.label} receives the text the agent speaks on the call, outside this server. Confirm it with confirmedProvider: "${synthesizer.provider}".`,
    );
  }
  const now = deps.clock.now();
  const stored = encryptSecret(body.apiKey, deps.secretKey);
  await q.exec("delete from settings where key = $1", [synthesizerKeyCheckSetting(synthesizer.id)]);
  await upsert(q, synthesizerKeySetting(synthesizer.id), stored, true, now);
  await upsert(q, synthesizerConsentSetting(synthesizer.id), { userId: session.userId, confirmedAt: now.toISOString() } satisfies Consent, false, now);
  // Append the receipt with the person's name as it was at the time and no email. `settings` above describes
  // confirmation for the current key and clears with it. The receipt remains even if the person leaves the
  // team.
  await recordOrgEvent(q, "synthesizer_provider_confirmed", { synthesizerId: synthesizer.id, provider: synthesizer.provider, confirmedByName: session.name }, now, session.userId);
  return stored;
}

/** Remove the key, latest test, and confirmation. Retain the receipt. Return `false` if there was no key. */
export async function removeSynthesizerKey(q: OrgQuery, synthesizer: SpeechSynthesizer): Promise<boolean> {
  const removed = await q.many<{ key: string }>("delete from settings where key = any($1) returning key", [
    [synthesizerKeySetting(synthesizer.id), synthesizerKeyCheckSetting(synthesizer.id), synthesizerConsentSetting(synthesizer.id)],
  ]);
  return removed.some((row) => row.key === synthesizerKeySetting(synthesizer.id));
}

/**
 * Allow five tests per voice and organization every ten minutes, as with engine keys. This allows for a
 * mistyped key and retry without letting the button hammer a provider with someone's key.
 */
export const synthesizerKeyCheckLimiter = createRateLimiter(5, 10 * 60 * 1000);
/** Allow twenty voice list reads per voice and organization every ten minutes. Opening the section refreshes the list. */
export const synthesizerVoicesLimiter = createRateLimiter(20, 10 * 60 * 1000);

type Org = <T>(run: (q: OrgQuery) => Promise<T>) => Promise<T>;

/**
 * Test the encrypted saved key (`stored`) through the voice's `checkKey`. Store the result only if the
 * tested key is still current. `null` means the limit deferred testing and nothing was sent to the provider.
 * Run outside a transaction. Return a result from the closed vocabulary without the key or provider text.
 */
export async function testSynthesizerKey(deps: ServerDeps, org: Org, organizationId: string, synthesizer: SpeechSynthesizer, stored: string): Promise<KeyCheckView | null> {
  if (!synthesizerKeyCheckLimiter.take(`${organizationId}:${synthesizer.id}`, deps.clock.now())) return null;
  const check = await synthesizer.checkKey(decryptSecret(stored, deps.secretKey), { fetch: deps.fetch });
  const view = storedKeyCheck.parse({ ...check, checkedAt: deps.clock.now().toISOString() });
  await org((q) =>
    q.exec(
      `insert into settings (organization_id, key, value, secret, updated_at)
       select $1, $2, $3, false, $4 where exists (select 1 from settings where key = $5 and value = $6::jsonb)
       on conflict (organization_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [q.organizationId, synthesizerKeyCheckSetting(synthesizer.id), storableJsonText(view), deps.clock.now(), synthesizerKeySetting(synthesizer.id), storableJsonText(stored)],
    ),
  );
  return view;
}

/** Voice language order: Brazilian Portuguese, other Portuguese, then the rest. */
const rankOf = (voice: SynthesizerVoice): number => {
  const languages = voice.languages.map((language) => language.toLowerCase().replace("_", "-"));
  if (languages.includes("pt-br")) return 0;
  if (languages.some((language) => language === "pt" || language.startsWith("pt-"))) return 1;
  return 2;
};

/** Sort pt-BR first, then by name within each group. */
export const sortVoices = (voices: readonly SynthesizerVoice[]): SynthesizerVoice[] =>
  voices.toSorted((a, b) => rankOf(a) - rankOf(b) || a.name.localeCompare(b.name, "pt-BR") || a.id.localeCompare(b.id));
