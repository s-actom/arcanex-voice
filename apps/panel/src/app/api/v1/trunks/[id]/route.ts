import { decryptSecret, encryptSecret, trunkEntersGroups } from "@deskvoice/core";
import { ApiError, handle, notFound } from "../../../../../server/context";
import { TRUNK_COLUMNS, trunkPatch } from "../../../../../server/shapes";
import { applyTrunks, requireIpModeForAddresses, requireNumericInbound, requireOverlapConfirmed } from "../store";

export const PATCH = handle(
  {
    support: false,
    body: trunkPatch,
    configure: true,
    after: async (trunk: object | null, { deps, session }) => ({ ...trunk, ...(await applyTrunks(deps, session.organizationId)) }),
  },
  async ({ q, params, body, deps, session }) => {
    const current = await q.one<{
      name: string;
      host: string;
      username: string | null;
      secretEnc: string | null;
      authMode: "register" | "ip";
      callerId: string | null;
      matchExtra: string[];
      outboundHost: string | null;
    }>(
      `select name, host, username, secret_enc as "secretEnc", auth_mode as "authMode", caller_id_e164 as "callerId",
              match_extra as "matchExtra", outbound_host as "outboundHost" from trunks where id = $1`,
      [params.id],
    );
    if (!current) throw notFound();
    const { password, confirmOverlap, ...rest } = body;
    const merged = { ...current, ...rest };
    requireIpModeForAddresses(merged.authMode, merged.outboundHost ?? null);
    requireNumericInbound(merged.authMode, merged.host, merged.matchExtra ?? []);
    // The saved password is valid only for the destination it was entered for. Otherwise an editor could
    // point the host to their own server and receive the provider password during registration.
    const sameDestination = merged.host === current.host && merged.username === current.username && merged.authMode === current.authMode;
    let secretEnc = password ? encryptSecret(password, deps.secretKey) : current.secretEnc;
    if (!password && !sameDestination && current.secretEnc !== null) {
      // IP authentication does not use a password, so clear the old one.
      if (merged.authMode !== "ip") throw new ApiError(400, "password_required", "When the provider address or the user changes, enter the password again.");
      secretEnc = null;
    }
    // Do this after all checks unrelated to the range. Confirmation records that saving proceeded, so no
    // later check can reject the save. Check edits that bring a line into the group, such as a missing
    // password, username, valid outbound destination, or any field read by `trunkEntersGroups`. Also check
    // edits that change an existing group's membership by changing the address, extra addresses, or mode. A
    // line outside the group or leaving it cannot take another line offline. Renaming a line already in a
    // mixed group requires no confirmation.
    const plain = (enc: string | null): string | null | undefined => {
      try {
        return enc === null ? null : decryptSecret(enc, deps.secretKey);
      } catch {
        return undefined; // When the credential cannot be read, voice leaves the trunk out.
      }
    };
    const enters = (trunk: typeof merged, password: string | null | undefined): boolean =>
      password !== undefined && trunkEntersGroups({ ...trunk, matchExtra: trunk.matchExtra ?? [], outboundHost: trunk.outboundHost ?? null, password });
    const nextPassword = password ?? plain(secretEnc);
    const sameExtras = (merged.matchExtra ?? []).join("\n") === (current.matchExtra ?? []).join("\n");
    const sameGrouping = merged.host === current.host && merged.authMode === current.authMode && sameExtras;
    if (enters(merged, nextPassword) && (!sameGrouping || !enters(current, plain(current.secretEnc)))) {
      await requireOverlapConfirmed(
        deps,
        q.organizationId,
        session,
        { id: params.id, host: merged.host, authMode: merged.authMode, matchExtra: merged.matchExtra, username: merged.username, password: nextPassword ?? null, outboundHost: merged.outboundHost ?? null },
        confirmOverlap,
      );
    }
    const next = { ...merged, secretEnc };
    // A changed line returns to "não verificada" because the last test covered its old configuration.
    // Changing `host` or the mode clears the allowlist and name resolution result (R14, contract 7). The
    // previous destination's allowlist must not persist if the new hostname fails to resolve. Changing only
    // extra addresses clears nothing because voice reads them from the current row. This is the panel's only
    // write to these columns. Also clear `inbound_seen` because those calls arrived at the old destination.
    return q.one(
      `update trunks set name = $2, host = $3, username = $4, secret_enc = $5, auth_mode = $6, caller_id_e164 = $7, match_extra = $8, outbound_host = $9, status = 'unverified',
              inbound_from_name = case when host is distinct from $3 or auth_mode is distinct from $6 then '{}' else inbound_from_name end,
              inbound_from_name_seen = case when host is distinct from $3 or auth_mode is distinct from $6 then '{}'::jsonb else inbound_from_name_seen end,
              inbound_seen = case when host is distinct from $3 or auth_mode is distinct from $6 then '{}'::jsonb else inbound_seen end,
              inbound_allowed = case when host is distinct from $3 or auth_mode is distinct from $6 then '{}' else inbound_allowed end,
              inbound_resolved_at = case when host is distinct from $3 or auth_mode is distinct from $6 then null else inbound_resolved_at end
        where id = $1 returning ${TRUNK_COLUMNS}`,
      [params.id, next.name, next.host, next.username, next.secretEnc, next.authMode, next.callerId, next.matchExtra ?? [], next.outboundHost ?? null],
    );
  },
);

// The database cascades line deletion to its numbers. If a number disappears without a request, its calls go
// unanswered. Delete the numbers explicitly before deleting the line.
export const DELETE = handle(
  {
    configure: true,
    after: (_deleted, { deps, session }) => applyTrunks(deps, session.organizationId),
  },
  async ({ q, params }) => {
    const numbers = await q.one<{ total: number }>("select count(*)::int as total from phone_numbers where trunk_id = $1", [params.id]);
    const total = numbers?.total ?? 0;
    if (total > 0) throw new ApiError(409, "trunk_has_numbers", `This line still has ${total} number(s). Remove or move them before removing the line.`);
    if ((await q.exec("delete from trunks where id = $1", [params.id])) === 0) throw notFound();
    return null;
  },
);
