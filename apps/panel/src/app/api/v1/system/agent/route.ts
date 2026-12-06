import { ApiError, handlePublic, notFound } from "../../../../../server/context";
import { agentCheckIn, agentReport, isAgent } from "../../../../../server/update";

/**
 * Update agent route (`install/agent.sh`). A server script calls without a session and authenticates with
 * the installer-generated secret.
 *
 * The agent calls the panel container directly from DENTRO using the panel's own port. Requests through a
 * proxy are external and do not reach this route. The route is unavailable from the internet even with the
 * secret.
 *
 * Next sets `X-Forwarded-For` from the connection address when it is absent. A direct agent call comes from
 * loopback. A call through Caddy brings the caller's address or an address list.
 *
 * This header check does not authenticate. Anyone who can reach the panel port could forge the header.
 * Authentication uses the secret known only to the panel and update agent. The header check is the third
 * layer, after Caddy returns 404 for this path and the panel never publishes a port. Do not rely on this
 * check alone or copy it to other routes.
 *
 * The first real installation on CI showed that "o cabeçalho não existe" never occurs on the real server,
 * and that the previous rule rejected the agent itself.
 *
 * Return `{ update: boolean, whatsapp: boolean, whatsappCalls: boolean }` with only whether an update is
 * requested and whether the installation wants WhatsApp or calling by WhatsApp (record 0010,
 * "A regra de entrada de um campo novo"). If the panel could send commands, versions, images, or addresses
 * to the server, it would expose a remote administration path. Copy each field explicitly so future fields
 * from `agentCheckIn` cannot leak to the server.
 */
export const POST = handlePublic({}, async ({ request, deps }) => {
  if (!cameFromThisMachine(request.headers.get("x-forwarded-for"))) throw notFound();
  if (!isAgent(request, deps)) throw new ApiError(401, "unauthenticated", "The agent secret is missing or wrong.");
  const report = agentReport.safeParse(await request.json().catch(() => null));
  if (!report.success) throw new ApiError(400, "validation_error", "The agent report is malformed.");
  const { update, whatsapp, whatsappCalls } = await agentCheckIn(deps, report.data);
  return { update: update === true, whatsapp: whatsapp === true, whatsappCalls: whatsappCalls === true };
});

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Accept a missing header from in-process test calls or one loopback address. */
function cameFromThisMachine(forwardedFor: string | null): boolean {
  return forwardedFor === null || LOOPBACK.has(forwardedFor.trim());
}
