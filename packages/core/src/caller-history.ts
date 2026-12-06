import { ERASED_TEXT, callerSideSql } from "./erasures";
import { PURGED_SUMMARY_TEXT } from "./events";
import type { OrgQuery } from "./types";

/**
 * The team's history for a number (13/11 design, slice 2, decision 0020, item 1). Read what the
 * team already sees in Calls and Follow-ups, plus agent notes (slice 3). The call screen and
 * `transfer_to_human` and `notify_human` notifications consume it. Notifications never show notes,
 * and the model never receives this history. The key is organization and remote number, which
 * `callerSideSql` selects using the same rule as deletion at the data subject's request. A call
 * without a number neither retrieves history nor appears in it.
 */

/**
 * Maximum earlier calls, open follow-ups, and notes listed in the panel. Counts always include all
 * items.
 */
export const CALLER_HISTORY_LIMIT = 10;

export interface CallerHistoryCall {
  id: string;
  startedAt: Date;
  agentName: string | null;
  direction: "inbound" | "outbound";
  status: string;
  outcome: string | null;
  /**
   * `null` if the call was deleted at the data subject's request or its summary was removed by
   * retention.
   */
  summary: string | null;
  summaryPurged: boolean;
  erased: boolean;
  /**
   * Simulated call (`channel = 'simulated'`), a team test without a real caller. The simulation
   * route does not require a specific role, so any team member can simulate with a customer's
   * number. The panel marks the call "Simulated", and notifications exclude it from the real call
   * count (`simulatedCallCount`).
   */
  simulated: boolean;
}

export interface CallerHistoryFollowUp {
  id: string;
  callId: string | null;
  title: string;
  dueAt: Date;
  ownerName: string | null;
  /**
   * Created during a simulated call. A follow-up created in the panel without a call counts as
   * real.
   */
  simulated: boolean;
}

/**
 * An agent's note about this number (`caller_notes`), with the call during which the note was
 * created.
 */
export interface CallerHistoryNote {
  id: string;
  callId: string;
  text: string;
  createdAt: Date;
  /** Created during a simulated call. The panel marks it, and notifications never count it. */
  simulated: boolean;
}

export interface CallerHistory {
  phone: string;
  /** All earlier calls from the number in this organization. `calls` contains only the latest ones. */
  callCount: number;
  /**
   * Number of simulated calls in `callCount`. Notifications report prior calls using the real calls
   * only.
   */
  simulatedCallCount: number;
  calls: CallerHistoryCall[];
  openFollowUpCount: number;
  /**
   * Number of simulated follow-ups in `openFollowUpCount`. Notifications only count the other
   * follow-ups (#291).
   */
  simulatedOpenFollowUpCount: number;
  /** Real follow-ups first, followed by simulated ones. Within each group, sort by due date. */
  openFollowUps: CallerHistoryFollowUp[];
  /** All notes for the number in this organization. `notes` contains only the latest ones. */
  noteCount: number;
  /** Quantas de `noteCount` nasceram numa simulada. */
  simulatedNoteCount: number;
  notes: CallerHistoryNote[];
}

/**
 * Earlier calls from the same number before `callId`, open follow-ups, and agent notes about the
 * number. Items created during simulated calls carry `simulated` and are counted separately. The
 * panel marks those items and notifications exclude them (#291). Return `null` for a call outside
 * this organization or without a remote number. Use only inside `withOrg`. RLS prevents the same
 * number from pulling in another organization's calls and does not apply inside system
 * transactions.
 */
export async function callerHistory(q: OrgQuery, callId: string): Promise<CallerHistory | null> {
  if (q.organizationId === "") throw new Error("callerHistory runs inside withOrg, never withSystem: it would read every organization");
  const current = await q.one<{ phone: string | null; started_at: Date }>(
    "select case when direction = 'outbound' then to_e164 else from_e164 end as phone, started_at from calls where id = $1",
    [callId],
  );
  if (!current?.phone) return null;
  const phone = current.phone;

  // `eraseCaller` removes the number on calls deleted at the data subject's request, so they no
  // longer match. If a deleted call still has a number, show it without a summary, as on the call
  // screen.
  const before = `${callerSideSql("c.")} and c.started_at < $2 and c.id <> $3`;
  const calls = await q.many<{
    id: string;
    started_at: Date;
    agent_name: string | null;
    direction: "inbound" | "outbound";
    status: string;
    outcome: string | null;
    summary: string | null;
    erased: boolean;
    simulated: boolean;
  }>(
    `select c.id, c.started_at, a.name as agent_name, c.direction, c.status, c.outcome,
            case when c.erased_at is null then c.summary end as summary, c.erased_at is not null as erased,
            c.channel = 'simulated' as simulated
       from calls c left join agents a on a.id = c.agent_id
      where ${before}
      order by c.started_at desc, c.id
      limit ${CALLER_HISTORY_LIMIT}`,
    [phone, current.started_at, callId],
  );
  const counted = await q.one<{ n: string; simulated: string }>(
    `select count(*) as n, count(*) filter (where c.channel = 'simulated') as simulated from calls c where ${before}`,
    [phone, current.started_at, callId],
  );
  const callCount = Number(counted?.n ?? 0);
  const simulatedCallCount = Number(counted?.simulated ?? 0);

  // A follow-up deleted at the data subject's request has no phone number. Its title marker is an
  // additional safeguard. A follow-up created in the panel without a call counts as real.
  const openWhere = "f.caller_e164 = $1 and f.status = 'open' and f.title <> $2";
  const followUpSimulated = "coalesce(oc.channel = 'simulated', false)";
  const followUps = await q.many<{ id: string; call_id: string | null; title: string; due_at: Date; owner_name: string | null; simulated: boolean }>(
    `select f.id, f.call_id, f.title, f.due_at, u.name as owner_name, ${followUpSimulated} as simulated
       from follow_ups f left join users u on u.id = f.owner_user_id left join calls oc on oc.id = f.call_id
      where ${openWhere}
      order by ${followUpSimulated}, f.due_at, f.id
      limit ${CALLER_HISTORY_LIMIT}`,
    [phone, ERASED_TEXT],
  );
  const followUpCounts = await q.one<{ n: string; simulated: string }>(
    `select count(*) as n, count(*) filter (where ${followUpSimulated}) as simulated from follow_ups f left join calls oc on oc.id = f.call_id where ${openWhere}`,
    [phone, ERASED_TEXT],
  );

  // Notes about the number from any of its calls, including this one. The panel displays the text
  // as plain data. It never goes to notifications or the model.
  const notes = await q.many<{ id: string; call_id: string; text: string; created_at: Date; simulated: boolean }>(
    `select n.id, n.call_id, n.text, n.created_at, nc.channel = 'simulated' as simulated
       from caller_notes n join calls nc on nc.id = n.call_id
      where n.caller_e164 = $1
      order by n.created_at desc, n.id
      limit ${CALLER_HISTORY_LIMIT}`,
    [phone],
  );
  const noteCounts = await q.one<{ n: string; simulated: string }>(
    "select count(*) as n, count(*) filter (where nc.channel = 'simulated') as simulated from caller_notes n join calls nc on nc.id = n.call_id where n.caller_e164 = $1",
    [phone],
  );

  return {
    phone,
    callCount,
    simulatedCallCount,
    calls: calls.map((row) => {
      const summaryPurged = row.summary === PURGED_SUMMARY_TEXT;
      return {
        id: row.id,
        startedAt: row.started_at,
        agentName: row.agent_name,
        direction: row.direction,
        status: row.status,
        outcome: row.outcome,
        summary: summaryPurged ? null : row.summary,
        summaryPurged,
        erased: row.erased,
        simulated: row.simulated,
      };
    }),
    openFollowUpCount: Number(followUpCounts?.n ?? 0),
    simulatedOpenFollowUpCount: Number(followUpCounts?.simulated ?? 0),
    openFollowUps: followUps.map((row) => ({ id: row.id, callId: row.call_id, title: row.title, dueAt: row.due_at, ownerName: row.owner_name, simulated: row.simulated })),
    noteCount: Number(noteCounts?.n ?? 0),
    simulatedNoteCount: Number(noteCounts?.simulated ?? 0),
    notes: notes.map((row) => ({ id: row.id, callId: row.call_id, text: row.text, createdAt: row.created_at, simulated: row.simulated })),
  };
}
