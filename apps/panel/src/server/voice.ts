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
 * O que o processo de voz diz das linhas, só com as da organização da transação. O processo de voz
 * confere todas as linhas da instalação (`checkTrunks`) e não sabe de organização: a tela de saúde e
 * a visão geral da instalação filtram por aqui, pelos `id` que a organização enxerga em `trunks`.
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
 * Fala com o processo de voz pela rede interna. Se ele não responde, o erro é `voice_unavailable`;
 * se ele recusa (política de saída, agente sem motor), o código da recusa segue até a tela.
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
 * Onde o navegador conecta o áudio da chamada: sempre este caminho, no MESMO endereço em que a
 * pessoa abriu o painel. A entrada única da instalação (o Caddy do Arcanex Voice) encaminha o caminho
 * ao processo de voz em todo modo de instalação. Não existe segunda porta: uma capacidade que
 * pede outra porta publicada cria um passo a mais em cada túnel, proxy e firewall, e cada um
 * deles falha em silêncio.
 */
export const VOICE_SOCKET_PATH = "/voice-ws";
