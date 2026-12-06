import { accountOfMember, checkMemberPassword, isInstallationAdmin, latestUpdateRequest, requestInstallationUpdate, type Db } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, handle, notFound } from "../../../../../server/context";
import type { Published } from "../../../../../server/releases";
import { loginLimiter } from "../../../../../server/rate-limit";
import { compareVersions, isPublishedVersion, publishedReleases } from "../../../../../server/releases";
import { AGENT_SILENT_MINUTES, expireStaleUpdates } from "../../../../../server/update";

/**
 * Installation admins (section 3.2 of the R8 design). For a single-customer installation, the organization
 * owners and admins have the same access as before.
 */
async function administers(db: Db, userId: string): Promise<boolean> {
  const accountId = await accountOfMember(db, userId);
  return accountId !== null && (await isInstallationAdmin(db, accountId));
}

/**
 * Version information for the panel. Read the running version from the process (`APP_VERSION`). Fetch the
 * latest published version after the transaction ends.
 */
export const GET = handle(
  {
    after: async (state: { running: { version: string }; agent: { version: string; targetVersion: string | null } | null }, { deps }) => {
      const published = await publishedReleases(deps);
      // The target is the version SERVIDOR would run, as reported by the agent. Show release notes through
      // that version. Without its release page, there is nothing to confirm.
      const target = state.agent?.targetVersion ?? null;
      const releases = published.ok && target ? published.newer.filter((release) => compareVersions(release.version, target) <= 0) : [];
      // The agent checks tags every 10 minutes, so it can lag behind the public release list. `unseen` means
      // the latest published version is newer than the running version and both versions the agent knows,
      // the one it offered and the one it announced. After an update, the agent can already be on the new
      // version while the old panel is still responding.
      const latest = published.ok ? published.latest : null;
      const known = [state.running.version, target, state.agent?.version].filter((version): version is string => !!version);
      const unseen = latest !== null && known.every((version) => compareVersions(latest, version) > 0);
      return { ...state, published, offer: { target, notesReady: releases.some((release) => release.version === target), releases, unseen } };
    },
  },
  async ({ q, deps, session }) => {
    await expireStaleUpdates(deps);
    // Updater output and agent failures expose server paths and components. Only installation admins see
    // this detail. Other users see the status alone. Support sessions act as organization admins (section
    // 3.6) and cannot read the detail or the update request.
    const full = !session.support && (await administers(deps.db, session.userId));
    const agent = await q.one<{ lastSeenAt: Date; version: string; targetVersion: string | null; lastFailureAt: Date | null; lastFailureDetail: string | null }>(
      `select last_seen_at as "lastSeenAt", announced_version as version, target_version as "targetVersion", last_failure_at as "lastFailureAt", last_failure_detail as "lastFailureDetail" from update_agent_status`,
    );
    // The request belongs to the installation (section 3.11), regardless of the requester's organization.
    const request = session.support ? null : await latestUpdateRequest(deps.db);
    return {
      running: { version: deps.appVersion, updatable: isPublishedVersion(deps.appVersion) },
      agent: agent && { ...agent, lastFailureDetail: full ? agent.lastFailureDetail : null, responding: deps.clock.now().getTime() - agent.lastSeenAt.getTime() < AGENT_SILENT_MINUTES * 60_000 },
      request: request && { ...request, detail: full ? request.detail : null },
    };
  },
);

const body = z.object({ password: z.string().min(1).max(1000), target: z.string().min(1).max(40) });

/**
 * Record an update request without contacting the server. `target` is the version the person confirmed. It
 * must match the agent's latest announced target and have published release notes. Keep the version only for
 * comparison because the server chooses its target. Only installation admins (`isInstallationAdmin`) can
 * request an update and must re-enter their password because it takes the system offline.
 */
// Looking up published versions requires the network and can take up to 5 seconds with a cold cache. Run it
// FORA the transaction as in GET. `before` fetches the data and the transaction uses that result.
const consulted = new WeakMap<object, Published>();
export const POST = handle(
  {
    support: false,
    body,
    before: async ({ body, deps, session }) => {
      if (!(await administers(deps.db, session.userId))) throw new ApiError(403, "forbidden", "Your role cannot change this. Ask an owner or admin.");
      consulted.set(body, await publishedReleases(deps));
    },
  },
  async ({ q, session, body, deps }) => {
    const now = deps.clock.now();
    // Use the sign-in limit so a stolen session cannot make unlimited password guesses.
    const key = `update:${session.userId}`;
    if (!loginLimiter.take(key, now)) throw new ApiError(429, "too_many_attempts", "Too many attempts. Wait a few minutes and try again.");
    const valid = await checkMemberPassword(deps.db, session.userId, body.password, deps.verifyPassword);
    if (valid === null) throw notFound();
    if (!valid) throw new ApiError(400, "wrong_password", "The password is incorrect.");
    loginLimiter.clear(key);

    if (!isPublishedVersion(deps.appVersion)) throw new ApiError(409, "update_unavailable", "This installation does not run a published version and cannot be updated from the panel.");
    const agent = await q.one<{ target: string | null }>("select target_version as target from update_agent_status");
    if (agent?.target !== body.target) throw new ApiError(409, "update_target_changed", "The server now points to a different version than the one confirmed. Reload and confirm again.");
    const published = consulted.get(body);
    if (!published?.ok || !published.newer.some((release) => release.version === body.target)) {
      throw new ApiError(409, "update_notes_missing", "The release notes of this version are not published yet.");
    }
    await expireStaleUpdates(deps);
    try {
      // Record the request and `update_requested` in the installation audit log in the same transaction
      // (section 3.11).
      return await requestInstallationUpdate(deps.db, { organizationId: session.organizationId, userId: session.userId, fromVersion: deps.appVersion, targetVersion: body.target }, now);
    } catch (error) {
      // The database's unique index enforces "um pedido aberto por vez", without relying on a prior read.
      if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
        throw new ApiError(409, "update_in_progress", "There is already an update request in progress on this installation.");
      }
      throw error;
    }
  },
);
