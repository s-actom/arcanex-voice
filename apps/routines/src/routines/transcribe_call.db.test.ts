import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_TASK_ATTEMPTS, encryptSecret, recordEvent, withOrg, withSystem } from "@deskvoice/core";
import { AUTO_TRANSCRIPTION_SETTING, TRANSCRIPTION_SETTING, type VoiceEngine } from "@deskvoice/voice-engine";
import type * as VoiceEngineModule from "@deskvoice/voice-engine";
import type * as FsPromises from "node:fs/promises";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCall, createOrganization, depsFor, eventsOf, openTestDbs, t0, task } from "../../test/helpers";
import transcribeCall from "./transcribe_call";

/** Intercepts the provider call to test the routine. The engine is responsible for networking. */
const PROVEDOR = vi.hoisted(() => ({
  id: "falso-transcreve",
  /** Maximum provider request size. A test lowers it so the recording exceeds the limit. */
  maxAudioBytes: 25 * 1024 * 1024,
  transcribe: vi.fn(async (_key: string, input: { seconds: number }) => ({
    ok: true as const,
    text: `fala de ${input.seconds}s`,
    model: "falso-stt",
    usage: { seconds: input.seconds },
    costCents: 1,
  })),
}));

// Uses the same ID as the fake engine. The `vi.mock` factory is hoisted and can read only values
// from `vi.hoisted` .
const MOTOR = PROVEDOR.id;
vi.mock("@deskvoice/voice-engine", async (importOriginal) => {
  const real = await importOriginal<typeof VoiceEngineModule>();
  const engine = {
    id: PROVEDOR.id,
    label: "Falso",
    provider: "falso",
    processingLocation: "neste-servidor",
    pricing: { inputPerMillionCents: 0, outputPerMillionCents: 0 },
    transcription: {
      model: "falso-stt",
      pricing: { inputPerMillionCents: 0, outputPerMillionCents: 0 },
      get maxAudioBytes() {
        return PROVEDOR.maxAudioBytes;
      },
      transcribe: PROVEDOR.transcribe,
    },
  } as unknown as VoiceEngine;
  return {
    ...real,
    loadEngines: async (...args: Parameters<typeof real.loadEngines>) => (await real.loadEngines(...args)).set(PROVEDOR.id, engine),
  };
});

const { app, owner } = openTestDbs();
const secretKey = depsFor(app).secretKey;

afterAll(async () => {
  await app.close();
  await owner.close();
});

// Spies on `readFile` to prove an oversized recording is never loaded.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  return { ...real, readFile: vi.fn(real.readFile) };
});

beforeEach(() => {
  PROVEDOR.transcribe.mockClear();
  PROVEDOR.maxAudioBytes = 25 * 1024 * 1024;
  vi.mocked(readFile).mockClear();
});

/**
 * The recorder produces WAV with stereo PCM16 at 8 kHz, with caller on the left and agent on the
 * right. `splitRecording` rejects any other format.
 */
function wavEstereo(frames: number): Buffer {
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    data.writeInt16LE(1200, i * 4);
    data.writeInt16LE(-1200, i * 4 + 2);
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
  header.writeUInt32LE(8000 * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const comAgente = async (label: string): Promise<{ org: string; callId: string }> => {
  const org = await createOrganization(app, label);
  const agentId = await withSystem(app, async (q) => {
    const row = await q.one<{ id: string }>("insert into agents (organization_id, name, engine) values ($1, 'Recepção', $2) returning id", [org, MOTOR]);
    return row?.id as string;
  });
  const callId = await createCall(app, org, t0);
  await withSystem(app, (q) => q.exec("update calls set agent_id = $2, ended_at = $3 where id = $1", [callId, agentId, t0]));
  return { org, callId };
};

/**
 * Both flags are required: permission to send audio (`calls.transcription_enabled`) and automatic
 * transcription.
 */
const ligarChaves = (org: string, keys = [TRANSCRIPTION_SETTING, AUTO_TRANSCRIPTION_SETTING]): Promise<unknown> =>
  withSystem(app, async (q) => {
    for (const key of keys) await q.exec("insert into settings (organization_id, key, value) values ($1, $2, 'true'::jsonb)", [org, key]);
  });

const ligar = async (org: string, keys?: string[]): Promise<unknown> => {
  await ligarChaves(org, keys);
  return withSystem(app, (q) =>
    q.exec("insert into settings (organization_id, key, value) values ($1, $2, to_jsonb($3::text))", [org, `engine.${MOTOR}.api_key`, encryptSecret("sk-de-teste", secretKey)]),
  );
};

/** Writes the file at the path the routine expects, `<dir>/<org>/<callId>.wav`. */
async function gravar(org: string, callId: string, frames = 8000 * 3): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "transcreve-"));
  await mkdir(path.join(dir, org), { recursive: true });
  await writeFile(path.join(dir, org, `${callId}.wav`), wavEstereo(frames));
  return dir;
}

const rodar = (org: string, callId: string, recordingsDir?: string): Promise<void> =>
  transcribeCall.run(task(org, "transcribe_call", {}, callId), depsFor(app, { recordingsDir, fetch: (async () => new Response("{}")) as unknown as typeof fetch }));

const leuAGravacao = (callId: string): boolean => vi.mocked(readFile).mock.calls.some(([file]) => String(file).endsWith(`${callId}.wav`));

const falas = async (callId: string) =>
  (await eventsOf(app, callId)).filter((event) => event.kind === "transcript_user" || event.kind === "transcript_agent");

const resumos = (org: string, callId: string): Promise<number> =>
  withSystem(app, async (q) => {
    const row = await q.one<{ n: number }>("select count(*)::int as n from tasks where call_id = $1 and kind = 'summarize_call'", [callId]);
    return row?.n ?? 0;
  });

describe("automatic transcription after hang-up", () => {
  it("transcreve os dois lados e deixa o texto na linha do tempo", async () => {
    const { org, callId } = await comAgente("Transcreve");
    await ligar(org);
    const dir = await gravar(org, callId);

    await rodar(org, callId, dir);

    const texto = await falas(callId);
    expect(texto).toHaveLength(2);
    expect(texto.map((event) => event.kind)).toEqual(["transcript_user", "transcript_agent"]);
    expect(texto.every((event) => event.payload.source === "stt")).toBe(true);
    // Uses one provider request per channel, so the provider never receives the entire stereo
    // recording in one request.
    expect(PROVEDOR.transcribe).toHaveBeenCalledTimes(2);
    expect(leuAGravacao(callId)).toBe(true);
    expect(await resumos(org, callId)).toBe(1);
  });

  it("transcribes a voicemail left with the agent disabled, using the key for the agent assigned to the number", async () => {
    const { org, callId } = await comAgente("Recado");
    await withSystem(app, async (q) => {
      await q.exec("update agents set enabled = false where organization_id = $1", [org]);
      await q.exec("update calls set voicemail = true, status = 'completed', end_reason = 'voicemail' where id = $1", [callId]);
    });
    await ligar(org);
    // Voicemail recording layout: agent announcement on one channel before the caller starts
    // speaking.
    const dir = await gravar(org, callId);
    const wav = await readFile(path.join(dir, org, `${callId}.wav`));
    const aviso = 8000 * 1;
    for (let frame = 0; frame < wav.subarray(44).length / 4; frame += 1) {
      if (frame < aviso) wav.writeInt16LE(0, 44 + frame * 4);
      else wav.writeInt16LE(0, 44 + frame * 4 + 2);
    }
    await writeFile(path.join(dir, org, `${callId}.wav`), wav);

    await rodar(org, callId, dir);

    expect((await falas(callId)).map((event) => event.kind)).toEqual(["transcript_user", "transcript_agent"]);
    expect(PROVEDOR.transcribe).toHaveBeenCalledTimes(2);
    expect(await resumos(org, callId)).toBe(1);
  });

  it("with no agent or key for the number, skips the provider and still queues the voicemail summary", async () => {
    const org = await createOrganization(app, "Recado sem agente");
    const callId = await createCall(app, org, t0);
    await withSystem(app, (q) => q.exec("update calls set agent_id = null, voicemail = true, status = 'completed', end_reason = 'voicemail', ended_at = $2 where id = $1", [callId, t0]));
    await ligar(org);
    const dir = await gravar(org, callId);

    await rodar(org, callId, dir);

    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
    expect(await falas(callId)).toHaveLength(0);
    expect(await resumos(org, callId)).toBe(1);
  });

  it("skips the provider when automatic transcription is off by default and still queues the summary", async () => {
    const { org, callId } = await comAgente("Desligada");
    const dir = await gravar(org, callId);

    await rodar(org, callId, dir);

    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
    expect(await falas(callId)).toHaveLength(0);
    // The summary must still run because it notifies the owner and queues the outcome.
    expect(await resumos(org, callId)).toBe(1);
  });

  it("without an engine key, records the reason and incurs no cost", async () => {
    const { org, callId } = await comAgente("Sem chave");
    await ligarChaves(org);
    const dir = await gravar(org, callId);

    await rodar(org, callId, dir);

    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
    const motivo = (await eventsOf(app, callId)).find((event) => event.kind === "transcription_failed");
    expect(motivo?.payload.reason).toBe("no_key");
  });

  it("at the organization's monthly cap, skips loading the recording and calling the provider, gives the reason, and still queues the summary", async () => {
    const { org, callId } = await comAgente("Teto do mês");
    await ligar(org);
    const dir = await gravar(org, callId);
    // The 1-cent cap was spent on another call that month. Uses the same `spendCapReached` check as
    // call entry.
    const outra = await createCall(app, org, t0);
    await withSystem(app, async (q) => {
      await q.exec("insert into organization_limits (organization_id, monthly_spend_cap_cents) values ($1, 1) on conflict (organization_id) do update set monthly_spend_cap_cents = 1", [org]);
      await q.exec("insert into usage_ledger (organization_id, call_id, engine, cost_cents, cost_microcents, at) values ($1, $2, $3, 1, 1000000, $4)", [org, outra, MOTOR, t0]);
    });

    await rodar(org, callId, dir);

    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
    expect(leuAGravacao(callId)).toBe(false);
    const motivo = (await eventsOf(app, callId)).find((event) => event.kind === "transcription_failed");
    expect(motivo?.payload).toEqual({ reason: "spend_cap_reached", engine: MOTOR, capCents: 1 });
    expect(await falas(callId)).toHaveLength(0);
    expect(await resumos(org, callId)).toBe(1);
  });

  it("charges nothing for an already transcribed call", async () => {
    const { org, callId } = await comAgente("Repetida");
    await ligar(org);
    const dir = await gravar(org, callId);
    await withOrg(app, org, (q) => recordEvent(q, callId, "transcript_user", { text: "já estava aqui", source: "stt" }, t0));

    await rodar(org, callId, dir);

    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
    expect(await falas(callId)).toHaveLength(1);
  });

  it("automatic transcription stays off when only on-demand transcription is enabled", async () => {
    const { org, callId } = await comAgente("Só manual");
    await ligar(org, [TRANSCRIPTION_SETTING]);
    const dir = await gravar(org, callId);

    await rodar(org, callId, dir);

    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
    expect(await resumos(org, callId)).toBe(1);
  });

  it("skips automatic transcription when enabled but permission to send audio is absent", async () => {
    const { org, callId } = await comAgente("Só automática");
    await ligar(org, [AUTO_TRANSCRIPTION_SETTING]);
    const dir = await gravar(org, callId);

    await rodar(org, callId, dir);

    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
  });

  it("charges nothing for a call saved with a real-time transcript and no source", async () => {
    const { org, callId } = await comAgente("Tempo real");
    await ligar(org);
    const dir = await gravar(org, callId);
    // The voice session stores only speech text during the call, without `source` .
    await withOrg(app, org, async (q) => {
      await recordEvent(q, callId, "transcript_agent", { text: "Olá, em que posso ajudar?" }, t0);
      await recordEvent(q, callId, "transcript_user", { text: "Quero remarcar." }, t0);
    });

    await rodar(org, callId, dir);

    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
    expect(await falas(callId)).toHaveLength(2);
    expect(await resumos(org, callId)).toBe(1);
  });

  it("empty utterances do not count as a transcript, so the call is transcribed", async () => {
    const { org, callId } = await comAgente("Fala vazia");
    await ligar(org);
    const dir = await gravar(org, callId);
    await withOrg(app, org, (q) => recordEvent(q, callId, "transcript_user", { text: "" }, t0));

    await rodar(org, callId, dir);

    expect(PROVEDOR.transcribe).toHaveBeenCalledTimes(2);
  });

  it("skips reading a recording larger than the provider's request limit and records the reason in the timeline", async () => {
    const { org, callId } = await comAgente("Longa demais");
    await ligar(org);
    // Three seconds is 96,044 bytes per file and 48,044 per channel. The request limit is lower.
    const dir = await gravar(org, callId);
    PROVEDOR.maxAudioBytes = 48_000;

    await rodar(org, callId, dir);

    expect(leuAGravacao(callId)).toBe(false);
    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
    const motivo = (await eventsOf(app, callId)).find((event) => event.kind === "transcription_failed");
    expect(motivo?.payload.reason).toBe("transcription_too_long");
    expect(await resumos(org, callId)).toBe(1);
  });

  it("a missing recording on disk is not an error and does not stop the summary", async () => {
    const { org, callId } = await comAgente("Sem gravação");
    await ligar(org);

    await rodar(org, callId, await mkdtemp(path.join(tmpdir(), "vazio-")));

    expect(PROVEDOR.transcribe).not.toHaveBeenCalled();
    expect((await eventsOf(app, callId)).some((event) => event.kind === "transcription_failed")).toBe(false);
    expect(await resumos(org, callId)).toBe(1);
  });

  it("after the final failed attempt, queues the summary and notifies the owner even without a transcript", async () => {
    const { org, callId } = await comAgente("Esgotou");
    await ligar(org);
    const dir = await gravar(org, callId);
    const deps = depsFor(app, { recordingsDir: dir, fetch: (async () => new Response("{}")) as unknown as typeof fetch });
    PROVEDOR.transcribe.mockRejectedValueOnce(new Error("rede caiu")).mockRejectedValueOnce(new Error("rede caiu"));

    // Before the final attempt the queue retries, and the summary waits for text from a successful
    // retry.
    await expect(transcribeCall.run({ ...task(org, "transcribe_call", {}, callId), attempts: MAX_TASK_ATTEMPTS - 1 }, deps)).rejects.toThrow("rede caiu");
    expect(await resumos(org, callId)).toBe(0);

    // On the last attempt the failure still reaches the queue, but the summary is queued anyway.
    await expect(transcribeCall.run({ ...task(org, "transcribe_call", {}, callId), attempts: MAX_TASK_ATTEMPTS }, deps)).rejects.toThrow("rede caiu");
    expect(await resumos(org, callId)).toBe(1);
    expect(await falas(callId)).toHaveLength(0);
  });
});
