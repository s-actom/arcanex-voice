import { IVR_MAX_PROMPT_MS, IVR_MIN_PROMPT_MS, parseRecordedSpeech, RECORDED_SPEECH_SAMPLE_RATE, recordedSpeechWav, withOrg } from "@deskvoice/core";
import { ApiError, failure, notFound, requireRole, requireSession, serverDeps } from "../../../../../../server/context";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The 1 MiB upload cap fits 60 seconds of PCM16 at 8 kHz (960 000 bytes) plus the header. */
const MAX_UPLOAD_BYTES = 1024 * 1024;

const FORMAT = `WAV, PCM 16 bits, mono, ${RECORDED_SPEECH_SAMPLE_RATE} Hz`;

/** Stop reading the body as soon as it exceeds the cap so an oversized file never reaches memory in full. */
async function readCapped(request: Request): Promise<Buffer> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_UPLOAD_BYTES) throw tooLarge();
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_UPLOAD_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

const tooLarge = (): ApiError => new ApiError(413, "ivr_prompt_too_large", `The announcement must be at most ${MAX_UPLOAD_BYTES} bytes (${FORMAT}, up to 60 s).`);

/**
 * The browser converts the operator's audio (WAV, MP3, M4A) for the keypad announcement and uploads the
 * resulting WAV. The server validates it with the same strict parser as system speech
 * (`parseRecordedSpeech`). Reject files with other formats, under 200 ms (`IVR_MIN_PROMPT_MS`, matching the
 * panel), over 60 seconds, or over 1 MiB, and report the expected format. The database stores only the PCM
 * payload without its header. Retention and data subject erasure do not touch it.
 */
export async function PUT(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const deps = serverDeps();
    const session = await requireSession(request, deps);
    requireRole(session);
    const { id } = await context.params;
    if (!UUID.test(id)) throw notFound();
    const type = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (type !== "audio/wav" && type !== "audio/x-wav" && type !== "audio/wave") throw new ApiError(415, "ivr_prompt_format", `Send the announcement as ${FORMAT}.`);
    const wav = await readCapped(request);
    let pcm: Buffer;
    try {
      pcm = parseRecordedSpeech(wav, "the announcement");
    } catch (error) {
      throw new ApiError(400, "ivr_prompt_format", `${error instanceof Error ? error.message : "the announcement could not be read"}. Expected ${FORMAT}.`);
    }
    if (pcm.length < 2 || pcm.length % 2 !== 0) throw new ApiError(400, "ivr_prompt_format", `The announcement has no audio. Expected ${FORMAT}.`);
    // Check the measured duration against the minimum before rounding. Rounding 199,9 ms would give 200 and
    // incorrectly pass.
    const measuredMs = (pcm.length / 2 / RECORDED_SPEECH_SAMPLE_RATE) * 1000;
    if (measuredMs < IVR_MIN_PROMPT_MS) throw new ApiError(400, "ivr_prompt_too_short", `The announcement lasts ${Math.floor(measuredMs)} ms; it must last at least ${IVR_MIN_PROMPT_MS} ms.`);
    // Check the measured duration against the maximum before rounding. 60 000,4 ms exceeds the limit.
    if (measuredMs > IVR_MAX_PROMPT_MS) throw new ApiError(400, "ivr_prompt_too_long", `The announcement lasts ${Math.ceil(measuredMs / 1000)} s; the limit is 60 s.`);
    const ms = Math.round(measuredMs);
    const saved = await withOrg(deps.db, session.organizationId, (q) =>
      q.one<{ id: string; promptAudioMs: number }>(`update ivr_menus set prompt_audio = $2, prompt_audio_ms = $3, updated_at = $4 where id = $1 returning id, prompt_audio_ms as "promptAudioMs"`, [
        id,
        pcm,
        ms,
        deps.clock.now(),
      ]),
    );
    if (!saved) throw notFound();
    return Response.json({ ok: true, data: saved });
  } catch (error) {
    return failure(error);
  }
}

/** Return the announcement as WAV for the panel's "Ouvir". Without an announcement, return 404. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    const deps = serverDeps();
    const session = await requireSession(request, deps);
    const { id } = await context.params;
    if (!UUID.test(id)) throw notFound();
    const row = await withOrg(deps.db, session.organizationId, (q) => q.one<{ prompt_audio: Buffer | null }>("select prompt_audio from ivr_menus where id = $1", [id]));
    if (!row?.prompt_audio) throw notFound();
    const wav = recordedSpeechWav(row.prompt_audio);
    return new Response(new Uint8Array(wav), { headers: { "content-type": "audio/wav", "content-length": String(wav.length), "cache-control": "private, no-store" } });
  } catch (error) {
    return failure(error);
  }
}
