import { access } from "node:fs/promises";
import { findLiveShare, recordingPath } from "@deskvoice/core";
import type { Metadata } from "next";
import { serverDeps } from "../../../server/context";
import { ShareView } from "./share-view";

// The URL contains the token. Keep it out of search indexes and referrer headers.
export const metadata: Metadata = { robots: { index: false, follow: false }, referrer: "no-referrer" };

/**
 * Public page for the caller's link. Opening the page does not consume a download, but using the download
 * button does. Invalid, expired, revoked, exhausted links, deleted calls, and missing audio all render the
 * same "não vale mais" page.
 */
export default async function SharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const deps = serverDeps();
  const share = await findLiveShare(deps.db, token, deps.clock.now());
  const present =
    share !== null &&
    (await access(recordingPath(deps.recordingsDir, share.organizationId, share.callId)).then(
      () => true,
      () => false,
    ));
  return (
    <ShareView
      share={
        share && present
          ? {
              startedAt: share.startedAt.toISOString(),
              endedAt: share.endedAt?.toISOString() ?? null,
              expiresAt: share.expiresAt.toISOString(),
              left: share.maxUses - share.uses,
              download: `/s/${encodeURIComponent(token)}/audio`,
            }
          : null
      }
    />
  );
}
