import { access } from "node:fs/promises";
import { SHARE_MAX_USES, SHARE_TTL_HOURS, createShareLink, liveShareLinks, recordOrgEvent, recordingPath, revokeShareLinks } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, handle, notFound } from "../../../../../../server/context";

// New links use the expiry and usage limit in 0019. Reject a body that tries to override them so anyone
// asking for 30 days knows the request was refused.
const body = z.object({}).strict();

/** Return the call's active links without their URLs, which are never stored. Also return a new link's default expiry and usage limit. */
export const GET = handle({ configure: true }, async ({ q, deps, params }) => {
  const id = params.id ?? "";
  if (!(await q.one("select 1 from calls where id = $1", [id]))) throw notFound();
  return { ttlHours: SHARE_TTL_HOURS, maxUses: SHARE_MAX_USES, links: await liveShareLinks(q, id, deps.clock.now()) };
});

/**
 * Create a temporary link for the caller to access the UMA call. The URL appears only in this response. The
 * database stores a hash, so the URL cannot be recovered. If lost, create another link. The old link remains
 * valid until it expires or is revoked through `DELETE`.
 *
 * Build the URL from the configured public installation address (`PUBLIC_URL`, written by the installer).
 * Never use the address that received the request.
 *
 * If there is no recording on disk, return 409 instead of creating a link that cannot deliver audio. Calls
 * deleted at the data subject's request also cannot produce links.
 */
export const POST = handle({ support: false, body, configure: true }, async ({ q, session, deps, params }) => {
  const id = params.id ?? "";
  const call = await q.one<{ id: string; erased_at: Date | null }>("select id, erased_at from calls where id = $1", [id]);
  if (!call) throw notFound();
  if (call.erased_at) throw new ApiError(409, "call_erased", "This call was erased at the caller's request: there is nothing to share.");
  const exists = await access(recordingPath(deps.recordingsDir, q.organizationId, id)).then(
    () => true,
    () => false,
  );
  if (!exists) throw new ApiError(409, "no_recording", "This call has no stored recording.");

  const now = deps.clock.now();
  const link = await createShareLink(q, { callId: id, now, createdBy: session.userId });
  await recordOrgEvent(q, "share_created", { callId: id, linkId: link.id, expiresAt: link.expiresAt.toISOString(), maxUses: link.maxUses }, now, session.userId);
  return { id: link.id, url: new URL(`/s/${link.token}`, deps.publicUrl).toString(), expiresAt: link.expiresAt, maxUses: link.maxUses };
});

/** Immediately revoke all active links for this call. */
export const DELETE = handle({ configure: true }, async ({ q, session, deps, params }) => {
  const id = params.id ?? "";
  const now = deps.clock.now();
  const revoked = await revokeShareLinks(q, id, now);
  await recordOrgEvent(q, "share_revoked", { callId: id, revoked }, now, session.userId);
  return { revoked };
});
