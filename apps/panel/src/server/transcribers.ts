import { recordOrgEvent, type OrgQuery } from "@deskvoice/core";
import { transcriberConsentSetting, transcriberKeySettingOf, type PieceConsent } from "@deskvoice/voice-engine/pipeline-choice";
// Import types by path because the package index loads directory discovery that the Next bundle does not
// provide.
import type { StreamingTranscriber } from "@deskvoice/voice-engine/types";
import { z } from "zod";
import { ApiError, type ServerDeps, type Session } from "./context";
import { consentView } from "./synthesizers";

/**
 * Discover transcription components from their directory. `loadTranscribers()` reads the directory at
 * runtime, but it does not exist in Next's bundle, as with `pieces.ts`, `brains.ts`, and `synthesizers.ts`.
 * Use the bundler for the same directory discovery. A test checks both implementations find the same
 * components.
 */
const transcriberModules = import.meta.glob<{ default: StreamingTranscriber }>([
  "../../../../packages/voice-engine/src/transcribers/*.ts",
  "!../../../../packages/voice-engine/src/transcribers/*.test.ts",
]);

let transcribers: Promise<StreamingTranscriber[]> | undefined;

export function listTranscribers(): Promise<StreamingTranscriber[]> {
  return (transcribers ??= Promise.all(Object.values(transcriberModules).map(async (load) => (await load()).default)));
}

/** The panel lists only real transcription components. The simulated one needs no key or provider and serves tests. */
export async function listOfferedTranscribers(): Promise<StreamingTranscriber[]> {
  return (await listTranscribers()).filter((piece) => piece.keyless !== true).toSorted((a, b) => a.label.localeCompare(b.label));
}

export async function offeredTranscriber(id: string): Promise<StreamingTranscriber> {
  const transcriber = (await listOfferedTranscribers()).find((candidate) => candidate.id === id);
  if (!transcriber) throw new ApiError(404, "not_found", "Not found.");
  return transcriber;
}

export interface TranscriberView {
  id: string;
  label: string;
  provider: string;
  processingLocation: StreamingTranscriber["processingLocation"];
  /** Report only whether the organization has the key required by the component. OpenAI uses the OpenAI Realtime engine key. */
  keyConfigured: boolean;
  /** Who confirmed sending audio and when (section 9.1). A null `name` means the person left the team. */
  consent: { name: string | null; at: string } | null;
}

export async function readTranscribers(q: OrgQuery): Promise<TranscriberView[]> {
  const views: TranscriberView[] = [];
  for (const transcriber of await listOfferedTranscribers()) {
    // Return only whether the key exists. Secret values stay in the database.
    const key = await q.one<{ found: boolean }>("select true as found from settings where key = $1", [transcriberKeySettingOf(transcriber)]);
    const consent = await q.one<{ value: unknown }>("select value from settings where key = $1", [transcriberConsentSetting(transcriber.id)]);
    views.push({
      id: transcriber.id,
      label: transcriber.label,
      provider: transcriber.provider,
      processingLocation: transcriber.processingLocation,
      keyConfigured: key !== null,
      consent: await consentView(q, consent?.value),
    });
  }
  return views;
}

export const transcriberConsentInput = z.object({
  /** The provider name the person read in the confirmation ("O áudio da pessoa na ligação vai para a OpenAI"). */
  confirmedProvider: z.string().trim().min(1).max(80).optional(),
});

/**
 * Save consent for transcription outside the server (section 9.1, slice 6). Require `confirmedProvider`
 * matching the component's provider. Without it, return 422 and save nothing. Store confirmation and the
 * `transcriber_provider_confirmed` receipt together using the voice confirmation from slice 1b. An already
 * confirmed component does not write another receipt.
 */
export async function confirmTranscriber(q: OrgQuery, deps: ServerDeps, session: Session, transcriber: StreamingTranscriber, body: z.output<typeof transcriberConsentInput>): Promise<void> {
  if (body.confirmedProvider !== transcriber.provider) {
    throw new ApiError(
      422,
      body.confirmedProvider === undefined ? "provider_confirmation_required" : "provider_confirmation_invalid",
      `${transcriber.label} receives the caller's audio, outside this server. Confirm it with confirmedProvider: "${transcriber.provider}".`,
    );
  }
  const current = await q.one<{ value: unknown }>("select value from settings where key = $1", [transcriberConsentSetting(transcriber.id)]);
  if (await consentView(q, current?.value)) return;
  const now = deps.clock.now();
  await q.exec(
    `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, false, $4)
     on conflict (organization_id, key) do update set value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at`,
    [q.organizationId, transcriberConsentSetting(transcriber.id), JSON.stringify({ userId: session.userId, confirmedAt: now.toISOString() } satisfies PieceConsent), now],
  );
  // Append-only receipt with the person's name at the time and no email, as with voice receipts.
  await recordOrgEvent(q, "transcriber_provider_confirmed", { transcriberId: transcriber.id, provider: transcriber.provider, confirmedByName: session.name }, now, session.userId);
}

/** Remove the confirmation and keep its receipt in the privacy log. Return `false` if no confirmation was stored. */
export async function removeTranscriberConsent(q: OrgQuery, transcriber: StreamingTranscriber): Promise<boolean> {
  return (await q.many<{ key: string }>("delete from settings where key = $1 returning key", [transcriberConsentSetting(transcriber.id)])).length > 0;
}
