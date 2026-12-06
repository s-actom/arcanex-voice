import { randomBytes } from "node:crypto";
import { hashToken } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, handle, type Role } from "../../../../../server/context";
import { roleName, typedEmail } from "../../../../../server/shapes";
import { requireOwnerToManage } from "../../../../../server/team";

const INVITE_DAYS = 7;
const body = z.object({ email: typedEmail.pipe(z.email()), name: z.string().trim().min(1).max(120), role: roleName });

export const POST = handle({ support: false, body, configure: true }, async ({ q, session, body, deps, url }) => {
  if (await q.one("select 1 from users where email = $1", [body.email])) throw new ApiError(400, "email_taken", "This e-mail already belongs to someone on the team.");

  const now = deps.clock.now();
  // Inviting the same email again invalidates its previous link. Lock any existing invitation and apply the
  // new invitation's rules to it too. This prevents a user who cannot manage owners from invalidating
  // someone else's owner invitation by inviting the recipient as an operator.
  const pending = await q.one<{ id: string; role: Role }>("select id, role from invites where email = $1 and accepted_at is null and revoked_at is null for update", [body.email]);
  requireOwnerToManage(session, body.role, pending?.role);
  if (pending) await q.exec("update invites set revoked_at = $2 where id = $1", [pending.id, now]);
  const token = randomBytes(32).toString("base64url");
  const invite = await q.one<{ id: string }>(
    `insert into invites (organization_id, email, name, role, token_hash, expires_at, created_by) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [q.organizationId, body.email, body.name, body.role, hashToken(token), new Date(now.getTime() + INVITE_DAYS * 86_400_000), session.userId],
  );

  // Only the invitation link contains the token, and this response contains the link only once. Use the
  // public installation address, or the address the person opened the panel at (IP and port without a
  // proxy).
  const origin = url.host === new URL(deps.publicUrl).host ? new URL(deps.publicUrl).origin : url.origin;
  return { id: invite?.id, link: `${origin}/invite/${token}` };
});
