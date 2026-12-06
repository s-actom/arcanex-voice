import { randomBytes } from "node:crypto";
import { hashToken } from "./password";
import type { Db, OrgQuery } from "./types";
import { withOrg, withSystem } from "./with-org";

/**
 * Temporary link allowing a caller to download their own recording. The creation response alone
 * contains the cleartext token. The database stores its sha256 hash, so reading the database cannot
 * reconstruct a link. The link does not identify the holder. Each download leaves a timeline event.
 * Downloading audio spends one use. Opening the page spends none, so a messaging application's link
 * preview does not use a download belonging to the data subject.
 */

/**
 * 72 h and 10 downloads gives the data subject time to save the recording without leaving a
 * permanent archive link.
 */
export const SHARE_TTL_HOURS = 72;
export const SHARE_MAX_USES = 10;

/** Active link with the call whose recording it serves. */
export interface LiveShare {
  id: string;
  organizationId: string;
  callId: string;
  expiresAt: Date;
  maxUses: number;
  uses: number;
  startedAt: Date;
  endedAt: Date | null;
}

/**
 * What the call screen shows for an active link. It has no token because the database does not
 * store it.
 */
export interface ShareLinkSummary {
  id: string;
  createdAt: Date;
  createdByName: string | null;
  expiresAt: Date;
  maxUses: number;
  uses: number;
}

// Active means unrevoked, unexpired, and with an available download. Lookup and usage count share
// this condition.
const ALIVE = "revoked_at is null and expires_at > $2 and uses < max_uses";

export async function createShareLink(
  q: OrgQuery,
  options: { callId: string; now: Date; createdBy: string | null },
): Promise<{ id: string; token: string; expiresAt: Date; maxUses: number }> {
  const token = randomBytes(32).toString("base64url");
  // Expiration and usage limits always follow decision 0019. Requests cannot change them.
  const maxUses = SHARE_MAX_USES;
  const expiresAt = new Date(options.now.getTime() + SHARE_TTL_HOURS * 60 * 60 * 1000);
  const created = await q.one<{ id: string }>(
    "insert into share_links (organization_id, call_id, token_hash, kind, expires_at, max_uses, created_by, created_at) values ($1, $2, $3, 'recording', $4, $5, $6, $7) returning id",
    [q.organizationId, options.callId, hashToken(token), expiresAt, maxUses, options.createdBy, options.now],
  );
  if (!created) throw new Error("the share link was not created");
  return { id: created.id, token, expiresAt, maxUses };
}

/** Active links for a call, newest first. */
export async function liveShareLinks(q: OrgQuery, callId: string, now: Date): Promise<ShareLinkSummary[]> {
  return q.many<ShareLinkSummary>(
    `select s.id, s.created_at as "createdAt", u.name as "createdByName", s.expires_at as "expiresAt", s.max_uses as "maxUses", s.uses
       from share_links s left join users u on u.id = s.created_by
      where s.call_id = $1 and s.revoked_at is null and s.expires_at > $2 and s.uses < s.max_uses
      order by s.created_at desc`,
    [callId, now],
  );
}

/** Revokes all active links for a call and returns the count. */
export async function revokeShareLinks(q: OrgQuery, callId: string, now: Date): Promise<number> {
  return q.exec("update share_links set revoked_at = $2 where call_id = $1 and revoked_at is null", [callId, now]);
}

/**
 * Looks up an active link for a visitor without a session and returns the associated call. Invalid,
 * expired, revoked, exhausted, and erased-call links all return `null` so probing does not disclose
 * which case applies. Only the hash lookup spans organizations (`withSystem`, allowed in core)
 * because the link visitor has supplied no organization. Then read the call with `withOrg` for the
 * link's organization. Does not spend a use.
 */
export async function findLiveShare(db: Db, token: string, now: Date): Promise<LiveShare | null> {
  const link = await withSystem(db, (q) =>
    q.one<{ id: string; organizationId: string; callId: string; expiresAt: Date; maxUses: number; uses: number }>(
      `select id, organization_id as "organizationId", call_id as "callId", expires_at as "expiresAt", max_uses as "maxUses", uses
         from share_links where token_hash = $1 and ${ALIVE}`,
      [hashToken(token), now],
    ),
  );
  if (!link) return null;
  const call = await withOrg(db, link.organizationId, (q) =>
    q.one<{ startedAt: Date; endedAt: Date | null }>(`select started_at as "startedAt", ended_at as "endedAt" from calls where id = $1 and erased_at is null`, [link.callId]),
  );
  return call ? { ...link, ...call } : null;
}

/**
 * Spends one download atomically. Check that the link is active and the call has not been erased in
 * the same `update` that increments usage. Concurrent requests wait for the row lock and recheck
 * eligibility, so only as many succeed as there are remaining uses. `null` means no use was
 * available.
 */
export async function consumeShareUse(q: OrgQuery, id: string, now: Date): Promise<{ uses: number; maxUses: number } | null> {
  return q.one<{ uses: number; maxUses: number }>(
    `update share_links set uses = uses + 1
      where id = $1 and ${ALIVE}
        and exists (select 1 from calls c where c.id = share_links.call_id and c.erased_at is null)
      returning uses, max_uses as "maxUses"`,
    [id, now],
  );
}
