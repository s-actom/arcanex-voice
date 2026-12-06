import { z } from "zod";
import { ApiError, handle, notFound } from "../../../../../../../server/context";
import { voiceRequest } from "../../../../../../../server/voice";

const stopped = z.object({ recording: z.enum(["stopped", "already_stopped", "not_recording"]) });

/**
 * Request from the panel to stop recording an ongoing call at the caller's request. The voice process owns
 * the call and applies the request through the internal API. The response reports whether recording just
 * stopped, had already stopped, or was inactive. The recording retains what was said before it stopped,
 * including the request.
 *
 * Voicemail does not accept these requests because no team member is on the call. Callers hear the notice
 * and can hang up without leaving a message (decision 0018). The panel does not show the button for
 * voicemail.
 */
export const POST = handle(
  {
    body: z.object({ reason: z.string().trim().max(300).nullish() }),
    after: (callId: string, { deps, session, body }) =>
      voiceRequest(deps, "POST", "/calls/recording/stop", stopped, {
        organizationId: session.organizationId,
        callId,
        userId: session.userId,
        reason: body.reason || null,
      }),
  },
  async ({ q, params }) => {
    // `withOrg` only sees the session's organization, so a call from another organization appears not to
    // exist.
    const call = await q.one<{ id: string; voicemail: boolean }>("select id, voicemail from calls where id = $1 and ended_at is null", [params.id]);
    if (!call) throw notFound();
    if (call.voicemail) throw new ApiError(409, "recording_voicemail", "This call is a voicemail: the caller heard the recording notice and ends the message by hanging up.");
    return call.id;
  },
);
