// Browser call using the pipeline (slice 5b-2, docs/specs/2026-11-17-motor-de-voz-em-pipeline.md, and
// decision 0008). The agent with `agents.pipeline` starts through the same path as phone calls, sharing
// opening, cap, per-component ledger, and refusal. A real WebSocket client represents the panel. Use
// directory-discovered simulated transcription and voice, and a real OpenAI brain with `fetch` on a fake
// server. Register the pipeline engine as the directory engine is registered.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encryptSecret, withSystem } from "@deskvoice/core";
import { loadTools } from "@deskvoice/tools";
import { createSimulatedEngine, type VoiceEngine } from "@deskvoice/voice-engine";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { putSetting } from "../../../packages/tools/test/helpers";
import { createPipelineEngine } from "../../../packages/voice-engine/src/engines/pipeline";
import { FixedSpeechCache } from "../../../packages/voice-engine/src/synthesis";
import { brainKeySetting, brainModelsSetting, startCallSession, synthesizerKeySetting } from "./call-session";
import { startVoiceServer, type VoiceServer } from "./server";
import { callOf, createAgent, createCall, createOrganization, eventsOf, fakeAri, fakeClock, kindsOf, manualTransport, secretKey, sessionHarness, testSchedule, type AgentOptions } from "./testing/db";
import { startFakeBrain, text, usage, type FakeBrain } from "./testing/fake-brain";
import { waitFor } from "./testing/helpers";
import { recordingNoticeOf } from "./session-config";

const PORTUGUESE_RECORDING_NOTICE = recordingNoticeOf(undefined, "pt-BR");

const { app, owner } = openTestDbs();
const USER = "0c000000-0000-4000-8000-0000000000bb";
const TOKEN = "token-interno-de-teste";
let scratch: string;
let server: VoiceServer | undefined;
let fakeBrain: FakeBrain | undefined;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "deskvoice-web-pipeline-"));
});
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await server?.close();
  server = undefined;
  await fakeBrain?.stop();
  fakeBrain = undefined;
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
  await app.close();
  await owner.close();
});

const MODEL = "gpt-5-nano";
/** At 100 cents per million input tokens, one million tokens exceeds any small cap. */
const BRAIN_PRICE = { centsPerMillionInputTokens: 100, centsPerMillionOutputTokens: 400, source: "teste", checkedOn: "2026-11-24" };
/** Directory components: simulated transcription and voice and the OpenAI brain. */
const PIPELINE = { transcriber: "simulated", brain: "openai", model: MODEL, synthesizer: "simulated", voiceId: "simulated" };
/** Demo script for the directory's simulated transcriber emits its final transcript after 1 seconds of audio. */
const CALLER_SAYS = "(fala de quem ligou)";
/** The same cap goodbye as an incoming phone call. */
const FAREWELL_COST_CEILING = "Preciso encerrar esta ligação agora. Se ainda precisar de algo, é só ligar de novo. Obrigado.";

interface Pieces {
  pipeline?: unknown;
  brainKey?: boolean;
  price?: boolean;
  /** Save the ElevenLabs key so the external voice does not refuse for a missing key before reaching the consent check. */
  elevenLabsKey?: boolean;
  /**
   * Voice in test mode accepts simulated components by default. When disabled, as for an installed server, a
   * manually saved simulated component causes refusal (slice 5c).
   */
  simulatedPieces?: boolean;
}

/** Organization, agent, component choices, and settings as the panel saves them. */
async function organizationWith(label: string, agent: AgentOptions, pieces: Pieces): Promise<{ organizationId: string; agentId: string }> {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, agent);
  await withSystem(app, (q) => q.exec("update agents set pipeline = $2 where id = $1", [agentId, JSON.stringify(pieces.pipeline ?? PIPELINE)]));
  if (pieces.brainKey !== false) await putSetting(app, organizationId, brainKeySetting("openai"), encryptSecret("chave-inventada-do-cerebro", secretKey));
  await putSetting(app, organizationId, brainModelsSetting("openai"), { fetchedAt: "2026-11-24", models: [{ id: MODEL, label: MODEL, ...(pieces.price !== false && { price: BRAIN_PRICE }) }] }, false);
  if (pieces.elevenLabsKey) await putSetting(app, organizationId, synthesizerKeySetting("elevenlabs"), encryptSecret("chave-inventada-da-voz", secretKey));
  return { organizationId, agentId };
}

/** Use the directory pipeline engine with brain `fetch` on the fake server, alongside the scripted engine. */
const enginesWith = (brain: FakeBrain): Map<string, VoiceEngine> =>
  new Map<string, VoiceEngine>([
    ["pipeline", createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: new FixedSpeechCache() })],
    ["simulated", createSimulatedEngine()],
  ]);

interface Scene {
  organizationId: string;
  agentId: string;
  brain: FakeBrain;
  timers: ReturnType<typeof testSchedule>;
  post(): Promise<{ status: number; body: Record<string, string> }>;
  /** Voice accepts simulated components, including for the comparison phone call. */
  simulatedPieces: boolean;
}

async function scene(label: string, agent: AgentOptions, pieces: Pieces = {}): Promise<Scene> {
  const { organizationId, agentId } = await organizationWith(label, agent, pieces);
  fakeBrain = await startFakeBrain();
  const brain = fakeBrain;
  const timers = testSchedule();
  const ari = fakeAri();
  ari.failing = true; // browser calls run without Asterisk
  server = await startVoiceServer({
    db: app,
    clock: fakeClock(),
    engines: enginesWith(brain),
    tools: await loadTools(),
    ari,
    secretKey,
    audioSocketPort: 0,
    internalPort: 0,
    webPort: 0,
    internalToken: TOKEN,
    trunksFile: path.join(scratch, `${organizationId}.conf`),
    publicIp: null,
    host: "127.0.0.1",
    schedule: timers.schedule,
    resolveName: async () => ["192.0.2.53"],
    now: timers.now,
    ...(pieces.simulatedPieces !== false && { simulatedPieces: true }),
  });
  const internalPort = server.internalPort;
  const post: Scene["post"] = async () => {
    const response = await fetch(`http://127.0.0.1:${internalPort}/calls/web`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": TOKEN },
      body: JSON.stringify({ organizationId, agentId, userId: USER }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, string> };
  };
  return { organizationId, agentId, brain, timers, post, simulatedPieces: pieces.simulatedPieces !== false };
}

interface Browser {
  audioBytes: number;
  messages: Array<Record<string, string>>;
  closed: number | undefined;
  speak(ms: number): void;
  hangUp(): void;
}

/** O lado da tela: um cliente WebSocket de verdade. */
function browser(token: string): Browser {
  const socket = new WebSocket(`ws://127.0.0.1:${server?.webPort}/voice-ws?token=${encodeURIComponent(token)}`, { headers: { origin: "https://painel.exemplo.test" } });
  sockets.push(socket);
  const client: Browser = {
    audioBytes: 0,
    messages: [],
    closed: undefined,
    speak(ms) {
      for (let sent = 0; sent < ms; sent += 20) socket.send(Buffer.alloc(320), { binary: true });
    },
    hangUp() {
      socket.send(JSON.stringify({ type: "hangup" }));
    },
  };
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) client.audioBytes += data.length;
    else client.messages.push(JSON.parse(data.toString()) as Record<string, string>);
  });
  socket.on("error", () => undefined);
  socket.on("close", (code) => {
    client.closed = code;
  });
  return client;
}

async function call(made: Scene): Promise<{ callId: string; client: Browser }> {
  const { status, body } = await made.post();
  expect(status).toBe(200);
  const callId = body.callId ?? "";
  const client = browser(body.token ?? "");
  await waitFor(() => client.messages[0], "the ready message");
  expect(client.messages[0]).toEqual({ type: "ready", callId });
  return { callId, client };
}

const endedMessage = (client: Browser) => waitFor(() => client.messages.find((message) => message.type === "ended"), "the ended message");
const piecesLedger = (callId: string) =>
  withSystem(app, (q) => q.many<{ engine: string; model: string | null; input_tokens: number; output_tokens: number }>("select engine, model, input_tokens, output_tokens from usage_ledger where call_id = $1 order by engine", [callId]));

/** Equivalent phone call with manual transport in an ordinary call for the same organization. */
async function phoneRefusal(made: Scene): Promise<unknown> {
  const harness = await sessionHarness(app, [...enginesWith(made.brain).values()]);
  if (made.simulatedPieces) harness.deps.simulatedPieces = true;
  try {
    const callId = await createCall(app, made.organizationId, made.agentId, harness.clock.now());
    await startCallSession(harness.deps, { organizationId: made.organizationId, callId, agentId: made.agentId, transport: manualTransport() }).done;
    return (await eventsOf(app, callId)).find((event) => event.kind === "call_refused")?.payload;
  } finally {
    await harness.approvals.close();
  }
}

describe("browser call with the pipeline engine", { timeout: 120_000 }, () => {
  it("pipeline plays the greeting, runs a brain turn, ends, and reports one ledger entry per component without using the agent's `engine`", async () => {
    // Saved `engine` is the simulated engine, which a browser call rejects by itself. With the pipeline
    // column set, it is unused.
    const made = await scene("web-pipeline", { engine: "simulated", greeting: "Bom dia." });
    made.brain.reply([text("Claro, posso ajudar."), usage(120, 12)]);
    const { callId, client } = await call(made);
    expect(await callOf(app, callId)).toMatchObject({ channel: "web", engine: "pipeline" });

    // The greeting arrives as audio. Then the person speaks and transcription closes the segment after 1
    // seconds.
    await waitFor(() => client.audioBytes > 0, "the greeting");
    client.speak(1_200);
    await waitFor(() => made.brain.requests.length === 1, "the brain request");
    await waitFor(async () => (await kindsOf(app, callId)).includes("pipeline_turn_latency"), "the turn to be answered");
    // The panel hangs up by closing the socket and the call records hang-up.
    client.hangUp();
    await waitFor(async () => (await kindsOf(app, callId)).includes("call_ended"), "the call to end");
    await waitFor(() => client.closed !== undefined, "the socket to close");

    // The pipeline spoke. The brain received caller transcription and its reply became agent speech.
    const lastUser = made.brain.requests[0]?.messages.filter((message) => message.role === "user").at(-1);
    expect(JSON.stringify(lastUser)).toContain(CALLER_SAYS);
    const events = await eventsOf(app, callId);
    expect(events.find((event) => event.kind === "call_answered")?.payload).toMatchObject({ engine: "pipeline" });
    expect(events.filter((event) => event.kind === "transcript_user").map((event) => event.payload)).toContainEqual(expect.objectContaining({ text: CALLER_SAYS }));
    expect(events.filter((event) => event.kind === "transcript_agent").map((event) => (event.payload as { text: string }).text)).toEqual([`${PORTUGUESE_RECORDING_NOTICE} Bom dia.`, "Claro, posso ajudar."]);
    expect(events.find((event) => event.kind === "call_started")?.payload).toMatchObject({ channel: "web", userId: USER });
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "caller_hangup", engine: "pipeline", channel: "web" });

    // One ledger row per component, including the brain model and its measured tokens.
    const ledger = await piecesLedger(callId);
    expect(new Set(ledger.map((row) => row.engine))).toEqual(new Set(["transcriber:simulated", "brain:openai", "synthesizer:simulated"]));
    expect(ledger.filter((row) => row.engine === "brain:openai").map((row) => [row.model, row.input_tokens, row.output_tokens])).toEqual([[MODEL, 120, 12]]);
  });

  it("applies the phone-call refusal rules: missing key, missing price, or no 9.1 confirmation prevents component opening and brain requests", async () => {
    const cases: Array<[string, Pieces, Record<string, unknown>]> = [
      ["sem chave do cérebro", { brainKey: false }, { reason: "engine_not_configured", engine: "pipeline", piece: "brain", pieceId: "openai", detail: "rejected" }],
      ["modelo sem preço", { price: false }, { reason: "pipeline_piece_unpriced", engine: "pipeline", piece: "brain", pieceId: "openai", model: MODEL }],
      [
        "a voz de fora sem a confirmação da 9.1",
        { pipeline: { ...PIPELINE, synthesizer: "elevenlabs", voiceId: "voz-qualquer" }, elevenLabsKey: true },
        { reason: "pipeline_piece_unconfirmed", engine: "pipeline", piece: "synthesizer", pieceId: "elevenlabs" },
      ],
      // On an installed-server voice process, manually save simulated components in the database. Expect the
      // same refusal as the panel's 422 (`pipeline_piece_test_only`) for the first component before reading
      // keys or opening anything (slice 5c).
      ["a peça simulada fora da configuração de teste", { simulatedPieces: false }, { reason: "pipeline_piece_test_only", engine: "pipeline", piece: "transcriber", pieceId: "simulated" }],
    ];
    for (const [label, pieces, refusal] of cases) {
      const made = await scene(`web-pipeline-refused ${label}`, { engine: "gemini-live", greeting: "Bom dia." }, pieces);
      const { callId, client } = await call(made);
      expect(await endedMessage(client), label).toEqual({ type: "ended", status: "refused", reason: refusal.reason });
      const events = await eventsOf(app, callId);
      expect(events.find((event) => event.kind === "call_refused")?.payload, label).toEqual(refusal);
      expect(events.map((event) => event.kind), label).not.toContain("call_answered");
      expect(await callOf(app, callId), label).toMatchObject({ status: "refused", end_reason: refusal.reason, engine: "pipeline", channel: "web" });
      // The same agent receives the same refusal codes by phone.
      expect(await phoneRefusal(made), label).toEqual(refusal);
      expect(made.brain.requests, label).toHaveLength(0);
      await server?.close();
      server = undefined;
      await made.brain.stop();
      fakeBrain = undefined;
    }
  });

  it("a response exceeding the cap plays the prepared farewell and ends the call for that reason", async () => {
    // The first brain reply uses a million tokens at 100 per million and exceeds the 50-cent cap.
    const made = await scene("web-pipeline-ceiling", { engine: "gemini-live", greeting: "Bom dia.", costCeilingCents: 50 });
    made.brain.reply([text("Vou ver isso para você."), usage(1_000_000, 10)]);
    const { callId, client } = await call(made);
    await waitFor(() => client.audioBytes > 0, "the greeting");
    client.speak(1_200);
    await waitFor(async () => (await kindsOf(app, callId)).includes("cost_ceiling_reached"), "the cost ceiling");
    // Play the cap goodbye that was prepared at startup and use the same deadline as a phone call.
    await waitFor(async () => (await eventsOf(app, callId)).some((event) => event.kind === "transcript_agent" && event.payload.text === FAREWELL_COST_CEILING), "the farewell");
    made.timers.fire(6000);
    expect(await endedMessage(client)).toEqual({ type: "ended", status: "completed", reason: "cost_ceiling" });
    expect(made.brain.requests).toHaveLength(1);
    const call_ = await callOf(app, callId);
    expect(call_).toMatchObject({ status: "completed", end_reason: "cost_ceiling", engine: "pipeline" });
    expect(Number(call_.cost_cents)).toBeGreaterThanOrEqual(50);
    expect((await piecesLedger(callId)).filter((row) => row.engine === "brain:openai").map((row) => row.input_tokens)).toEqual([1_000_000]);
  });
  it("skips a brain request whose worst-case cost exceeds remaining budget and plays the prepared farewell (3b-2, B2 in DESA-443)", async () => {
    // The cap is 1 cent and current spend is zero because simulated components are free. The worst-case
    // request (input plus 4 096 output tokens at 400 per million, totaling 1,6 cents) exceeds the remaining
    // budget.
    const made = await scene("web-pipeline-worst-case", { engine: "gemini-live", greeting: "Bom dia.", costCeilingCents: 1 });
    made.brain.reply([text("Esta resposta não pode sair."), usage(10, 10)]);
    const { callId, client } = await call(made);
    await waitFor(() => client.audioBytes > 0, "the greeting");
    client.speak(1_200);
    await waitFor(async () => (await kindsOf(app, callId)).includes("cost_ceiling_reached"), "the cost ceiling");
    const reached = (await eventsOf(app, callId)).find((event) => event.kind === "cost_ceiling_reached")?.payload;
    expect(reached).toMatchObject({ ceilingCents: 1, brainWorstCase: true });
    expect(Number((reached as { brainWorstCaseMicrocents?: number }).brainWorstCaseMicrocents)).toBeGreaterThan(4096 * 400);
    await waitFor(async () => (await eventsOf(app, callId)).some((event) => event.kind === "transcript_agent" && event.payload.text === FAREWELL_COST_CEILING), "the farewell");
    made.timers.fire(6000);
    expect(await endedMessage(client)).toEqual({ type: "ended", status: "completed", reason: "cost_ceiling" });
    // The request never went out: no `fetch` to the brain and no brain ledger row.
    expect(made.brain.fetched()).toBe(0);
    expect(made.brain.requests).toHaveLength(0);
    expect((await piecesLedger(callId)).filter((row) => row.engine === "brain:openai")).toEqual([]);
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "cost_ceiling", engine: "pipeline", channel: "web" });
  });
});
