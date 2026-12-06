import { mkdir, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import path from "node:path";
import { encryptSecret, recordingPath, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NOW, call, createOrganization, createUser, insert, startPanel } from "../../../../test/kit";
import { POST } from "./calls/[id]/transcription/route";

/**
 * Record every file read. The route checks size using `stat` and rejects before `readFile`. This list proves
 * it did not load the oversized file into memory.
 */
const reads = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const readFile = ((file: Parameters<typeof actual.readFile>[0], options?: Parameters<typeof actual.readFile>[1]) => {
    reads.push(String(file));
    return actual.readFile(file as never, options as never);
  }) as typeof actual.readFile;
  return { ...actual, readFile };
});

const panel = startPanel();
afterAll(() => panel.close());

const CALLER = "Oi, preciso remarcar a consulta de quinta.";
const AGENT = "Claro, posso remarcar para sexta às dez.";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Stereo WAV PCM16 at 8 kHz, as written by the recorder. Left is caller, right is agent. */
function stereoWav(options: { seconds?: number; caller?: boolean; agent?: boolean } = {}): Buffer {
  const frames = Math.round((options.seconds ?? 1) * 8000);
  const data = Buffer.alloc(frames * 4);
  for (let frame = 0; frame < frames; frame += 1) {
    if (options.caller !== false) data.writeInt16LE(1000, frame * 4);
    if (options.agent !== false) data.writeInt16LE(-1000, frame * 4 + 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

interface Seed {
  engine?: "openai-realtime" | "gemini-live";
  enabled?: boolean;
  withKey?: boolean;
  audio?: Buffer | null;
  startedAt?: Date;
  costCents?: number;
  ceilingCents?: number;
}

async function seed(org: string, options: Seed = {}): Promise<string> {
  const engine = options.engine ?? "openai-realtime";
  const agentId = await insert(panel.app, org, "insert into agents (organization_id, name, engine, cost_ceiling_cents) values ($1, 'Recepção', $2, $3) returning id", [
    org,
    engine,
    options.ceilingCents ?? 500,
  ]);
  const startedAt = options.startedAt ?? new Date(NOW.getTime() - HOUR_MS);
  const callId = await insert(
    panel.app,
    org,
    `insert into calls (organization_id, agent_id, direction, channel, from_e164, status, engine, started_at, ended_at, cost_cents)
     values ($1, $2, 'inbound', 'phone', '+5511988887777', 'completed', $3, $4, $5, $6) returning id`,
    [org, agentId, engine, startedAt, new Date(startedAt.getTime() + 60_000), options.costCents ?? 0],
  );
  await withOrg(panel.app, org, async (q) => {
    if (options.enabled !== false) await q.exec("insert into settings (organization_id, key, value) values ($1, 'calls.transcription_enabled', 'true')", [org]);
    if (options.withKey !== false) {
      await q.exec("insert into settings (organization_id, key, value) values ($1, $2, to_jsonb($3::text))", [org, `engine.${engine}.api_key`, encryptSecret("sk-de-teste", panel.deps.secretKey)]);
    }
  });
  if (options.audio !== null) {
    const file = recordingPath(panel.deps.recordingsDir, org, callId);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, options.audio ?? stereoWav());
  }
  return callId;
}

const post = (cookie: string, id: string) => call(POST, { method: "POST", cookie, params: { id } });

const transcripts = (org: string, callId: string) =>
  withOrg(panel.app, org, (q) =>
    q.many<{ kind: string; at: Date; payload: Record<string, unknown> }>("select kind, at, payload from call_events where call_id = $1 and kind in ('transcript_user', 'transcript_agent') order by id", [callId]),
  );

/** Mock OpenAI transcribing one side per request, caller first and agent second. */
function openaiAnswers(): void {
  const texts = [CALLER, AGENT];
  panel.voice.respond = async () =>
    Response.json({ text: texts.shift() ?? "", usage: { type: "tokens", input_tokens: 100_000, output_tokens: 20_000, total_tokens: 120_000 } });
}

beforeEach(() => {
  panel.voice.requests.length = 0;
  panel.voice.respond = () => {
    throw new Error("the provider should not be called");
  };
});

async function owner(label: string): Promise<{ org: string; cookie: string }> {
  const org = await createOrganization(panel.app, label);
  return { org, cookie: (await createUser(panel.app, org, "owner")).cookie };
}

describe("Recording transcription", () => {
  it("Transcribes each side with the correct speaker, records usage in both ledger and call cost, and calls the provider once", async () => {
    const { org, cookie } = await owner("transcribe both sides");
    const callId = await seed(org);
    openaiAnswers();

    const first = await post(cookie, callId);
    expect(first.status).toBe(200);
    expect(first.data).toEqual({ cached: false, turns: [{ speaker: "user", text: CALLER }, { speaker: "agent", text: AGENT }] });
    expect(panel.voice.requests.map((request) => request.url)).toEqual(["https://api.openai.com/v1/audio/transcriptions", "https://api.openai.com/v1/audio/transcriptions"]);

    const events = await transcripts(org, callId);
    expect(events.map((event) => [event.kind, event.payload.text, event.payload.source, event.payload.model])).toEqual([
      ["transcript_user", CALLER, "stt", "gpt-4o-mini-transcribe"],
      ["transcript_agent", AGENT, "stt", "gpt-4o-mini-transcribe"],
    ]);
    // Use the call end time so retention reaches this text along with the rest of the call.
    expect(events[0]?.at.getTime()).toBe(NOW.getTime() - HOUR_MS + 60_000);

    // Por lado: 100 mil tokens de entrada a US$ 1,25/M (12,5 ¢) e 20 mil de saída a US$ 5/M (10 ¢) = 23 ¢.
    const ledger = await withOrg(panel.app, org, (q) => q.many<{ engine: string; input_tokens: number; output_tokens: number; cost_cents: number }>("select engine, input_tokens, output_tokens, cost_cents from usage_ledger where call_id = $1", [callId]));
    expect(ledger).toEqual([{ engine: "openai-realtime", input_tokens: 200_000, output_tokens: 40_000, cost_cents: 46 }]);
    const cost = await withOrg(panel.app, org, (q) => q.one<{ cost_cents: number }>("select cost_cents from calls where id = $1", [callId]));
    expect(cost?.cost_cents).toBe(46);
    // Regenerate the summary, originally made without utterances, using the new transcript.
    const queued = await withOrg(panel.app, org, (q) => q.many("select 1 from tasks where call_id = $1 and kind = 'summarize_call'", [callId]));
    expect(queued).toHaveLength(1);

    const second = await post(cookie, callId);
    expect(second.data).toEqual({ cached: true, turns: [{ speaker: "user", text: CALLER }, { speaker: "agent", text: AGENT }] });
    expect(panel.voice.requests).toHaveLength(2);
  });

  it("Concurrent requests save one transcript and return the first result to the second request", async () => {
    const { org, cookie } = await owner("transcribe twice at once");
    const callId = await seed(org, { audio: stereoWav({ agent: false }) });
    panel.voice.respond = async () => Response.json({ text: CALLER });
    const results = await Promise.all([post(cookie, callId), post(cookie, callId)]);
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect(results.map((result) => (result.data as { cached: boolean }).cached).sort()).toEqual([false, true]);
    expect((await transcripts(org, callId)).map((event) => event.payload.text)).toEqual([CALLER]);
  });

  it("For Gemini, sends the key in x-goog-api-key instead of URL and skips the silent side", async () => {
    const { org, cookie } = await owner("transcribe gemini");
    const callId = await seed(org, { engine: "gemini-live", audio: stereoWav({ agent: false }) });
    const seen: Array<{ url: string; headers: Headers }> = [];
    panel.voice.respond = async (url, init) => {
      seen.push({ url, headers: new Headers(init.headers) });
      return Response.json({ candidates: [{ content: { parts: [{ text: ` ${CALLER} ` }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 } });
    };

    const result = await post(cookie, callId);
    expect(result.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
    expect(seen[0]?.url).not.toContain("sk-de-teste");
    expect(seen[0]?.headers.get("x-goog-api-key")).toBe("sk-de-teste");
    const body = panel.voice.requests[0]?.body as { contents: Array<{ parts: Array<{ inlineData?: { mimeType: string } }> }> };
    expect(body.contents[0]?.parts[0]?.inlineData?.mimeType).toBe("audio/wav");
    expect((await transcripts(org, callId)).map((event) => [event.kind, event.payload.text, event.payload.source])).toEqual([["transcript_user", CALLER, "stt"]]);
  });

  it("When disabled in the panel, returns 409 without calling the provider", async () => {
    const { org, cookie } = await owner("transcribe disabled");
    const callId = await seed(org, { enabled: false });
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([409, "transcription_disabled"]);
    expect(panel.voice.requests).toHaveLength(0);
  });

  it("only owners and admins can request transcription, and an operator gets 403", async () => {
    const org = await createOrganization(panel.app, "transcribe operator");
    const operator = await createUser(panel.app, org, "operator");
    const callId = await seed(org);
    const result = await post(operator.cookie, callId);
    expect([result.status, result.code]).toEqual([403, "forbidden"]);
    expect(panel.voice.requests).toHaveLength(0);
  });

  it("A call with an existing transcript returns 409", async () => {
    const { org, cookie } = await owner("transcribe has text");
    const callId = await seed(org);
    await withOrg(panel.app, org, (q) => q.exec("insert into call_events (organization_id, call_id, at, kind, payload) values ($1, $2, $3, 'transcript_agent', $4)", [org, callId, NOW, JSON.stringify({ text: "Bom dia." })]));
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([409, "transcription_has_text"]);
    expect(panel.voice.requests).toHaveLength(0);
  });

  it("A retained recording from before the transcription retention window gets no transcript", async () => {
    const { org, cookie } = await owner("transcribe outside retention");
    const callId = await seed(org, { startedAt: new Date(NOW.getTime() - 31 * DAY_MS) });
    await withOrg(panel.app, org, (q) => q.exec("insert into settings (organization_id, key, value) values ($1, 'transcripts.retention_days', '30')", [org]));
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([409, "transcription_outside_retention"]);
    expect(panel.voice.requests).toHaveLength(0);
    expect(await transcripts(org, callId)).toEqual([]);
  });

  it("A call erased at the data subject's request returns 409", async () => {
    const { org, cookie } = await owner("transcribe erased");
    const callId = await seed(org);
    await withOrg(panel.app, org, (q) => q.exec("update calls set erased_at = $2 where id = $1", [callId, NOW]));
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([409, "transcription_call_erased"]);
    expect(panel.voice.requests).toHaveLength(0);
  });

  it("An erasure confirmed while the provider responds prevents saving the transcript and leaves its cost in the ledger", async () => {
    const { org, cookie } = await owner("transcribe erased midway");
    const callId = await seed(org, { audio: stereoWav({ agent: false }) });
    panel.voice.respond = async () => {
      await withOrg(panel.app, org, (q) => q.exec("update calls set erased_at = $2 where id = $1", [callId, NOW]));
      return Response.json({ text: CALLER, usage: { type: "tokens", input_tokens: 100_000, output_tokens: 20_000, total_tokens: 120_000 } });
    };
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([409, "transcription_call_erased"]);
    expect(await transcripts(org, callId)).toEqual([]);
    const ledger = await withOrg(panel.app, org, (q) => q.many<{ cost_cents: number }>("select cost_cents from usage_ledger where call_id = $1", [callId]));
    expect(ledger).toEqual([{ cost_cents: 23 }]);
  });

  it("At the monthly spending cap, returns the reason without calling or charging the provider. Below the cap, transcribes", async () => {
    const teto = (org: string, centavos: number) =>
      withSystem(panel.app, (q) =>
        q.exec("insert into organization_limits (organization_id, monthly_spend_cap_cents) values ($1, $2) on conflict (organization_id) do update set monthly_spend_cap_cents = excluded.monthly_spend_cap_cents", [org, centavos]),
      );
    const cheio = await owner("transcribe spend cap");
    const callId = await seed(cheio.org);
    await teto(cheio.org, 0);
    const result = await post(cheio.cookie, callId);
    expect([result.status, result.code]).toEqual([409, "spend_cap_reached"]);
    expect(panel.voice.requests).toHaveLength(0);
    expect(await transcripts(cheio.org, callId)).toEqual([]);
    expect(await withOrg(panel.app, cheio.org, (q) => q.many("select 1 from usage_ledger where call_id = $1", [callId]))).toEqual([]);

    const folga = await owner("transcribe spend cap room");
    const outraId = await seed(folga.org, { audio: stereoWav({ agent: false }) });
    await teto(folga.org, 1000);
    panel.voice.respond = async () => Response.json({ text: CALLER });
    expect((await post(folga.cookie, outraId)).status).toBe(200);
  });

  it("A call at the agent's cost ceiling is refused without calling the provider", async () => {
    const { org, cookie } = await owner("transcribe ceiling");
    const callId = await seed(org, { costCents: 500, ceilingCents: 500 });
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([409, "transcription_cost_ceiling"]);
    expect(panel.voice.requests).toHaveLength(0);
  });

  it("A recording longer than the provider's per-request limit returns 409 without uploading", async () => {
    const { org, cookie } = await owner("transcribe too long");
    // Gemini aceita cerca de 14,9 MB por lado (20 MB por pedido, em base64): 16 minutos passam do limite.
    const callId = await seed(org, { engine: "gemini-live", audio: stereoWav({ seconds: 16 * 60, caller: false, agent: false }) });
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([409, "transcription_too_long"]);
    expect(panel.voice.requests).toHaveLength(0);
  });

  it("Rejects a recording above the size limit without reading the body", async () => {
    const { org, cookie } = await owner("transcribe too long without reading");
    // 16 minutes at 8 kHz, matching the recorder's dimensions but without valid WAV inside. Reading before
    // measuring would incorrectly produce `transcription_unreadable` (422) rather than the size refusal.
    const callId = await seed(org, { engine: "gemini-live", audio: Buffer.alloc(4 * 8_000 * 16 * 60, 7) });
    reads.length = 0;

    const result = await post(cookie, callId);

    expect([result.status, result.code]).toEqual([409, "transcription_too_long"]);
    expect(reads).not.toContain(recordingPath(panel.deps.recordingsDir, org, callId));
    expect(panel.voice.requests).toHaveLength(0);
  });

  it("Without an engine key, returns a refusal stating what is missing", async () => {
    const { org, cookie } = await owner("transcribe no key");
    const callId = await seed(org, { withKey: false });
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([409, "engine_not_configured"]);
    expect(panel.voice.requests).toHaveLength(0);
  });

  it("Without a recording, returns 404 with a distinct code", async () => {
    const { org, cookie } = await owner("transcribe no audio");
    const callId = await seed(org, { audio: null });
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([404, "transcription_no_recording"]);
  });

  it("Provider rejection becomes 502, with the reason in the timeline and no transcript", async () => {
    const { org, cookie } = await owner("transcribe provider down");
    const callId = await seed(org, { audio: stereoWav({ agent: false }) });
    panel.voice.respond = async () => Response.json({ error: { message: "boom" } }, { status: 500 });
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([502, "transcription_failed"]);
    expect(await transcripts(org, callId)).toEqual([]);

    const events = await withOrg(panel.app, org, (q) =>
      q.many<{ kind: string; at: Date; payload: Record<string, unknown> }>("select kind, at, payload from call_events where call_id = $1 order by id", [callId]),
    );
    expect(events.map((event) => [event.kind, event.payload.reason, event.payload.status, event.payload.engine, event.payload.model])).toEqual([
      ["transcription_failed", "provider_error", 500, "openai-realtime", "gpt-4o-mini-transcribe"],
    ]);
    // Time of the request, when the failure occurred, rather than when the call ended.
    expect(events[0]?.at.getTime()).toBe(NOW.getTime());
  });

  it("A provider failure creates no event for a call erased at the data subject's request", async () => {
    const { org, cookie } = await owner("transcribe provider down erased");
    const callId = await seed(org, { audio: stereoWav({ agent: false }) });
    panel.voice.respond = async () => {
      await withOrg(panel.app, org, (q) => q.exec("update calls set erased_at = $2 where id = $1", [callId, NOW]));
      return Response.json({ error: { message: "boom" } }, { status: 500 });
    };
    const result = await post(cookie, callId);
    expect([result.status, result.code]).toEqual([502, "transcription_failed"]);
    expect(await withOrg(panel.app, org, (q) => q.many("select 1 from call_events where call_id = $1 and kind = 'transcription_failed'", [callId]))).toEqual([]);
  });
});
