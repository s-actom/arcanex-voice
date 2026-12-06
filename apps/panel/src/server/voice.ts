import type { OrgQuery } from "@deskvoice/core";
import { z, type ZodType } from "zod";
import { ApiError, type ServerDeps } from "./context";

const status = z.enum(["ok", "warn", "fail"]);
export const voiceHealthSchema = z.object({
  asterisk: z.object({ status, detail: z.string() }),
  trunks: z.array(z.object({ id: z.string(), status, detail: z.string() })),
});
export type VoiceHealth = z.infer<typeof voiceHealthSchema>;

/**
 * Voice process line status, limited to the transaction's organization. Voice checks all installation lines
 * (`checkTrunks`) without knowing their organizations. The Health and installation overview pages filter
 * here by the `id` visible to the organization through `trunks`.
 */
export async function organizationTrunks(q: OrgQuery, voice: VoiceHealth): Promise<VoiceHealth> {
  const own = new Set((await q.many<{ id: string }>("select id from trunks")).map((row) => row.id));
  return { ...voice, trunks: voice.trunks.filter((line) => own.has(line.id)) };
}

export const callIdSchema = z.object({ callId: z.string() });
export const anything = z.unknown();

const refusal = z.object({ code: z.string(), message: z.string() });
const TIMEOUT_MS = 5000;

/**
 * Call the voice process over the internal network. Return `voice_unavailable` if it is unresponsive. Pass
 * refusal codes, such as outbound policy or an agent without an engine, through to the panel.
 */
export async function voiceRequest<T>(deps: ServerDeps, method: "GET" | "POST", path: string, schema: ZodType<T>, body?: object): Promise<T> {
  let response: Response;
  let payload: unknown;
  try {
    response = await deps.fetch(`${deps.voiceUrl}${path}`, {
      method,
      headers: { "x-internal-token": deps.internalToken, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    payload = await response.json();
  } catch (error) {
    throw new ApiError(502, "voice_unavailable", `The voice process did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const refused = refusal.safeParse(payload);
    if (refused.success) throw new ApiError(422, refused.data.code, refused.data.message);
    throw new ApiError(502, "voice_unavailable", `The voice process answered with status ${response.status}.`);
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new ApiError(502, "voice_unavailable", "The voice process sent an answer the panel does not understand.");
  return parsed.data;
}

export const webCallSchema = z.object({ callId: z.string(), token: z.string().min(1) });

/**
 * The browser connects call audio at this path on the MESMO address used to open the panel. The
 * installation's only entrance, Arcanex Voice's Caddy, proxies it to the voice process in every installation
 * mode. Using a second published port would require configuring every tunnel, proxy, and firewall, where
 * omission can fail silently.
 */
export const VOICE_SOCKET_PATH = "/voice-ws";
