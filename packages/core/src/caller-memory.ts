import { z } from "zod";
import { CALLER_PHONE_SQL, lockCall } from "./erasures";
import { enqueueTask } from "./queue";
import { rememberedBlock, type RememberedItem } from "./remembered-text";
import { TRANSCRIPT_RETENTION_SETTING, transcriptRetentionOf } from "./retention";
import type { OrgQuery } from "./types";

/**
 * Agent notes about a caller, for the next call from the same number (13/11 design, slice 3,
 * decision 0020, 1A and 2A). This is the only write path for `caller_notes`. The key is
 * organization and remote number. `callerSideSql` selects the number from the call row using the
 * same rule as deletion at the data subject's request. The model never supplies it. Text stays here
 * where retention and deletion can reach it. `tool_called`, other events, and notifications do not
 * copy it.
 */

export const CALLER_NOTE_MAX = 300;
/** Maximum notes a call can save. `runTool` uses the same limit when counting tool slots. */
export const MAX_CALLER_NOTES_PER_CALL = 10;

/**
 * Per-organization memory retention, in days (`caller_notes.retention_days` in `settings`, decision
 * 2A). Defaults to 90 days from the first note. Unlike transcripts, notes must expire and can be
 * created only after someone enables the tool.
 */
export const CALLER_NOTES_RETENTION_SETTING = "caller_notes.retention_days";
export const MIN_CALLER_NOTES_RETENTION_DAYS = 30;
export const MAX_CALLER_NOTES_RETENTION_DAYS = 365;
export const DEFAULT_CALLER_NOTES_RETENTION_DAYS = 90;
export const callerNotesRetentionSchema = z.number().int().min(MIN_CALLER_NOTES_RETENTION_DAYS).max(MAX_CALLER_NOTES_RETENTION_DAYS);

/** Task that enforces memory retention (`apps/routines/src/routines/purge_caller_notes.ts`). */
export const PURGE_CALLER_NOTES_TASK = "purge_caller_notes";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface CallerNotesRetention {
  /** The organization's saved setting, or `null` if it has never set a value and uses the default. */
  configured: number | null;
  /** Memory retention setting or default. It always has a finite value. */
  days: number;
  /** Transcript retention. `null` means keep indefinitely. */
  transcriptDays: number | null;
  /**
   * Effective retention is the shorter of memory and transcript retention when transcript retention
   * is finite.
   */
  effective: number;
}

/**
 * Memory retention for a value read from `settings`. Missing or invalid values use the default.
 * Notes always expire.
 */
export function callerNotesRetentionOf(stored: unknown): number {
  const parsed = callerNotesRetentionSchema.safeParse(stored);
  return parsed.success ? parsed.data : DEFAULT_CALLER_NOTES_RETENTION_DAYS;
}

/** Both organization retention settings and the effective setting for notes. */
export async function callerNotesRetention(q: OrgQuery): Promise<CallerNotesRetention> {
  const rows = await q.many<{ key: string; value: unknown }>("select key, value from settings where key = any($1)", [[CALLER_NOTES_RETENTION_SETTING, TRANSCRIPT_RETENTION_SETTING]]);
  const stored = rows.find((row) => row.key === CALLER_NOTES_RETENTION_SETTING)?.value;
  const parsed = callerNotesRetentionSchema.safeParse(stored);
  const configured = parsed.success ? parsed.data : null;
  const days = configured ?? DEFAULT_CALLER_NOTES_RETENTION_DAYS;
  const transcriptDays = transcriptRetentionOf(rows.find((row) => row.key === TRANSCRIPT_RETENTION_SETTING)?.value);
  return { configured, days, transcriptDays, effective: transcriptDays === null ? days : Math.min(days, transcriptDays) };
}

/**
 * Enqueues the memory retention routine unless a job already exists. There is one chain per
 * organization, started by the first note or a retention setting change. An organization with no
 * notes has no task.
 */
export async function scheduleCallerNotesPurge(q: OrgQuery, runAt: Date): Promise<boolean> {
  const queued = await q.one("select 1 from tasks where kind = $1 and status = 'queued'", [PURGE_CALLER_NOTES_TASK]);
  if (queued) return false;
  await enqueueTask(q, { kind: PURGE_CALLER_NOTES_TASK, payload: {}, runAt });
  return true;
}

/**
 * `saved`: wrote the note.
 * - `no_number`: no remote number (trunk did not supply it or call came from the browser). The
 *   call cannot retrieve or provide history and no note was saved.
 * - `limit`: the call already has `MAX_CALLER_NOTES_PER_CALL` notes.
 * - `not_found`: the call does not belong to this organization or was deleted at the data
 *   subject's request.
 */
export type SaveCallerNoteResult = { status: "saved"; id: string } | { status: "no_number" | "limit" | "not_found" };

/**
 * Saves a note for `callId`. Gets the number from the call row (`CALLER_PHONE_SQL`, the side
 * selected by `callerSideSql`) regardless of what the caller supplies. Locks the call row with
 * `lockCall` like other post-call text writes. Deletion at the data subject's request either waits
 * for the lock or has already happened and prevents the note. Starts the memory retention chain if
 * it does not exist. Use only inside `withOrg` because RLS does not apply in a system transaction
 * and the note would have no owner.
 */
export async function saveCallerNote(q: OrgQuery, input: { callId: string; text: string }, now: Date): Promise<SaveCallerNoteResult> {
  if (q.organizationId === "") throw new Error("saveCallerNote runs inside withOrg, never withSystem: the note would have no organization");
  const text = input.text.trim();
  if (text.length === 0 || text.length > CALLER_NOTE_MAX) throw new Error(`A caller note has 1 to ${CALLER_NOTE_MAX} characters`);
  const { erased } = await lockCall(q, input.callId);
  const call = await q.one<{ phone: string | null }>(`select ${CALLER_PHONE_SQL} as phone from calls where id = $1`, [input.callId]);
  if (!call || erased) return { status: "not_found" };
  if (!call.phone) return { status: "no_number" };
  const count = Number((await q.one<{ n: string }>("select count(*) as n from caller_notes where call_id = $1", [input.callId]))?.n ?? 0);
  if (count >= MAX_CALLER_NOTES_PER_CALL) return { status: "limit" };
  const row = await q.one<{ id: string }>("insert into caller_notes (organization_id, call_id, caller_e164, text, created_at) values ($1, $2, $3, $4, $5) returning id", [
    q.organizationId,
    input.callId,
    call.phone,
    text,
    now,
  ]);
  if (!row) throw new Error("Caller note was not created");
  await scheduleCallerNotesPurge(q, new Date(now.getTime() + DAY_MS));
  return { status: "saved", id: row.id };
}

/**
 * Deletes notes created before `before` and returns the count. Notes can be removed entirely
 * because they do not have a place on the timeline to preserve. Use only inside `withOrg`. The same
 * `delete` in a system transaction would reach every organization.
 */
export async function purgeCallerNotes(q: OrgQuery, before: Date): Promise<number> {
  if (q.organizationId === "") throw new Error("purgeCallerNotes runs inside withOrg, never withSystem: it would reach every organization");
  return q.exec("delete from caller_notes where created_at < $1", [before]);
}

/**
 * Deletes a note by ID in the panel ("Delete" in the "This number" section, slice 3b). Returns
 * whether the note existed in this organization. Use only inside `withOrg`. A system transaction
 * bypasses RLS and could reach an ID in another organization.
 */
export async function deleteCallerNote(q: OrgQuery, id: string): Promise<boolean> {
  if (q.organizationId === "") throw new Error("deleteCallerNote runs inside withOrg, never withSystem: it would reach every organization");
  return (await q.exec("delete from caller_notes where id = $1", [id])) > 0;
}

export interface ForgetCallerResult {
  notes: number;
  followUps: number;
}

/**
 * "Forget this number" (13/11 design, section 2.3, slice 3b) removes memory only and is narrower
 * than deletion at a data subject's request. Deletes the number's notes and closed follow-ups,
 * whether completed or canceled. Their notifications cascade as they do under retention. The open
 * follow-ups are commitments to the caller, so they stay. Calls, speech, and events remain subject
 * to transcript retention. `createFollowUp` is the only path that creates a follow-up and it copies
 * `caller_e164` from the call row. A follow-up from a call without a number has no phone number, so
 * it never appears in "This number" and cannot be forgotten this way. Use only inside `withOrg`.
 * The same `delete` in a system transaction would reach the number in every organization.
 */
export async function forgetCaller(q: OrgQuery, e164: string): Promise<ForgetCallerResult> {
  if (q.organizationId === "") throw new Error("forgetCaller runs inside withOrg, never withSystem: it would reach every organization");
  const notes = await q.exec("delete from caller_notes where caller_e164 = $1", [e164]);
  const followUps = await q.exec("delete from follow_ups where caller_e164 = $1 and status <> 'open'", [e164]);
  return { notes, followUps };
}

/**
 * Agent memory setting for the organization (decision 4B, revised in #272, decision 0020, item 4),
 * stored as `caller_memory.agent` in `settings`. A missing key means disabled, the default. This
 * applies to inbound calls and ones the system dials. When disabled, the organization sends no
 * number history to the model.
 */
export const CALLER_MEMORY_AGENT_SETTING = "caller_memory.agent";
export const callerMemoryAgentOf = (stored: unknown): boolean => stored === true;

/** Maximum number of notes and follow-up titles in the block (13/11 design, section 2.6). */
export const CALLER_MEMORY_MAX_NOTES = 10;
export const CALLER_MEMORY_MAX_FOLLOW_UPS = 5;
/**
 * Character cap for the entire block, including the fixed sentence, the delimiters, and the escaped
 * items.
 */
export const CALLER_MEMORY_MAX_CHARS = 1500;
/** Fixed labels for each item. The model never supplies them. */
export const CALLER_MEMORY_NOTE_LABEL = "note";
export const CALLER_MEMORY_FOLLOW_UP_LABEL = "follow-up";

export interface CallerMemory {
  /** Memory items in block order: notes newest first, then titles. Excludes the `lead`. */
  items: RememberedItem[];
  /** IDs of included items for `memory_loaded`. Excludes the text. */
  noteIds: string[];
  followUpIds: string[];
  /** O tamanho do bloco inteiro (`rememberedBlock([...lead, ...items])`), em caracteres. */
  chars: number;
  /**
   * Included notes and follow-ups, with titles already masked. A handoff redoes truncation starting
   * with these items and prepending the reason and summary, without relying on truncation from an
   * earlier handoff.
   */
  notes: Array<{ id: string; text: string }>;
  followUps: Array<{ id: string; title: string }>;
}

const E164_IN_TEXT = /\+\d{8,15}/g;

/**
 * Masks phone numbers in text sent to the model. A supervisor title has the form
 * `Call back +55…: <case>`. Replace the current call's exact number with `this number` and any
 * other E.164 sequence with `[number]`, leaving the rest alone. This applies only to the block. The
 * database and panel preserve the number so the owner can see it.
 */
export function maskPhoneNumbers(text: string, callerE164: string): string {
  return text.replace(E164_IN_TEXT, (found) => (found === callerE164 ? "this number" : "[number]"));
}

/**
 * What the agent receives about the remote number on `callId` (13/11 design, slice 6, sections
 * 2.5 and 2.6). Return `null` without a number or without a note or open follow-up for it.
 *
 * - **Number:** use the call row (`from_e164` inbound, `to_e164` outbound), never the model.
 * - **Notes:** use the newest notes for this number, up to `CALLER_MEMORY_MAX_NOTES`, within the
 *   effective retention period (the shorter of memory and transcript retention). Check the time
 *   here so expired notes are excluded before cleanup runs. Notes deleted via retention, the panel,
 *   "Forget this number", or an erasure request are already absent from the table.
 * - **Follow-ups:** use only the titles of the newest open follow-ups for this number, up to
 *   `CALLER_MEMORY_MAX_FOLLOW_UPS`. Omit details and closure notes.
 * - **Simulated calls:** exclude notes and follow-ups created on `channel = 'simulated'` calls.
 *   Include follow-ups without a call, such as those created in the panel or after a call was deleted.
 * - **Summary and speech:** neither is read here.
 * - **Phone masking:** `maskPhoneNumbers` masks numbers in the follow-up titles before measuring
 *   so the limit applies to the actual model input.
 * - **Length:** the fixed sentence, delimiters, and escaped items together must fit within
 *   `CALLER_MEMORY_MAX_CHARS`. Drop the oldest note first, then the oldest title when no notes remain.
 *
 * Use only inside `withOrg`. RLS does not apply in a system transaction, which could read notes
 * from another organization that has the same number.
 */
export async function loadCallerMemory(q: OrgQuery, input: { callId: string; now: Date }): Promise<CallerMemory | null> {
  if (q.organizationId === "") throw new Error("loadCallerMemory runs inside withOrg, never withSystem: another organization's notes would be read");
  const call = await q.one<{ phone: string | null }>(`select ${CALLER_PHONE_SQL} as phone from calls where id = $1`, [input.callId]);
  if (!call?.phone) return null;
  const { effective } = await callerNotesRetention(q);
  const since = new Date(input.now.getTime() - effective * DAY_MS);
  const notes = await q.many<{ id: string; text: string }>(
    `select n.id, n.text from caller_notes n join calls c on c.id = n.call_id
      where n.caller_e164 = $1 and n.created_at >= $2 and c.channel <> 'simulated'
      order by n.created_at desc, n.id desc limit $3`,
    [call.phone, since, CALLER_MEMORY_MAX_NOTES],
  );
  const followUps = await q.many<{ id: string; title: string }>(
    `select f.id, f.title from follow_ups f left join calls c on c.id = f.call_id
      where f.caller_e164 = $1 and f.status = 'open' and c.channel is distinct from 'simulated'
      order by f.created_at desc, f.id desc limit $2`,
    [call.phone, CALLER_MEMORY_MAX_FOLLOW_UPS],
  );
  const phone = call.phone;
  return fitCallerMemory(
    notes,
    followUps.map((followUp) => ({ id: followUp.id, title: maskPhoneNumbers(followUp.title, phone) })),
  );
}

/**
 * Builds the block within the cap. While over the cap, remove the oldest note first, then the
 * oldest title. Measure the entire block including the `lead` (handoff reason and summary). Keep
 * the `lead` whole. Return `null` if no memory item fits.
 */
export function fitCallerMemory(
  notes: ReadonlyArray<{ id: string; text: string }>,
  followUps: ReadonlyArray<{ id: string; title: string }>,
  lead: readonly RememberedItem[] = [],
): CallerMemory | null {
  const keptNotes = [...notes];
  const keptFollowUps = [...followUps];
  const itemsOf = (): RememberedItem[] => [
    ...keptNotes.map((note) => ({ label: CALLER_MEMORY_NOTE_LABEL, text: note.text })),
    ...keptFollowUps.map((followUp) => ({ label: CALLER_MEMORY_FOLLOW_UP_LABEL, text: followUp.title })),
  ];
  const blockOf = (): string => rememberedBlock([...lead, ...itemsOf()]);
  while (keptNotes.length + keptFollowUps.length > 0 && blockOf().length > CALLER_MEMORY_MAX_CHARS) {
    if (keptNotes.length > 0) keptNotes.pop();
    else keptFollowUps.pop();
  }
  const items = itemsOf();
  if (items.length === 0) return null;
  return {
    items,
    noteIds: keptNotes.map((note) => note.id),
    followUpIds: keptFollowUps.map((followUp) => followUp.id),
    chars: blockOf().length,
    notes: keptNotes.map((note) => ({ id: note.id, text: note.text })),
    followUps: keptFollowUps.map((followUp) => ({ id: followUp.id, title: followUp.title })),
  };
}
