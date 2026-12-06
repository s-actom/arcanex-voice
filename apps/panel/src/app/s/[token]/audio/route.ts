import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { consumeShareUse, findLiveShare, recordOrgEvent, recordingPath, withOrg } from "@deskvoice/core";
import { serverDeps } from "../../../../server/context";

/**
 * The caller can download the recording from their link without signing in. Each download consumes one use.
 *
 * Invalid, expired, revoked, or exhausted links, deleted calls, and audio removed by retention all redirect
 * to the same invalid-link page. Revealing which condition applied would expose information about the
 * recordings.
 *
 * Open the file before consuming a use so a failed download does not count. Stream from disk and send the
 * size in the header to keep long recordings out of panel memory.
 */
const NO_TRACE = { "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex" };

export async function GET(_request: Request, context: { params: Promise<{ token: string }> }): Promise<Response> {
  const { token } = await context.params;
  const back = (): Response => new Response(null, { status: 303, headers: { ...NO_TRACE, location: `/s/${encodeURIComponent(token)}` } });
  const deps = serverDeps();
  const now = deps.clock.now();

  const share = await findLiveShare(deps.db, token, now);
  if (!share) return back();
  const file = await open(recordingPath(deps.recordingsDir, share.organizationId, share.callId)).catch(() => null);
  if (!file) return back();
  try {
    const { size } = await file.stat();
    const used = await withOrg(deps.db, share.organizationId, async (q) => {
      const use = await consumeShareUse(q, share.id, now);
      if (use) await recordOrgEvent(q, "share_downloaded", { callId: share.callId, linkId: share.id, use: use.uses, maxUses: use.maxUses }, now, null);
      return use;
    });
    if (!used) {
      await file.close();
      return back();
    }
    // The stream closes the file when it finishes or when the caller cancels the download.
    return new Response(Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array>, {
      headers: {
        ...NO_TRACE,
        "content-type": "audio/wav",
        "content-length": String(size),
        "content-disposition": `attachment; filename="chamada-${share.callId}.wav"`,
      },
    });
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** Handle HEAD explicitly. Next would otherwise invoke GET and consume a download for a probe. */
export function HEAD(): Response {
  return new Response(null, { status: 405, headers: { ...NO_TRACE, allow: "GET" } });
}
