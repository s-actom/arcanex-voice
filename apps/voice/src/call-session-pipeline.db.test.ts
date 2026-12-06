// Pipeline engine in a call (R5, slice 3b-1, docs/specs/2026-11-17-motor-de-voz-em-pipeline.md). A null
// `agents.pipeline` uses the usual call path. When populated, assemble three discovered components (injected
// here) and write each component's priced ledger entry. Hitting the cap plays a prepared goodbye without new
// synthesis. Component failures reach the panel only as codes.
import { encryptSecret, withSystem, type Clock } from "@deskvoice/core";
import { synthesizerConsentSetting, transcriberConsentSetting, type PipelineEngine, type Brain, type PipelineTurnLatency, type SimulatedScript, type SpeechSynthesizer, type StreamingTranscriber } from "@deskvoice/voice-engine";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { notificationsOf, putSetting } from "../../../packages/tools/test/helpers";
import openai from "../../../packages/voice-engine/src/brains/openai";
import { createPipelineEngine, PIPELINE_FAILURE_SPEECH, PIPELINE_TRANSFER_SPEECH } from "../../../packages/voice-engine/src/engines/pipeline";
import { FixedSpeechCache, speechUsageOf } from "../../../packages/voice-engine/src/synthesis";
import { createSimulatedSynthesizer, toneFor } from "../../../packages/voice-engine/src/synthesizers/simulated";
import { createSimulatedTranscriber, type SimulatedTranscription, type SimulatedTranscriptScript } from "../../../packages/voice-engine/src/transcribers/simulated";
import { brainKeySetting, brainModelsSetting, FAREWELL, startCallSession, synthesizerKeySetting, type CallSession } from "./call-session";
import { IDLE_ASK, IDLE_ASK_AGAIN, IDLE_FAREWELL, IDLE_FIRST_MS } from "./caller-idle";
import { AFTER_CLOSE_MS, AFTER_WORDS_MS, ASK_TO_REPEAT } from "./silence-guard";
import type { TransferOptions, TransferOutcome } from "./transport";
import { callOf, createAgent, createCall, createOrganization, eventsOf, kindsOf, ledgerOf, manualTransport, pricedSimulatedEngine, secretKey, sessionHarness, type AgentOptions, type ManualTransport, type SessionHarness } from "./testing/db";
import { startFakeBrain, text, tool, usage } from "./testing/fake-brain";
import { waitFor } from "./testing/helpers";
import { failureTone } from "./transport";

const { app, owner } = openTestDbs();
let harness: SessionHarness | undefined;
let fakeBrain: Awaited<ReturnType<typeof startFakeBrain>> | undefined;

afterEach(async () => {
  await harness?.approvals.close();
  harness = undefined;
  await fakeBrain?.stop();
  fakeBrain = undefined;
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

// Simulated components with pricing

const MODEL = "gpt-5-nano";
/** 100 cents per million: one million input tokens costs one dollar. */
const BRAIN_PRICE = { centsPerMillionInputTokens: 100, centsPerMillionOutputTokens: 400, source: "teste", checkedOn: "2026-11-24" };
const VOICE_PRICE = { centsPerThousandCharacters: 30, checkedOn: "2026-11-24", source: "teste" };
const PIPELINE = { transcriber: "simulated", brain: "openai", model: MODEL, synthesizer: "simulated", voiceId: "simulated" };

/** The simulated voice has pricing and counts each `speak`. Playing the prepared goodbye must not start new synthesis. */
function pricedVoice(options: { failAfter?: number; schedule?: (task: () => void) => void } = {}) {
  const base = createSimulatedSynthesizer(options.schedule);
  let speaks = 0;
  /** Ligado por `breakNow`: daqui em diante, toda fala nova cai ao abrir. */
  let broken = false;
  /** Text sent to each utterance and active utterances that have neither finished nor been canceled. */
  const texts: string[] = [];
  const live = new Set<number>();
  const synthesizer: SpeechSynthesizer = {
    ...base,
    pricing: VOICE_PRICE,
    pricingOf: () => VOICE_PRICE,
    async speak(config, apiKey, connect) {
      speaks += 1;
      if (broken || (options.failAfter !== undefined && speaks > options.failAfter)) {
        const { SynthesizerOpenError } = await import("@deskvoice/voice-engine");
        throw new SynthesizerOpenError("no_credit", "elevenlabs: quota_exceeded (texto do provedor)");
      }
      const speech = await base.speak(config, apiKey, connect);
      const n = speaks;
      live.add(n);
      speech.on("done", () => live.delete(n));
      return {
        ...speech,
        on: (event, handler) =>
          event === "usage"
            ? speech.on("usage", (spent) => (handler as (value: typeof spent) => void)(speechUsageOf(VOICE_PRICE, spent.characters)))
            : speech.on(event, handler),
        push: (value, opts) => {
          texts.push(value);
          speech.push(value, opts);
        },
        end: () => speech.end(),
        cancel: () => {
          live.delete(n);
          speech.cancel();
        },
      };
    },
  };
  return { synthesizer, speaks: () => speaks, texts, live: () => live.size, breakNow: () => void (broken = true) };
}

function pricedTranscriber(script: SimulatedTranscriptScript, options: { refuse?: "no_credit" } = {}) {
  const sessions: SimulatedTranscription[] = [];
  const base = createSimulatedTranscriber({ script, ...options, onSession: (session) => sessions.push(session) });
  const transcriber: StreamingTranscriber = { ...base, pricing: { centsPerMinute: 60, checkedOn: "2026-11-24", source: "teste" } };
  return { transcriber, sessions };
}

interface Scene {
  organizationId: string;
  agentId: string;
  callId: string;
  transport: ManualTransport;
  harness: SessionHarness;
  start(): CallSession;
}

async function scene(
  label: string,
  agent: AgentOptions,
  options: { pipeline?: unknown; transcriber?: StreamingTranscriber; synthesizer?: SpeechSynthesizer; brain?: Brain; brainKey?: boolean; price?: boolean; pieces?: boolean; transport?: ManualTransport; simulatedPieces?: boolean } = {},
): Promise<Scene> {
  const organizationId = await createOrganization(app, label);
  const agentId = await createAgent(app, organizationId, agent);
  if (options.pipeline !== undefined) await withSystem(app, (q) => q.exec("update agents set pipeline = $2 where id = $1", [agentId, JSON.stringify(options.pipeline)]));
  if (options.brainKey !== false) await putSetting(app, organizationId, brainKeySetting("openai"), encryptSecret("chave-inventada-do-cerebro", secretKey));
  await putSetting(app, organizationId, brainModelsSetting("openai"), { fetchedAt: "2026-11-24", models: [{ id: MODEL, label: MODEL, ...(options.price !== false && { price: BRAIN_PRICE }) }] }, false);
  await harness?.approvals.close();
  const made = await sessionHarness(app, [pricedSimulatedEngine(60)]);
  harness = made;
  if (options.pieces !== false) {
    fakeBrain ??= await startFakeBrain();
    // These components are named `simulated` and open only with the test option enabled (slice 5c).
    if (options.simulatedPieces !== false) made.deps.simulatedPieces = true;
    const transcriber = options.transcriber ?? pricedTranscriber([]).transcriber;
    made.deps.transcribers = new Map([[transcriber.id, transcriber]]);
    made.deps.brains = new Map([["openai", options.brain ?? openai]]);
    made.deps.synthesizers = new Map([["simulated", options.synthesizer ?? pricedVoice().synthesizer]]);
    made.deps.pipelineEngine = createPipelineEngine({ fetch: fakeBrain.fetch, fixedSpeechCache: new FixedSpeechCache() });
  }
  const callId = await createCall(app, organizationId, agentId, made.clock.now());
  const transport = options.transport ?? manualTransport();
  return { organizationId, agentId, callId, transport, harness: made, start: () => startCallSession(made.deps, { organizationId, callId, agentId, transport }) };
}

const answered = async (callId: string): Promise<void> => void (await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered"));
const piecesLedger = (callId: string) =>
  withSystem(app, (q) =>
    q.many<{ engine: string; model: string | null; cost_microcents: string; cost_estimated: boolean; cost_measured: boolean; input_tokens: number; output_tokens: number }>(
      "select engine, model, cost_microcents, cost_estimated, cost_measured, input_tokens, output_tokens from usage_ledger where call_id = $1 order by engine, input_tokens",
      [callId],
    ),
  );

describe("uses the usual call path with a null agents.pipeline", { timeout: 120_000 }, () => {
  const script: SimulatedScript = [{ expectUserAudio: 200, text: "Quero marcar uma consulta." }, { say: "Claro, para quando?" }, { end: true }];

  async function run(label: string, pieces: boolean) {
    const made = await scene(label, { script, greeting: "Bom dia." }, { pieces });
    let opens = 0;
    if (made.harness.deps.pipelineEngine) {
      const engine = made.harness.deps.pipelineEngine;
      made.harness.deps.pipelineEngine = { ...engine, connect: (...args) => (opens++, engine.connect(...args)) };
    }
    const session = made.start();
    await answered(made.callId);
    made.transport.callerAudio(200);
    const outcome = await session.done;
    const events = (await eventsOf(app, made.callId)).map(({ kind, payload }) => ({ kind, payload: kind === "call_started" ? { ...payload, agentId: "<agent>" } : kind === "task_queued" ? { ...payload, taskId: "<task>" } : payload }));
    const call = { ...(await callOf(app, made.callId)), agent_id: "<agent>" };
    const logs = made.harness.logs.map(({ fields, ...entry }) => ({ ...entry, fields: { ...fields, callId: "<call>" } }));
    return { outcome, events, ledger: (await ledgerOf(app, made.callId)).map((row) => ({ ...row, agent_id: "<agent>" })), call, sentBytes: made.transport.sentBytes, logs, opens };
  }

  it("installed components with a null column still produce the same events, ledger, speech, and logs without opening a pipeline", async () => {
    const before = await run("pipeline-off-none", false);
    const after = await run("pipeline-off-installed", true);
    expect(after.opens).toBe(0);
    expect(after.outcome).toEqual(before.outcome);
    expect(after.events).toEqual(before.events);
    expect(after.ledger).toEqual(before.ledger);
    expect(after.call).toEqual(before.call);
    expect(after.sentBytes).toBe(before.sentBytes);
    expect(after.logs).toEqual(before.logs);
    expect(before.ledger.map((row) => row.engine)).toEqual(["simulated"]);
    expect(after.events.find((event) => event.kind === "call_answered")?.payload).toEqual({ engine: "simulated" });
    // No new 3c-1 events, including pipeline turn latency and the opening note.
    expect(after.events.some((event) => event.kind === "pipeline_turn_latency")).toBe(false);
  });
});

describe("with agents.pipeline populated", { timeout: 120_000 }, () => {
  it("handles a mid-call tool, records one priced entry per component, and plays the prepared farewell at the cap without new synthesis", async () => {
    const voice = pricedVoice();
    const ear = pricedTranscriber([
      { afterAudioMs: 100, text: "Quero deixar um recado", final: false },
      { afterAudioMs: 200, text: "Quero deixar um recado para o doutor.", final: true },
    ]);
    // The cap is 50 cents. The second brain response at 100 per million tokens exceeds it.
    const made = await scene("pipeline-accept", { engine: "openai-realtime", greeting: "Bom dia.", tools: ["create_task"], costCeilingCents: 50 }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    fakeBrain?.reply(
      [text("Vou anotar. "), tool("call_1", "create_task", JSON.stringify({ title: "Recado para o doutor", details: "Quem ligou quer falar com o doutor." })), usage(200, 30)],
      [text("Pronto, ficou anotado."), usage(1_000_000, 10)],
    );
    const session = made.start();
    await answered(made.callId);
    // Prepare the failure and cap goodbye messages on open. Without a transfer target, omit the message
    // promising a transfer.
    const fixedSpeaks = 2;
    await waitFor(() => voice.speaks() >= fixedSpeaks + 1, "the greeting to open");
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(200);
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("cost_ceiling_reached"), "the cost ceiling");
    const speaksAtCeiling = voice.speaks();
    await waitFor(async () => (await eventsOf(app, made.callId)).some((event) => event.kind === "transcript_agent" && event.payload.text === "Preciso encerrar esta ligação agora. Se ainda precisar de algo, é só ligar de novo. Obrigado."), "the farewell");
    made.harness.timers.fire(6000);
    const outcome = await session.done;
    expect(outcome).toMatchObject({ status: "completed", endReason: "cost_ceiling" });
    // Play the prepared goodbye without opening another utterance after the cap.
    expect(voice.speaks()).toBe(speaksAtCeiling);
    expect(fakeBrain?.requests).toHaveLength(2);

    const kinds = await kindsOf(app, made.callId);
    expect(kinds).toContain("tool_called");
    expect(kinds).toContain("tool_result");
    expect(kinds).not.toContain("engine_failed");
    const answeredEvent = (await eventsOf(app, made.callId)).find((event) => event.kind === "call_answered");
    // The opening note (3c-1). The fake clock did not advance and no utterance came from cache.
    expect(answeredEvent?.payload).toEqual({ engine: "pipeline", opening: { transcriberMs: 0, fixedSpeechMs: 0, keyCheckMs: null, fixedSpeech: 2, fromCache: 0, totalMs: 0 } });
    expect((await callOf(app, made.callId)).engine).toBe("pipeline");

    const ledger = await piecesLedger(made.callId);
    const engines = new Set(ledger.map((row) => row.engine));
    expect(engines).toEqual(new Set(["transcriber:simulated", "brain:openai", "synthesizer:simulated"]));
    // Each component uses its measured price. Every row has a cost greater than zero.
    for (const engine of engines) expect(ledger.filter((row) => row.engine === engine).reduce((sum, row) => sum + Number(row.cost_microcents), 0)).toBeGreaterThan(0);
    expect(ledger.every((row) => row.cost_measured)).toBe(true);
    expect(ledger.filter((row) => row.engine === "brain:openai").map((row) => [row.model, row.input_tokens, row.output_tokens, row.cost_estimated])).toEqual([
      [MODEL, 200, 30, false],
      [MODEL, 1_000_000, 10, false],
    ]);
    expect(ledger.filter((row) => row.engine === "synthesizer:simulated").every((row) => row.cost_estimated && row.model === "simulated")).toBe(true);
    // Call cost equals the ledger total and exceeds the cap.
    const total = ledger.reduce((sum, row) => sum + Number(row.cost_microcents), 0);
    expect(outcome.costCents).toBe(Math.round(total / 1_000_000));
    expect(outcome.costCents).toBeGreaterThanOrEqual(50);
  });

  it("when a component refuses to open, records call_refused with the component and code and keeps the cost of the prepared phrases in the ledger", async () => {
    const voice = pricedVoice();
    const ear = pricedTranscriber([], { refuse: "no_credit" });
    const made = await scene("pipeline-refused", { engine: "openai-realtime" }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    const outcome = await made.start().done;
    expect(outcome).toMatchObject({ status: "refused", endReason: "engine_refused" });
    const events = await eventsOf(app, made.callId);
    expect(events.find((event) => event.kind === "call_refused")?.payload).toEqual({ reason: "engine_refused", engine: "pipeline", piece: "transcriber", pieceId: "simulated", detail: "no_credit" });
    // Provider text stays in the logs and never reaches the timeline or panel notification.
    expect(JSON.stringify(events)).not.toContain("refused to open (no_credit)");
    expect(JSON.stringify(events)).not.toContain("simulated transcriber");
    const ledger = await piecesLedger(made.callId);
    expect(ledger.map((row) => row.engine)).toEqual(["synthesizer:simulated"]);
    expect(Number(ledger[0]?.cost_microcents)).toBeGreaterThan(0);
    expect(made.harness.logs.some((entry) => entry.message === "a pipeline piece refused to open" && entry.fields?.reason === "no_credit")).toBe(true);
  });

  it("when a component is missing or lacks a key, records call_refused with the component and opens nothing", async () => {
    const missing = await scene("pipeline-missing", { engine: "openai-realtime" }, { pipeline: { ...PIPELINE, synthesizer: "elevenlabs" } });
    expect(await missing.start().done).toMatchObject({ status: "refused", endReason: "engine_not_configured" });
    expect((await eventsOf(app, missing.callId)).find((event) => event.kind === "call_refused")?.payload).toEqual({ reason: "engine_not_configured", engine: "pipeline", piece: "synthesizer", pieceId: "elevenlabs" });

    const keyless = await scene("pipeline-no-key", { engine: "openai-realtime" }, { pipeline: PIPELINE, brainKey: false });
    expect(await keyless.start().done).toMatchObject({ status: "refused", endReason: "engine_not_configured" });
    expect((await eventsOf(app, keyless.callId)).find((event) => event.kind === "call_refused")?.payload).toEqual({ reason: "engine_not_configured", engine: "pipeline", piece: "brain", pieceId: "openai", detail: "rejected" });
    expect(fakeBrain?.requests).toHaveLength(0);
  });

  it("a brain request failure records pipeline_turn_failed and continues; a voice failure records engine_failed with the component but without the provider message", async () => {
    // Voice opens both fixed messages and the greeting. The next utterance, the reply, fails.
    const voice = pricedVoice({ failAfter: 3 });
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Oi.", final: true }]);
    const made = await scene("pipeline-fails", { engine: "openai-realtime", greeting: "Bom dia." }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    // The request fails (500), but the conversation continues. "pode repetir?" goes to the voice component,
    // which fails while opening it.
    fakeBrain?.reply({ status: 500, body: "{}" });
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(100);
    const outcome = await session.done;
    expect(outcome).toMatchObject({ status: "failed", endReason: "engine_failed" });
    const events = await eventsOf(app, made.callId);
    expect(events.find((event) => event.kind === "pipeline_turn_failed")?.payload).toEqual({ piece: "brain", pieceId: "openai", detail: "provider_error" });
    expect(events.find((event) => event.kind === "engine_failed")?.payload).toEqual({ engine: "pipeline", piece: "synthesizer", pieceId: "simulated", detail: "no_credit" });
    expect(JSON.stringify(events)).not.toContain("quota_exceeded");
    // Play the failure message before hang-up so the caller hears something.
    expect(events.some((event) => event.kind === "transcript_agent" && event.payload.text === PIPELINE_FAILURE_SPEECH["pt-BR"])).toBe(true);
    // The brain's HTTP refusal records a measured zero. The row exists and no row has an unmeasured cost.
    const ledger = await piecesLedger(made.callId);
    expect(ledger.filter((row) => row.engine === "brain:openai").map((row) => [Number(row.cost_microcents), row.cost_measured])[0]).toEqual([0, true]);
  });

  it("plays the complete failure prompt before the tone and hang-up, and records transcription usage at the end", async () => {
    // Voice opens both fixed messages and the greeting. The next utterance, the reply, fails.
    const voice = pricedVoice({ failAfter: 3 });
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Oi.", final: true }]);
    const made = await scene("pipeline-fails-plays", { engine: "openai-realtime", greeting: "Bom dia." }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    fakeBrain?.reply({ status: 500, body: "{}" });
    // Record what transport receives in order: each audio chunk, then hang-up after the queue plays.
    const sent: Array<number | "hangup"> = [];
    const { sendAudio, hangup } = made.transport;
    made.transport.sendAudio = (pcm) => {
      sent.push(pcm.length);
      sendAudio(pcm);
    };
    made.transport.hangup = async () => {
      sent.push("hangup");
      await hangup();
    };
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(100);
    expect(await session.done).toMatchObject({ status: "failed", endReason: "engine_failed" });
    const failure = toneFor([...PIPELINE_FAILURE_SPEECH["pt-BR"]].length).length;
    const at = sent.indexOf(failure);
    expect(at).toBeGreaterThanOrEqual(0);
    // After the failure message, only the failure signal and hang-up remain. The full message plays before
    // the call ends.
    expect(sent.slice(at + 1)).toEqual([failureTone().length, "hangup"]);
    expect(made.transport.cleared).toBe(0);
    // The ledger includes transcription usage reported at close, priced for that component.
    const heard = (await piecesLedger(made.callId)).filter((row) => row.engine === "transcriber:simulated");
    expect(heard.map((row) => Number(row.cost_microcents) > 0)).toEqual([true]);
  });

  it("records a transcription error without closed as pipeline_turn_failed in the dashboard and continues the call", async () => {
    const ear = pricedTranscriber([]);
    const made = await scene("pipeline-ear-warning", { engine: "openai-realtime" }, { pipeline: PIPELINE, transcriber: ear.transcriber });
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    const { TranscriberOpenError } = await import("@deskvoice/voice-engine");
    (ear.sessions[0] as unknown as { emit(event: string, value: unknown): void }).emit("error", new TranscriberOpenError("rate_limited", "deepgram: 429 (texto do provedor)"));
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("pipeline_turn_failed"), "the warning");
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "pipeline_turn_failed")?.payload).toEqual({ piece: "transcriber", pieceId: "simulated", detail: "rate_limited" });
    expect(await kindsOf(app, made.callId)).not.toContain("engine_failed");
    made.transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
  });

  it("refuses an unpriced brain model with or without a cap using call_refused with pipeline_piece_unpriced and the component, without opening or requesting anything", async () => {
    for (const [label, ceiling] of [["pipeline-unpriced-no-ceiling", 0], ["pipeline-unpriced-ceiling", 50]] as const) {
      const voice = pricedVoice();
      const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Oi.", final: true }]);
      const made = await scene(label, { engine: "openai-realtime", costCeilingCents: ceiling }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer, price: false });
      expect(await made.start().done, label).toMatchObject({ status: "refused", endReason: "pipeline_piece_unpriced" });
      const events = await eventsOf(app, made.callId);
      expect(events.find((event) => event.kind === "call_refused")?.payload, label).toEqual({ reason: "pipeline_piece_unpriced", engine: "pipeline", piece: "brain", pieceId: "openai", model: MODEL });
      expect(voice.speaks(), label).toBe(0);
      expect(ear.sessions, label).toHaveLength(0);
      expect(fakeBrain?.requests, label).toHaveLength(0);
      expect(await piecesLedger(made.callId), label).toEqual([]);
    }
  });

  it("records call_refused with the synthesizer component and model when the selected voice has no listed price", async () => {
    const base = pricedVoice();
    const unpriced: SpeechSynthesizer = { ...base.synthesizer, pricingOf: () => undefined };
    const made = await scene("pipeline-voice-unpriced", { engine: "openai-realtime", costCeilingCents: 50 }, { pipeline: PIPELINE, synthesizer: unpriced });
    expect(await made.start().done).toMatchObject({ status: "refused", endReason: "pipeline_piece_unpriced" });
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "call_refused")?.payload).toEqual({
      reason: "pipeline_piece_unpriced",
      engine: "pipeline",
      piece: "synthesizer",
      pieceId: "simulated",
      model: unpriced.defaultModel,
    });
    expect(base.speaks()).toBe(0);
    expect(await piecesLedger(made.callId)).toEqual([]);
  });

  it("an external voice key without confirmation from 9.1 records call_refused with pipeline_piece_unconfirmed and opens or sends nothing (5b-1)", async () => {
    const outside = (voice: ReturnType<typeof pricedVoice>): SpeechSynthesizer => ({ ...voice.synthesizer, keyless: false, processingLocation: { kind: "undeclared" } });
    const voice = pricedVoice();
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Oi.", final: true }]);
    const made = await scene("pipeline-voice-unconfirmed", { engine: "openai-realtime", costCeilingCents: 50 }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: outside(voice) });
    // The key is present. Confirmation is the only missing prerequisite, and malformed confirmation does not
    // count.
    await putSetting(app, made.organizationId, synthesizerKeySetting("simulated"), encryptSecret("chave-inventada-da-voz", secretKey));
    await putSetting(app, made.organizationId, synthesizerConsentSetting("simulated"), { userId: "alguém" }, false);
    expect(await made.start().done).toMatchObject({ status: "refused", endReason: "pipeline_piece_unconfirmed" });
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "call_refused")?.payload).toEqual({ reason: "pipeline_piece_unconfirmed", engine: "pipeline", piece: "synthesizer", pieceId: "simulated" });
    expect(voice.speaks()).toBe(0);
    expect(ear.sessions).toHaveLength(0);
    expect(fakeBrain?.requests).toHaveLength(0);
    expect(await piecesLedger(made.callId)).toEqual([]);
    const notice = (await notificationsOf(app, made.organizationId)).map((entry) => entry.body).join(" ");
    expect(notice).toContain("the synthesizer (simulated)");
    expect(notice).toContain("no operator has confirmed");
    expect(notice).toContain("Settings → Voice");

    // With saved confirmation the same choice opens.
    const confirmedVoice = pricedVoice();
    const confirmed = await scene("pipeline-voice-confirmed", { engine: "openai-realtime", costCeilingCents: 50 }, { pipeline: PIPELINE, synthesizer: outside(confirmedVoice) });
    await putSetting(app, confirmed.organizationId, synthesizerKeySetting("simulated"), encryptSecret("chave-inventada-da-voz", secretKey));
    await putSetting(app, confirmed.organizationId, synthesizerConsentSetting("simulated"), { userId: "alguém", confirmedAt: "2026-11-24T12:00:00.000Z" }, false);
    const session = confirmed.start();
    await answered(confirmed.callId);
    expect(confirmedVoice.speaks()).toBeGreaterThan(0);
    confirmed.transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
  });

  it("external OpenAI transcription (slice 6) uses its declared engine key and requires confirmation under 9.1", async () => {
    // Match OpenAI transcription: runs off-server and uses the OpenAI Realtime engine key (`keySetting`).
    const outsideEar = () => {
      const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Oi.", final: true }]);
      const keys: string[] = [];
      const transcriber: StreamingTranscriber = {
        ...ear.transcriber,
        keyless: false,
        keySetting: "engine.openai-realtime.api_key",
        processingLocation: { kind: "undeclared" },
        connect: (config, apiKey, options) => {
          keys.push(apiKey);
          return ear.transcriber.connect(config, apiKey, options);
        },
      };
      return { ...ear, transcriber, keys };
    };
    const ear = outsideEar();
    const made = await scene("pipeline-ear-unconfirmed", { engine: "openai-realtime", costCeilingCents: 50 }, { pipeline: PIPELINE, transcriber: ear.transcriber });
    await putSetting(app, made.organizationId, "engine.openai-realtime.api_key", encryptSecret("chave-inventada-do-motor", secretKey));
    expect(await made.start().done).toMatchObject({ status: "refused", endReason: "pipeline_piece_unconfirmed" });
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "call_refused")?.payload).toEqual({ reason: "pipeline_piece_unconfirmed", engine: "pipeline", piece: "transcriber", pieceId: "simulated" });
    expect(ear.keys).toEqual([]);
    expect(fakeBrain?.requests).toHaveLength(0);
    const notice = (await notificationsOf(app, made.organizationId)).map((entry) => entry.body).join(" ");
    expect(notice).toContain("the transcriber (simulated)");
    expect(notice).toContain("caller’s audio");
    expect(notice).toContain("pipeline settings");

    // With confirmation but no engine key, a key named `transcriber.<id>.api_key` does not satisfy this
    // component.
    const noKey = outsideEar();
    const withoutKey = await scene("pipeline-ear-no-key", { engine: "openai-realtime", costCeilingCents: 50 }, { pipeline: PIPELINE, transcriber: noKey.transcriber });
    await putSetting(app, withoutKey.organizationId, transcriberConsentSetting("simulated"), { userId: "alguém", confirmedAt: "2026-11-26T12:00:00.000Z" }, false);
    await putSetting(app, withoutKey.organizationId, "transcriber.simulated.api_key", encryptSecret("chave-de-outro-nome", secretKey));
    expect(await withoutKey.start().done).toMatchObject({ status: "refused", endReason: "engine_not_configured" });
    expect(noKey.keys).toEqual([]);

    // With confirmation and the engine key, it opens and receives that key.
    const good = outsideEar();
    const confirmed = await scene("pipeline-ear-confirmed", { engine: "openai-realtime", costCeilingCents: 50 }, { pipeline: PIPELINE, transcriber: good.transcriber });
    await putSetting(app, confirmed.organizationId, "engine.openai-realtime.api_key", encryptSecret("chave-inventada-do-motor", secretKey));
    await putSetting(app, confirmed.organizationId, transcriberConsentSetting("simulated"), { userId: "alguém", confirmedAt: "2026-11-26T12:00:00.000Z" }, false);
    const session = confirmed.start();
    await answered(confirmed.callId);
    expect(good.keys).toEqual(["chave-inventada-do-motor"]);
    confirmed.transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
  });

  it("discovers the engine from `engines/pipeline.ts` and refuses a hand-written pipeline in `engine` without opening it (5b-1)", async () => {
    // Without an injected engine, discover it in `deps.engines` like other engines.
    const voice = pricedVoice();
    const made = await scene("pipeline-from-folder", { engine: "openai-realtime", greeting: "Bom dia." }, { pipeline: PIPELINE, synthesizer: voice.synthesizer });
    const folder = made.harness.deps.pipelineEngine;
    expect(folder).toBeDefined();
    made.harness.deps.pipelineEngine = undefined;
    if (folder) made.harness.deps.engines.set("pipeline", folder);
    const session = made.start();
    await answered(made.callId);
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "call_answered")?.payload).toMatchObject({ engine: "pipeline" });
    made.transport.callerHangup();
    expect(await session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });

    // When neither discovered nor injected, refuse with the reason without opening any component.
    const lost = pricedVoice();
    const missing = await scene("pipeline-not-in-folder", { engine: "openai-realtime" }, { pipeline: PIPELINE, synthesizer: lost.synthesizer });
    missing.harness.deps.pipelineEngine = undefined;
    expect(await missing.start().done).toMatchObject({ status: "refused", endReason: "engine_not_configured" });
    expect(lost.speaks()).toBe(0);

    // `engine = 'pipeline'` with a null column can only be set manually because API refuses it. The engine
    // cannot open without its components.
    const hand = pricedVoice();
    const manual = await scene("pipeline-as-engine", { engine: "pipeline" }, { synthesizer: hand.synthesizer });
    const engine = manual.harness.deps.pipelineEngine;
    let opens = 0;
    if (engine) {
      const counted: PipelineEngine = { ...engine, connect: (config, apiKey, options) => (opens++, engine.connect(config, apiKey, options)) };
      manual.harness.deps.engines.set("pipeline", counted);
    }
    expect(await manual.start().done).toMatchObject({ status: "refused", endReason: "engine_not_configured" });
    expect((await eventsOf(app, manual.callId)).find((event) => event.kind === "call_refused")?.payload).toEqual({
      reason: "engine_not_configured",
      engine: "pipeline",
      detail: "the pipeline engine opens only from the pieces chosen in agents.pipeline",
    });
    expect(opens).toBe(0);
    expect(hand.speaks()).toBe(0);
  });

  it("skips a brain request whose worst-case cost exceeds the remaining budget and plays the prepared farewell without new synthesis", async () => {
    const voice = pricedVoice();
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Oi.", final: true }]);
    // The two fixed utterances have 206 characters. Without transfer, omit the goodbye that promises it.
    // They and the recording notice (80) cost 8,58 cents at 30 per thousand characters. The cap is 10. The
    // rounded 8,58 total is 9, leaving 1,42. Output alone can exceed the remaining cap: 4 096 tokens at 400
    // per million cost 1,64 cents.
    const made = await scene("pipeline-worst-case", { engine: "openai-realtime", costCeilingCents: 10 }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    fakeBrain?.reply([text("Isto não pode sair."), usage(10, 2)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    // The ledger already records both fixed utterances and the recording notice, below the cap.
    await waitFor(async () => (await piecesLedger(made.callId)).filter((row) => row.engine === "synthesizer:simulated").length === 2, "the opening speech lines");
    const speaksAtOpening = voice.speaks();
    expect(speaksAtOpening).toBe(3);
    expect(await kindsOf(app, made.callId)).not.toContain("cost_ceiling_reached");
    made.transport.callerAudio(100);
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("cost_ceiling_reached"), "the cost ceiling");
    await waitFor(async () => (await eventsOf(app, made.callId)).some((event) => event.kind === "transcript_agent" && event.payload.text === "Preciso encerrar esta ligação agora. Se ainda precisar de algo, é só ligar de novo. Obrigado."), "the farewell");
    made.harness.timers.fire(6000);
    const outcome = await session.done;
    expect(outcome).toMatchObject({ status: "completed", endReason: "cost_ceiling" });
    expect(fakeBrain?.requests).toHaveLength(0);
    expect(voice.speaks()).toBe(speaksAtOpening);
    const reached = (await eventsOf(app, made.callId)).find((event) => event.kind === "cost_ceiling_reached")?.payload;
    expect(reached).toMatchObject({ ceilingCents: 10, brainWorstCase: true });
    expect(Number((reached as { brainWorstCaseMicrocents?: number }).brainWorstCaseMicrocents)).toBeGreaterThan(4096 * 400);
    const ledger = await piecesLedger(made.callId);
    expect(ledger.some((row) => row.engine === "brain:openai")).toBe(false);
    // Spending stayed below the cap because the goodbye played before reaching it.
    expect(outcome.costCents).toBeLessThan(10);
  });
});

// 3c-1: per-turn latency, opening note, and the 3b caveats

/**
 * The three components use known delays from the fake session clock. Final transcript arrives `endpointMs`
 * after its `endMs`, the brain emits first text `brainMs` after the request, and voice returns first reply
 * audio `voiceMs` after first text. Nothing uses wall time.
 */
function timedPieces(clock: Clock & { advance(ms: number): void }, script: SimulatedTranscriptScript, delays: { endpointMs: number; brainMs: number; voiceMs: number; toolMs?: number }) {
  const ear = pricedTranscriber(script);
  let origin: number | undefined;
  let armed = false;
  const transcriber: StreamingTranscriber = {
    ...ear.transcriber,
    async connect(...args) {
      const session = await ear.transcriber.connect(...args);
      return {
        on: (event, handler) =>
          event === "piece"
            ? session.on("piece", (piece) => {
                // The final transcript arrives `endpointMs` after speech ends on the pipeline clock.
                if (piece.final && piece.endMs !== undefined && origin !== undefined) {
                  clock.advance(origin + piece.endMs + delays.endpointMs - clock.now().getTime());
                  armed = true;
                }
                (handler as (value: typeof piece) => void)(piece);
              })
            : session.on(event, handler),
        sendAudio: (pcm) => {
          origin ??= clock.now().getTime();
          session.sendAudio(pcm);
        },
        close: () => session.close(),
      };
    },
  };
  const brain: Brain = {
    ...openai,
    chat(apiKey, request, options) {
      const chat = openai.chat?.(apiKey, request, options);
      if (!chat) throw new Error("sem chat");
      let first = true;
      return {
        on: (event, handler) =>
          event === "text"
            ? chat.on("text", (delta) => {
                if (first) clock.advance(delays.brainMs);
                first = false;
                (handler as (value: string) => void)(delta);
              })
            : event === "toolCall"
              ? chat.on("toolCall", (call) => {
                  // Advance the clock between requests. The tool takes `toolMs`.
                  clock.advance(delays.toolMs ?? 0);
                  (handler as (value: typeof call) => void)(call);
                })
              : chat.on(event, handler),
        cancel: () => chat.cancel(),
      };
    },
  };
  const voice = pricedVoice();
  const synthesizer: SpeechSynthesizer = {
    ...voice.synthesizer,
    async speak(config, apiKey, connect) {
      const delayed = armed;
      armed = false;
      const speech = await voice.synthesizer.speak(config, apiKey, connect);
      let first = delayed;
      return {
        ...speech,
        on: (event, handler) =>
          event === "audio"
            ? speech.on("audio", (pcm) => {
                if (first) clock.advance(delays.voiceMs);
                first = false;
                (handler as (value: Buffer) => void)(pcm);
              })
            : speech.on(event, handler),
        push: (value, opts) => speech.push(value, opts),
        end: () => speech.end(),
        cancel: () => speech.cancel(),
      };
    },
  };
  return { transcriber, brain, synthesizer, ear };
}

const latenciesOf = async (callId: string) => (await eventsOf(app, callId)).filter((event) => event.kind === "pipeline_turn_latency").map((event) => event.payload);

/** Leave the transfer pending until the test reports its return, as Asterisk would. */
function returningTransport() {
  const base = manualTransport();
  let pending: ((outcome: TransferOutcome) => void) | undefined;
  const transfers: string[] = [];
  const transport = Object.assign(base, {
    canReturnFromTransfer: true,
    async transfer(to: string, options?: TransferOptions): Promise<TransferOutcome | void> {
      transport.transferredTo = to;
      transfers.push(to);
      if (!options?.returnIfUnanswered) return;
      return new Promise<TransferOutcome>((resolve) => (pending = resolve));
    },
    endTransfer(outcome: TransferOutcome) {
      pending?.(outcome);
      pending = undefined;
    },
  });
  return { transport, transfers };
}

describe("per-turn latency and opening diagnostic for a call using pipeline (slice 3c-1)", { timeout: 120_000 }, () => {
  it("end-to-end fake-clock test records exactly 300 ms to the final segment, 500 for the brain, and 200 for voice", async () => {
    const holder: { clock?: Clock & { advance(ms: number): void } } = {};
    const clockProxy = { now: () => holder.clock?.now() ?? new Date(0), advance: (ms: number) => holder.clock?.advance(ms) };
    const timed = timedPieces(clockProxy, [{ afterAudioMs: 200, text: "Quero marcar uma consulta.", final: true }], { endpointMs: 300, brainMs: 500, voiceMs: 200 });
    const made = await scene("pipeline-latency", { engine: "openai-realtime", greeting: "Bom dia." }, { pipeline: PIPELINE, transcriber: timed.transcriber, brain: timed.brain, synthesizer: timed.synthesizer });
    holder.clock = made.harness.clock;
    fakeBrain?.reply([text("Claro, para quando?"), usage(20, 5)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => timed.ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(200);
    await waitFor(async () => (await latenciesOf(made.callId)).length === 1, "the turn latency");
    await waitFor(async () => (await eventsOf(app, made.callId)).some((event) => event.kind === "transcript_agent" && event.payload.text === "Claro, para quando?"), "the answer");
    made.transport.callerHangup();
    await session.done;
    // Exactly one event with exact values and numbers only. Omit provider text.
    expect(await latenciesOf(made.callId)).toEqual([{ endpointMs: 300, brainFirstTextMs: 500, voiceFirstAudioMs: 200, totalMs: 1000, endFromArrival: false, tool: false }]);
  });

  it("a tool turn records one event with time to first reply audio and `tool: true`, using `brainFirstTextMs` from the resumed request", async () => {
    const holder: { clock?: Clock & { advance(ms: number): void } } = {};
    const clockProxy = { now: () => holder.clock?.now() ?? new Date(0), advance: (ms: number) => holder.clock?.advance(ms) };
    // Advance 700 ms between requests (caveat DESA-428). The reopened request's `brainFirstTextMs` is 500,
    // not 1 200, which would measure from the first request.
    const timed = timedPieces(clockProxy, [{ afterAudioMs: 200, text: "Quero deixar um recado para o doutor.", final: true }], { endpointMs: 300, brainMs: 500, voiceMs: 200, toolMs: 700 });
    const made = await scene("pipeline-latency-tool", { engine: "openai-realtime", tools: ["create_task"] }, { pipeline: PIPELINE, transcriber: timed.transcriber, brain: timed.brain, synthesizer: timed.synthesizer });
    holder.clock = made.harness.clock;
    fakeBrain?.reply([tool("call_1", "create_task", JSON.stringify({ title: "Recado para o doutor", details: "Quem ligou quer falar com o doutor." })), usage(200, 30)], [text("Pronto, ficou anotado."), usage(300, 10)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => timed.ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(200);
    await waitFor(async () => (await latenciesOf(made.callId)).length === 1, "the turn latency");
    made.transport.callerHangup();
    await session.done;
    expect(await kindsOf(app, made.callId)).toContain("tool_result");
    expect(await latenciesOf(made.callId)).toEqual([{ endpointMs: 300, brainFirstTextMs: 500, voiceFirstAudioMs: 200, totalMs: 1700, endFromArrival: false, tool: true }]);
  });

  it("emits no latency for a turn that plays no reply after a brain failure, even if it asks the caller to repeat", async () => {
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Oi.", final: true }]);
    const made = await scene("pipeline-latency-none", { engine: "openai-realtime" }, { pipeline: PIPELINE, transcriber: ear.transcriber });
    fakeBrain?.reply({ status: 500, body: "{}" });
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(100);
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("pipeline_turn_failed"), "the failed turn");
    await waitFor(async () => (await eventsOf(app, made.callId)).some((event) => event.kind === "transcript_agent" && event.payload.text === "Desculpe, não consegui responder agora. Pode repetir, por favor?"), "the retry speech");
    made.transport.callerHangup();
    await session.done;
    expect(await latenciesOf(made.callId)).toEqual([]);
  });

  it("opening diagnostic with and without cache: the second organization call loads cached phrases and checks the voice key", async () => {
    const made = await scene("pipeline-opening", { engine: "openai-realtime" }, { pipeline: PIPELINE });
    const first = made.start();
    await answered(made.callId);
    made.transport.callerHangup();
    await first.done;
    // The second call shares the organization, agent, engine, and cache.
    const secondCall = await createCall(app, made.organizationId, made.agentId, made.harness.clock.now());
    const transport = manualTransport();
    const second = startCallSession(made.harness.deps, { organizationId: made.organizationId, callId: secondCall, agentId: made.agentId, transport });
    await answered(secondCall);
    transport.callerHangup();
    await second.done;
    const openingOf = async (callId: string) => (await eventsOf(app, callId)).find((event) => event.kind === "call_answered")?.payload;
    expect(await openingOf(made.callId)).toEqual({ engine: "pipeline", opening: { transcriberMs: 0, fixedSpeechMs: 0, keyCheckMs: null, fixedSpeech: 2, fromCache: 0, totalMs: 0 } });
    // Check the key even when utterances are cached. The fake clock did not advance, so the recorded
    // duration is an actual zero.
    expect(await openingOf(secondCall)).toEqual({ engine: "pipeline", opening: { transcriberMs: 0, fixedSpeechMs: 0, keyCheckMs: 0, fixedSpeech: 2, fromCache: 2, totalMs: 0 } });
  });
});

describe("as ressalvas da 3b (L1 da DESA-421 e as duas da DESA-426)", { timeout: 120_000 }, () => {
  it("L1: two consecutive brain failures emit one pipeline_turn_failed for the initial failure and one engine_failed", async () => {
    const ear = pricedTranscriber([
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Oi?", final: true },
    ]);
    const made = await scene("pipeline-l1", { engine: "openai-realtime" }, { pipeline: PIPELINE, transcriber: ear.transcriber });
    fakeBrain?.reply({ status: 500, body: "{}" }, { status: 503, body: "{}" });
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(100);
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("pipeline_turn_failed"), "the first failure");
    made.transport.callerAudio(100);
    expect(await session.done).toMatchObject({ status: "failed", endReason: "engine_failed" });
    const kinds = await kindsOf(app, made.callId);
    expect(kinds.filter((kind) => kind === "pipeline_turn_failed")).toHaveLength(1);
    expect(kinds.filter((kind) => kind === "engine_failed")).toHaveLength(1);
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "engine_failed")?.payload).toEqual({ engine: "pipeline", piece: "brain", pieceId: "openai", detail: "provider_error" });
  });

  it("L1: a transcription error followed by close emits one pipeline_turn_failed for the initial error and one engine_failed", async () => {
    const ear = pricedTranscriber([]);
    const made = await scene("pipeline-l1-ear", { engine: "openai-realtime" }, { pipeline: PIPELINE, transcriber: ear.transcriber });
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    const { TranscriberOpenError } = await import("@deskvoice/voice-engine");
    const emit = (event: string, value: unknown) => (ear.sessions[0] as unknown as { emit(event: string, value: unknown): void }).emit(event, value);
    emit("error", new TranscriberOpenError("rate_limited", "deepgram: 429 (texto do provedor)"));
    emit("closed", "remote");
    expect(await session.done).toMatchObject({ status: "failed", endReason: "engine_failed" });
    const kinds = await kindsOf(app, made.callId);
    expect(kinds.filter((kind) => kind === "pipeline_turn_failed")).toHaveLength(1);
    expect(kinds.filter((kind) => kind === "engine_failed")).toHaveLength(1);
  });

  it("426 follow-up 1: the dashboard notice for an unpriced component contains the complete message without diagnostic text", async () => {
    const made = await scene("pipeline-unpriced-notice", { name: "Recepção", engine: "openai-realtime" }, { pipeline: PIPELINE, price: false });
    expect(await made.start().done).toMatchObject({ status: "refused", endReason: "pipeline_piece_unpriced" });
    const bodies = (await notificationsOf(app, made.organizationId)).map((notice) => notice.body);
    expect(bodies).toEqual([
      `A call for Recepção was refused because pricing for ${MODEL} in the language model (openai) is unknown. The call did not start because its cost could not be measured. The caller heard a failure tone. Choose a model with known pricing and place a test call.`,
    ]);
    // `problem` is the English diagnostic text and stays in the log without entering the notice.
    expect(bodies.join(" ")).not.toContain("has no known price");
  });

  it("426 follow-up 2: if the transfer return segment has an unpriced component, the session records engine_failed with the reason and model", async () => {
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Quero falar com o financeiro.", final: true }]);
    const { transport, transfers } = returningTransport();
    const made = await scene(
      "pipeline-return-unpriced",
      { engine: "openai-realtime", transferTo: "+5531988887777", tools: ["transfer_to_human"], transferReturnsToAgent: true },
      { pipeline: PIPELINE, transcriber: ear.transcriber, transport },
    );
    fakeBrain?.reply([tool("t1", "transfer_to_human", JSON.stringify({ reason: "financeiro", summary: "Segunda via." })), usage(20, 5)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(100);
    await waitFor(() => transfers.length === 1, "the transfer to be dialed");
    // While the line rings, remove the model price. The return segment cannot open.
    await withSystem(app, (q) =>
      q.exec("update settings set value = $3 where organization_id = $1 and key = $2", [made.organizationId, brainModelsSetting("openai"), JSON.stringify({ fetchedAt: "2026-11-24", models: [{ id: MODEL, label: MODEL }] })]),
    );
    transport.endTransfer({ returned: true, status: "NOANSWER" });
    expect(await session.done).toMatchObject({ status: "failed", endReason: "engine_failed" });
    const failed = (await eventsOf(app, made.callId)).filter((event) => event.kind === "engine_failed").map((event) => event.payload);
    expect(failed).toEqual([{ engine: "pipeline", piece: "brain", pieceId: "openai", reason: "pipeline_piece_unpriced", model: MODEL }]);
  });
});

const CEILING_FAREWELL = "Preciso encerrar esta ligação agora. Se ainda precisar de algo, é só ligar de novo. Obrigado.";
const CEILING_TRANSFER_FAREWELL = "Vou passar você para uma pessoa da equipe continuar o atendimento. Um instante, por favor.";

// 3c-2: prepared transfer utterance, hang-up while returning, and caveats DESA-428

/** Drain scheduled work such as late opens and close-time usage without advancing the clock. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
}

describe("prepared transfer speech (slice 3c-2)", { timeout: 120_000 }, () => {
  it("when voice fails with transfer_to_e164 set, plays the prepared transfer prompt and transfers, records its synthesis cost, and uses the cached prompt on the next call", async () => {
    const TO = "+5531988887777";
    // With transfer enabled, prepare the transfer message and two goodbyes, then the greeting. Fail the
    // following utterance.
    const voice = pricedVoice({ failAfter: 4 });
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Oi.", final: true }]);
    const made = await scene("pipeline-transfer-speech", { name: "Recepção", engine: "openai-realtime", greeting: "Bom dia.", transferTo: TO }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    fakeBrain?.reply([text("Pois não."), usage(20, 5)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    // Synthesize the transfer message when opening, before any failure.
    expect(voice.texts.slice(0, 3)).toEqual([PIPELINE_TRANSFER_SPEECH["pt-BR"], "Preciso encerrar esta ligação agora. Se ainda precisar de algo, é só ligar de novo. Obrigado.", "Vou passar você para uma pessoa da equipe continuar o atendimento. Um instante, por favor."]);
    made.transport.callerAudio(100);
    const outcome = await session.done;
    expect(outcome).toMatchObject({ status: "transferred", endReason: "engine_failed" });
    expect(made.transport.transferredTo).toBe(TO);
    // The failure did not request synthesis because the transfer message was ready to play.
    expect(voice.texts.filter((said) => said === PIPELINE_TRANSFER_SPEECH["pt-BR"])).toHaveLength(1);
    expect(voice.texts).not.toContain(PIPELINE_FAILURE_SPEECH["pt-BR"]);
    const events = await eventsOf(app, made.callId);
    const agentSaid = events.filter((event) => event.kind === "transcript_agent").map((event) => event.payload.text);
    expect(agentSaid).toContain(PIPELINE_TRANSFER_SPEECH["pt-BR"]);
    expect(agentSaid).not.toContain(PIPELINE_FAILURE_SPEECH["pt-BR"]);
    expect(events.find((event) => event.kind === "engine_failed")?.payload).toEqual({ engine: "pipeline", piece: "synthesizer", pieceId: "simulated", detail: "no_credit" });
    expect(events.find((event) => event.kind === "transfer_started")?.payload).toEqual({ to: TO, reason: "engine_failed" });
    const notice = (await notificationsOf(app, made.organizationId)).map((entry) => entry.body).join(" ");
    expect(notice).toContain("The caller heard the transfer announcement.");
    expect(notice).toContain(`The call was transferred to ${TO}.`);
    // The voice ledger includes all prepared utterances, including the transfer message, at the voice
    // component's price.
    const fixedCharacters = [PIPELINE_TRANSFER_SPEECH["pt-BR"], "Preciso encerrar esta ligação agora. Se ainda precisar de algo, é só ligar de novo. Obrigado.", "Vou passar você para uma pessoa da equipe continuar o atendimento. Um instante, por favor."].reduce((sum, said) => sum + [...said].length, 0);
    const voiceLines = (await piecesLedger(made.callId)).filter((row) => row.engine === "synthesizer:simulated");
    expect(voiceLines.map((row) => Number(row.cost_microcents))).toContain(Math.round((fixedCharacters * VOICE_PRICE.centsPerThousandCharacters * 1_000_000) / 1000));

    // On the next call for the same organization, load all three prepared utterances from cache without
    // synthesis.
    const speaksBefore = voice.speaks();
    const secondCall = await createCall(app, made.organizationId, made.agentId, made.harness.clock.now());
    const transport = manualTransport();
    const second = startCallSession(made.harness.deps, { organizationId: made.organizationId, callId: secondCall, agentId: made.agentId, transport });
    await answered(secondCall);
    expect((await eventsOf(app, secondCall)).find((event) => event.kind === "call_answered")?.payload).toMatchObject({ opening: { fixedSpeech: 3, fromCache: 3 } });
    transport.callerHangup();
    await second.done;
    expect(voice.texts.slice(speaksBefore).filter((said) => said === PIPELINE_TRANSFER_SPEECH["pt-BR"])).toHaveLength(0);
  });

  it("without transfer_to_e164, skips synthesizing the transfer prompt or a farewell promising transfer and does not grow the prepared audio set", async () => {
    const voice = pricedVoice();
    const made = await scene("pipeline-no-transfer-speech", { engine: "openai-realtime" }, { pipeline: PIPELINE, synthesizer: voice.synthesizer });
    const session = made.start();
    await answered(made.callId);
    made.transport.callerHangup();
    await session.done;
    // Prepare the failure message and the cap goodbye that makes no transfer promise, then only the greeting
    // (case 3 in 3c-2).
    expect(voice.texts.slice(0, 2)).toEqual([PIPELINE_FAILURE_SPEECH["pt-BR"], "Preciso encerrar esta ligação agora. Se ainda precisar de algo, é só ligar de novo. Obrigado."]);
    expect(voice.texts).not.toContain(PIPELINE_TRANSFER_SPEECH["pt-BR"]);
    expect(voice.texts).not.toContain(CEILING_TRANSFER_FAREWELL);
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "call_answered")?.payload).toMatchObject({ opening: { fixedSpeech: 2 } });
    const fixedCharacters = voice.texts.slice(0, 2).reduce((sum, said) => sum + [...said].length, 0);
    const voiceLines = (await piecesLedger(made.callId)).filter((row) => row.engine === "synthesizer:simulated");
    expect(voiceLines.map((row) => Number(row.cost_microcents))).toContain(Math.round((fixedCharacters * VOICE_PRICE.centsPerThousandCharacters * 1_000_000) / 1000));
  });
});

describe("safeguards for transfer speech (slice 3c-2 edge cases, DESA-431)", { timeout: 120_000 }, () => {
  it("when voice fails after a returned transfer with transfer_to_e164 set, plays the failure prompt and does not transfer again", async () => {
    const run = await returnScene("pipeline-return-voice-fails");
    run.transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(async () => (await eventsOf(app, run.made.callId)).some((event) => event.kind === "transcript_agent" && String(event.payload.text).startsWith("Ninguém da equipe")), "the return greeting");
    await waitFor(() => run.opened.count === 2, "the return transcriber");
    // The return segment cannot transfer. Opening prepared the failure message but neither the transfer
    // message nor the goodbye that promises a transfer.
    const speaksAfterReturn = run.voice.texts.length;
    expect(run.voice.texts.filter((said) => said === PIPELINE_TRANSFER_SPEECH["pt-BR"])).toHaveLength(1);
    expect(run.voice.texts.filter((said) => said === PIPELINE_FAILURE_SPEECH["pt-BR"])).toHaveLength(1);
    run.voice.breakNow();
    fakeBrain?.reply([text("Posso anotar um recado."), usage(20, 5)]);
    run.transport.callerAudio(100);
    expect(await run.session.done).toMatchObject({ status: "failed", endReason: "engine_failed" });
    const events = await eventsOf(app, run.made.callId);
    const said = events.filter((event) => event.kind === "transcript_agent").map((event) => event.payload.text);
    expect(said.at(-1)).toBe(PIPELINE_FAILURE_SPEECH["pt-BR"]);
    expect(said.filter((text) => text === PIPELINE_TRANSFER_SPEECH["pt-BR"])).toHaveLength(0);
    expect(events.filter((event) => event.kind === "transfer_started")).toHaveLength(1);
    expect(run.voice.texts.length).toBe(speaksAfterReturn);
    const notice = (await notificationsOf(app, run.made.organizationId)).map((entry) => entry.body).join(" ");
    expect(notice).toContain("The caller heard the failure announcement.");
  });

  it("voice failure on a channel without transfer support plays the failure prompt even with transfer_to_e164 set", async () => {
    const voice = pricedVoice();
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Oi.", final: true }]);
    const transport = Object.assign(manualTransport(), { canTransfer: false });
    const made = await scene("pipeline-no-transfer-channel", { engine: "openai-realtime", transferTo: "+5531988887777" }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer, transport });
    fakeBrain?.reply([text("Pois não."), usage(20, 5)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    // The channel cannot transfer, so prepare utterances for the non-transfer path.
    expect(voice.texts.slice(0, 2)).toEqual([PIPELINE_FAILURE_SPEECH["pt-BR"], CEILING_FAREWELL]);
    expect(voice.texts).not.toContain(PIPELINE_TRANSFER_SPEECH["pt-BR"]);
    expect(voice.texts).not.toContain(CEILING_TRANSFER_FAREWELL);
    voice.breakNow();
    made.transport.callerAudio(100);
    expect(await session.done).toMatchObject({ status: "failed", endReason: "engine_failed" });
    expect(made.transport.transferredTo).toBeNull();
    const said = (await eventsOf(app, made.callId)).filter((event) => event.kind === "transcript_agent").map((event) => event.payload.text);
    expect(said.at(-1)).toBe(PIPELINE_FAILURE_SPEECH["pt-BR"]);
    expect(said).not.toContain(PIPELINE_TRANSFER_SPEECH["pt-BR"]);
    const notice = (await notificationsOf(app, made.organizationId)).map((entry) => entry.body).join(" ");
    expect(notice).toContain("The caller heard the failure announcement.");
    expect(notice).toContain("this channel does not support transfers");
  });
});

/**
 * Track all components of a pipeline call returning from transfer: transcription sessions and closures,
 * optional blocking of the return open, active voice utterances, and engine opens. The brain requests
 * transfer on the first turn.
 */
async function returnScene(label: string, options: { holdReturnOpening?: boolean; hangUpWhenReturnOpens?: boolean } = {}) {
  const { transport, transfers } = returningTransport();
  const voice = pricedVoice();
  const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Quero falar com o financeiro.", final: true }]);
  const opened = { count: 0, closed: 0 };
  let releaseOpening: () => void = () => undefined;
  const openingHeld = new Promise<void>((resolve) => (releaseOpening = resolve));
  const transcriber: StreamingTranscriber = {
    ...ear.transcriber,
    async connect(...args) {
      const n = ++opened.count;
      const session = await ear.transcriber.connect(...args);
      session.on("closed", () => void (opened.closed += 1));
      // Block opening the return transcription until the test releases it.
      if (n === 2 && options.holdReturnOpening) await openingHeld;
      return session;
    },
  };
  const made = await scene(
    label,
    { engine: "openai-realtime", transferTo: "+5531988887777", tools: ["transfer_to_human"], transferReturnsToAgent: true },
    { pipeline: PIPELINE, transcriber, synthesizer: voice.synthesizer, transport },
  );
  const engine = made.harness.deps.pipelineEngine;
  if (!engine) throw new Error("sem motor pipeline");
  const connects: Array<Promise<unknown>> = [];
  /** `pipelineTurnLatency` handler installed for each session, in open order. */
  const latencyHandlers: Array<((turn: PipelineTurnLatency) => void) | undefined> = [];
  made.harness.deps.pipelineEngine = {
    ...engine,
    connect: (...args) => {
      const index = connects.length;
      latencyHandlers.push(undefined);
      const connecting = engine.connect(...args).then(
        (opened) =>
          new Proxy(opened, {
            get(target, key) {
              if (key === "on")
                return (event: string, handler: unknown) => {
                  if (event === "pipelineTurnLatency") latencyHandlers[index] = handler as (turn: PipelineTurnLatency) => void;
                  (target.on as (event: string, handler: unknown) => void)(event, handler);
                };
              const value: unknown = Reflect.get(target, key, target);
              return typeof value === "function" ? (value as (...values: unknown[]) => unknown).bind(target) : value;
            },
          }),
      );
      connects.push(connecting);
      // The caller hangs up in the same event-loop turn that finishes opening the return segment. The opener
      // has observed the new session, but cannot continue before hang-up. The reaction is queued behind the
      // opener's reaction.
      if (index === 1 && options.hangUpWhenReturnOpens) queueMicrotask(() => void connecting.then(() => transport.callerHangup()));
      return connecting;
    },
  };
  fakeBrain?.reply([tool("t1", "transfer_to_human", JSON.stringify({ reason: "financeiro", summary: "Segunda via." })), usage(20, 5)]);
  const session = made.start();
  await answered(made.callId);
  await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
  made.transport.callerAudio(100);
  await waitFor(() => transfers.length === 1, "the transfer to be dialed");
  return { made, session, transport, voice, opened, connects, releaseOpening, latencyHandlers };
}

/**
 * The voice ledger matches the characters sent exactly. Every synthesized character is recorded and no entry
 * charges for unsynthesized text (case 2 in 3c-2).
 */
async function expectVoiceLedgerMatchesSynthesis(callId: string, voice: ReturnType<typeof pricedVoice>): Promise<void> {
  const synthesized = voice.texts.reduce((sum, said) => sum + [...said].length, 0);
  const charged = (await piecesLedger(callId)).filter((row) => row.engine === "synthesizer:simulated").reduce((sum, row) => sum + Number(row.cost_microcents), 0);
  expect(charged).toBe(Math.round((synthesized * VOICE_PRICE.centsPerThousandCharacters * 1_000_000) / 1000));
}

/**
 * After hang-up, no component is alive and no event follows `call_ended`. Only the tasks queued by hang-up
 * remain. The ledger may receive late charges for actual provider work, such as completed synthesis from a
 * late startup.
 */
async function expectNothingAfterEnd(scene: Awaited<ReturnType<typeof returnScene>>) {
  const { made, voice, opened } = scene;
  const eventsAtEnd = await eventsOf(app, made.callId);
  const ledgerAtEnd = await piecesLedger(made.callId);
  const speaksAtEnd = voice.speaks();
  const requestsAtEnd = fakeBrain?.requests.length;
  scene.releaseOpening();
  await settle();
  // Every opened transcription session closed and no voice utterance stays active.
  expect(opened.closed).toBe(opened.count);
  expect(voice.live()).toBe(0);
  // No new synthesis or brain requests after hang-up.
  expect(voice.speaks()).toBe(speaksAtEnd);
  expect(fakeBrain?.requests.length).toBe(requestsAtEnd);
  // No events recorded after hang-up.
  const events = await eventsOf(app, made.callId);
  expect(events).toEqual(eventsAtEnd);
  const kinds = events.map((event) => event.kind);
  expect(kinds.filter((kind) => kind === "call_ended")).toHaveLength(1);
  expect(kinds.slice(kinds.indexOf("call_ended") + 1).every((kind) => kind === "task_queued")).toBe(true);
  // The ledger retains all entries present at hang-up, plus late voice entries only for completed synthesis.
  const ledger = await piecesLedger(made.callId);
  for (const row of ledgerAtEnd) expect(ledger).toContainEqual(row);
  const late = [...ledger];
  for (const row of ledgerAtEnd) late.splice(late.findIndex((entry) => JSON.stringify(entry) === JSON.stringify(row)), 1);
  expect(late.every((row) => row.engine === "synthesizer:simulated")).toBe(true);
  await expectVoiceLedgerMatchesSynthesis(made.callId, voice);
  // Call cost equals the entire ledger, including entries arriving after hang-up.
  const total = ledger.reduce((sum, row) => sum + Number(row.cost_microcents), 0);
  expect((await callOf(app, made.callId)).cost_cents).toBe(Math.round(total / 1_000_000));
  return { kinds, late };
}

describe("race between call termination and returning from a transfer (slice 3c-2)", { timeout: 120_000 }, () => {
  it("hanging up while the team line rings never opens the return segment or writes data after the end", async () => {
    const run = await returnScene("pipeline-race-transferring");
    run.transport.callerHangup();
    await run.session.done;
    const connectsAtEnd = run.connects.length;
    // A return arriving after hang-up opens nothing.
    run.transport.endTransfer({ returned: true, status: "NOANSWER" });
    await expectNothingAfterEnd(run);
    expect(run.connects.length).toBe(connectsAtEnd);
    expect(run.opened.count).toBe(1);
  });

  it("ending the call before the return segment opens closes any late component and writes nothing afterward", async () => {
    const run = await returnScene("pipeline-race-opening", { holdReturnOpening: true });
    run.transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(() => run.opened.count === 2, "the return leg to start opening");
    run.transport.callerHangup();
    expect(await run.session.done).toMatchObject({ status: "completed", endReason: "caller_hangup" });
    const { kinds, late } = await expectNothingAfterEnd(run);
    // The return segment never answered, so it has no utterances or latency.
    expect(kinds).not.toContain("pipeline_turn_latency");
    expect(run.opened.count).toBe(2);
    // The prepared failure utterance from the return opening goes in the ledger. The first segment prepared
    // the transfer utterance instead.
    expect(late.map((row) => Number(row.cost_microcents))).toEqual([[...PIPELINE_FAILURE_SPEECH["pt-BR"]].length * VOICE_PRICE.centsPerThousandCharacters * 1000]);
  });

  it("ending the call just after the return segment opens but before activation closes the new session and writes nothing afterward", async () => {
    const run = await returnScene("pipeline-race-opened", { hangUpWhenReturnOpens: true });
    run.transport.endTransfer({ returned: true, status: "NOANSWER" });
    await run.session.done;
    expect(run.connects).toHaveLength(2);
    await expectNothingAfterEnd(run);
    expect(run.opened.count).toBe(2);
    // The failure utterance synthesized during return opening goes in the ledger whether it arrives before
    // or after hang-up.
    const voiceLines = (await piecesLedger(run.made.callId)).filter((row) => row.engine === "synthesizer:simulated");
    expect(voiceLines.map((row) => Number(row.cost_microcents))).toContain([...PIPELINE_FAILURE_SPEECH["pt-BR"]].length * VOICE_PRICE.centsPerThousandCharacters * 1000);
  });

  it("ending during the new segment's greeting closes its components, cancels the speech, and writes nothing afterward", async () => {
    const run = await returnScene("pipeline-race-greeting");
    run.transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(async () => (await eventsOf(app, run.made.callId)).some((event) => event.kind === "transcript_agent" && String(event.payload.text).startsWith("Ninguém da equipe")), "the return greeting");
    run.transport.callerHangup();
    await run.session.done;
    await expectNothingAfterEnd(run);
    expect(run.opened.count).toBe(2);
  });
});

describe("latency event guard in the session (DESA-428 follow-up)", { timeout: 120_000 }, () => {
  it("records pipeline_turn_latency only for the current session while the call is active, excluding the replaced return session", async () => {
    const run = await returnScene("pipeline-latency-guard");
    run.transport.endTransfer({ returned: true, status: "NOANSWER" });
    await waitFor(async () => (await eventsOf(app, run.made.callId)).some((event) => event.kind === "transcript_agent" && String(event.payload.text).startsWith("Ninguém da equipe")), "the return greeting");
    const [replaced, current] = run.latencyHandlers;
    if (!replaced || !current) throw new Error("a ligação não pôs o handler da latência nas duas sessões");
    const turn = (totalMs: number): PipelineTurnLatency => ({ endpointMs: 1, brainFirstTextMs: 2, voiceFirstAudioMs: 3, totalMs, endFromArrival: false, tool: false });
    // The first segment's session was replaced. Its late events do not reach the timeline.
    replaced(turn(111));
    // The current session records its event, confirming the handler belongs to the call.
    current(turn(222));
    await waitFor(async () => (await latenciesOf(run.made.callId)).length === 1, "the current session's latency");
    // Hang-up has started and no more events get through.
    run.transport.callerHangup();
    current(turn(333));
    await run.session.done;
    await settle();
    expect((await latenciesOf(run.made.callId)).map((payload) => payload.totalMs)).toEqual([222]);
  });
});

// Slice 4: interruption during a call

/** Use a priced voice with a test-controlled scheduler. When paused (`hold`), each audio chunk waits for `step`. */
function gatedPricedVoice() {
  const tasks: Array<() => void> = [];
  let flowing = true;
  const voice = pricedVoice({
    schedule: (task) => {
      if (flowing) setImmediate(task);
      else tasks.push(task);
    },
  });
  return { ...voice, hold: () => void (flowing = false), step: () => tasks.shift()?.(), pending: () => tasks.length };
}

describe("interruption during a call (slice 4)", { timeout: 120_000 }, () => {
  const GREETING = "Esta ligação é atendida por uma assistente virtual e a conversa fica registrada. Bom dia.";
  it("on barge-in, stops agent audio, shows only played speech in the dashboard, responds to the new caller utterance, and bills audio sent", async () => {
    const FIRST = "Claro, posso ajudar. ";
    const SECOND = "Qual é o seu nome completo?";
    const voice = gatedPricedVoice();
    const ear = pricedTranscriber([
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Espera" },
      { afterAudioMs: 300, text: "Espera, quero remarcar.", final: true },
    ]);
    const made = await scene("pipeline-interruption", { engine: "openai-realtime", greeting: "Bom dia.", costCeilingCents: 500 }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    fakeBrain?.reply([text(FIRST), text(SECOND), usage(30, 12)], [text("Claro, para quando?"), usage(40, 5)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    await waitFor(async () => (await eventsOf(app, made.callId)).some((event) => event.kind === "transcript_agent" && String(event.payload.text).endsWith("Bom dia.")), "the greeting");
    await waitFor(() => voice.live() === 0, "the greeting to finish");
    voice.hold();
    made.transport.callerAudio(100);
    await waitFor(() => voice.pending() >= 2, "the answer to be generated");
    // Only the first sentence plays. The caller interrupts.
    voice.step();
    const clearedBefore = made.transport.cleared;
    made.transport.callerAudio(100);
    await waitFor(() => made.transport.cleared > clearedBefore, "the interruption to clear the line");
    made.transport.callerAudio(100);
    await waitFor(() => fakeBrain?.requests.length === 2, "the next brain request");
    // The brain receives only the part of the utterance that played.
    const next = fakeBrain?.requests[1]?.messages.map((message) => ({ role: message.role, content: message.content })) ?? [];
    expect(next.slice(-3)).toEqual([
      { role: "user", content: "Oi." },
      { role: "assistant", content: "Claro, posso ajudar." },
      { role: "user", content: "Espera, quero remarcar." },
    ]);
    while (voice.pending() > 0) voice.step();
    await waitFor(async () => (await eventsOf(app, made.callId)).some((event) => event.kind === "transcript_agent" && event.payload.text === "Claro, para quando?"), "the next answer");
    made.transport.callerHangup();
    await session.done;
    await settle();
    // The panel shows the played part of the agent's utterance before the caller's interruption.
    const events = await eventsOf(app, made.callId);
    const lines = events.filter((event) => event.kind === "transcript_agent" || event.kind === "transcript_user").map((event) => `${event.kind === "transcript_user" ? "user" : "agent"}: ${String(event.payload.text)}`);
    expect(lines).toEqual([`agent: ${GREETING}`, "user: Oi.", "agent: Claro, posso ajudar.", "user: Espera, quero remarcar.", "agent: Claro, para quando?"]);
    // The voice provider bills exactly the text sent, including both sentences of the interrupted reply.
    expect(voice.texts).toContain(SECOND);
    await expectVoiceLedgerMatchesSynthesis(made.callId, voice);
    const ledger = await piecesLedger(made.callId);
    // Both the interrupted request and the next request are in the ledger. Its total is the call cost used
    // by the cap.
    expect(ledger.filter((row) => row.engine === "brain:openai")).toHaveLength(2);
    const total = ledger.reduce((sum, row) => sum + Number(row.cost_microcents), 0);
    expect((await callOf(app, made.callId)).cost_cents).toBe(Math.round(total / 1_000_000));
    // Nothing remains open, no utterances are active, and no event follows hang-up.
    expect(voice.live()).toBe(0);
    const kinds = events.map((event) => event.kind);
    expect(kinds.slice(kinds.indexOf("call_ended") + 1).every((kind) => kind === "task_queued")).toBe(true);
  });
});

describe("malformed configuration and lost confirmation when a key is removed (slice 5a, L2 in DESA-421)", { timeout: 120_000 }, () => {
  // The agent's simulated engine would answer if opened. Silently falling back to the direct engine would
  // create an answered call.
  const script: SimulatedScript = [{ say: "Bom dia." }, { end: true }];

  it("L2: a manually malformed agents.pipeline refuses the call with a reason without opening the direct engine", async () => {
    for (const [n, wrong] of [{ transcriber: "simulated", brain: "openai" }, { ...PIPELINE, voiceId: 7 }, { ...PIPELINE, model: "" }, "simulated", [PIPELINE], 42].entries()) {
      const made = await scene(`pipeline-shape-${n}`, { name: "Recepção", script }, { pipeline: wrong });
      expect(await made.start().done).toMatchObject({ status: "refused", endReason: "engine_not_configured" });
      const events = await eventsOf(app, made.callId);
      expect(events.map((event) => event.kind)).not.toContain("call_answered");
      expect(events.find((event) => event.kind === "call_refused")?.payload).toEqual({ reason: "engine_not_configured", engine: "simulated", detail: "agents.pipeline is not in the expected shape" });
      expect(await ledgerOf(app, made.callId)).toEqual([]);
      expect((await notificationsOf(app, made.organizationId)).map((notice) => notice.body)).toEqual([
        "A call for Recepção was refused because the pipeline components could not open: the agent’s saved component configuration is invalid. The caller heard a failure tone. Check the provider account and API key under Settings → Artificial intelligence, then place a test call.",
      ]);
    }
  });

  it("deleting the key and confirmation for a configured external voice makes opening fail on the missing key without opening any component", async () => {
    const voice = pricedVoice();
    const made = await scene("pipeline-voice-key-gone", { engine: "openai-realtime" }, { pipeline: PIPELINE, synthesizer: { ...voice.synthesizer, keyless: false } });
    expect(await made.start().done).toMatchObject({ status: "refused", endReason: "engine_not_configured" });
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "call_refused")?.payload).toEqual({ reason: "engine_not_configured", engine: "pipeline", piece: "synthesizer", pieceId: "simulated", detail: "rejected" });
    expect(voice.speaks()).toBe(0);
    expect(fakeBrain?.requests).toHaveLength(0);
  });
});

// ---- 5c: as notas da 5b-2 (parecer da DESA-443) ----

describe("5b-2 notes (slice 5c)", { timeout: 120_000 }, () => {
  it("manually set simulated voice outside a test records call_refused with pipeline_piece_test_only before reading a key or opening a component", async () => {
    // Use a non-simulated transcription component so the refusal comes from voice, the second component
    // checked by the panel.
    const voice = pricedVoice();
    const ear = pricedTranscriber([]);
    const real = { ...ear.transcriber, id: "fala-de-verdade" };
    const made = await scene(
      "pipeline-test-only",
      { name: "Recepção", engine: "openai-realtime" },
      { pipeline: { ...PIPELINE, transcriber: "fala-de-verdade" }, transcriber: real, synthesizer: voice.synthesizer, simulatedPieces: false },
    );
    expect(await made.start().done).toMatchObject({ status: "refused", endReason: "pipeline_piece_test_only" });
    const events = await eventsOf(app, made.callId);
    expect(events.find((event) => event.kind === "call_refused")?.payload).toEqual({ reason: "pipeline_piece_test_only", engine: "pipeline", piece: "synthesizer", pieceId: "simulated" });
    expect(events.map((event) => event.kind)).not.toContain("call_answered");
    // No transcription, voice, prepared utterances, or brain session opened.
    expect(ear.sessions).toHaveLength(0);
    expect(voice.speaks()).toBe(0);
    expect(fakeBrain?.fetched()).toBe(0);
    expect(await piecesLedger(made.callId)).toEqual([]);
    expect((await notificationsOf(app, made.organizationId)).map((notice) => notice.body)).toEqual([
      "A call for Recepção was refused because the synthesizer (simulated) is simulated and only runs in tests. The call did not start, and the caller heard a failure tone. Choose a real component in the agent’s pipeline settings and place a test call.",
    ]);
  });

  it("simulated transcription outside a test is refused at the first component check", async () => {
    const ear = pricedTranscriber([]);
    const made = await scene("pipeline-test-only-ear", { engine: "openai-realtime" }, { pipeline: PIPELINE, transcriber: ear.transcriber, simulatedPieces: false });
    expect(await made.start().done).toMatchObject({ status: "refused", endReason: "pipeline_piece_test_only" });
    expect((await eventsOf(app, made.callId)).find((event) => event.kind === "call_refused")?.payload).toEqual({ reason: "pipeline_piece_test_only", engine: "pipeline", piece: "transcriber", pieceId: "simulated" });
    expect(ear.sessions).toHaveLength(0);
  });

  it("end_call with a farewell plays it without a new brain request and records only one measured request", async () => {
    const voice = pricedVoice();
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Era só isso, obrigado.", final: true }]);
    const made = await scene("pipeline-end-call-farewell", { engine: "openai-realtime", greeting: "Bom dia.", tools: ["end_call"] }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    const FAREWELL = "Foi um prazer! Tenha um ótimo dia.";
    fakeBrain?.reply([text("Por nada. "), tool("call_1", "end_call", JSON.stringify({ reason: "A pessoa se despediu.", farewell: FAREWELL })), usage(150, 20)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(100);
    await waitFor(async () => (await eventsOf(app, made.callId)).some((event) => event.kind === "transcript_agent" && event.payload.text === FAREWELL), "the farewell");
    made.harness.timers.fire(6000);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "end_call" });
    await settle();
    expect(fakeBrain?.fetched()).toBe(1);
    // The voice plays the goodbye once without requesting it from the brain.
    expect(voice.texts.filter((spoken) => spoken === FAREWELL)).toHaveLength(1);
    const agentLines = (await eventsOf(app, made.callId)).filter((event) => event.kind === "transcript_agent").map((event) => event.payload.text);
    expect(agentLines.filter((line) => line === FAREWELL)).toHaveLength(1);
    expect((await piecesLedger(made.callId)).filter((row) => row.engine === "brain:openai").map((row) => [row.input_tokens, row.output_tokens, row.cost_estimated])).toEqual([[150, 20, false]]);
  });

  it("end_call without a farewell makes no further brain request once the tool asks to end", async () => {
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "Pode desligar.", final: true }]);
    const made = await scene("pipeline-end-call", { engine: "openai-realtime", tools: ["end_call"] }, { pipeline: PIPELINE, transcriber: ear.transcriber });
    fakeBrain?.reply([tool("call_1", "end_call", JSON.stringify({ reason: "A pessoa pediu para desligar." })), usage(150, 20)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(100);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "end_call" });
    await settle();
    expect(fakeBrain?.fetched()).toBe(1);
    expect((await piecesLedger(made.callId)).filter((row) => row.engine === "brain:openai").map((row) => row.cost_estimated)).toEqual([false]);
  });

  it("sends no further brain request after a tool asks to transfer", async () => {
    const ear2 = pricedTranscriber([{ afterAudioMs: 100, text: "Quero falar com o financeiro.", final: true }]);
    const transferred = await scene("pipeline-transfer-no-ask", { engine: "openai-realtime", transferTo: "+5531988887777", tools: ["transfer_to_human"] }, { pipeline: PIPELINE, transcriber: ear2.transcriber });
    fakeBrain?.reply([tool("t1", "transfer_to_human", JSON.stringify({ reason: "financeiro", summary: "Segunda via." })), usage(20, 5)]);
    const second = transferred.start();
    await answered(transferred.callId);
    await waitFor(() => ear2.sessions.length === 1, "the transcriber to open");
    transferred.transport.callerAudio(100);
    expect(await second.done).toMatchObject({ status: "transferred" });
    await settle();
    expect(fakeBrain?.fetched()).toBe(1);
  });
});

// DESA-517: fixed utterances in the agent's language, using the engine that passes text to voice unchanged

describe("uses the pipeline agent's language for fixed session phrases (DESA-517)", { timeout: 120_000 }, () => {
  /** Fire the single stored guard timer. Its timeout is at least `atLeast` ms from the end of playback. Leave the one-hour maximum duration timer alone. */
  const fireTheOne = (made: Scene, atLeast: number): void => {
    const due = made.harness.timers.held().filter((delay) => delay >= atLeast && delay < 100_000);
    expect(due).toHaveLength(1);
    const delay = due[0] ?? 0;
    made.harness.clock.advance(delay);
    expect(made.harness.timers.fire(delay)).toBe(1);
  };

  for (const [language, spoken] of [["en-US", "en"], ["es-MX", "es"]] as const) {
    it(`${language}: during silence, voice receives the "ainda está aí?" prompt, second reminder, and goodbye in ${spoken}`, async () => {
      const voice = pricedVoice();
      const made = await scene(`pipeline-idle-${spoken}`, { engine: "openai-realtime", greeting: "Hello.", language, maxCallSeconds: 3600 }, { pipeline: PIPELINE, synthesizer: voice.synthesizer });
      const session = made.start();
      await answered(made.callId);
      // The greeting follows the recording notice, which operators write and which this task does not edit.
      await waitFor(() => voice.texts.some((said) => said.endsWith("Hello.")), "the greeting");
      await waitFor(() => made.harness.timers.held().some((delay) => delay >= IDLE_FIRST_MS && delay < 100_000), "the idle guard to arm");
      fireTheOne(made, IDLE_FIRST_MS);
      await waitFor(() => voice.texts.includes(IDLE_ASK[spoken]), "the first reminder");
      await waitFor(() => made.harness.timers.held().some((delay) => delay >= 8_000 && delay < 100_000), "the second step");
      fireTheOne(made, 8_000);
      await waitFor(() => voice.texts.includes(IDLE_ASK_AGAIN[spoken]), "the second reminder");
      await waitFor(() => made.harness.timers.held().some((delay) => delay >= 8_000 && delay < 100_000), "the last step");
      fireTheOne(made, 8_000);
      await waitFor(() => voice.texts.includes(IDLE_FAREWELL[spoken]), "the farewell");
      expect(voice.texts).not.toContain(IDLE_ASK["pt-BR"]);
      made.harness.timers.fire(6000);
      expect(await session.done).toMatchObject({ endReason: "caller_silent" });
    });

    it(`${language}: voice receives the duration-cap goodbye in ${spoken}`, async () => {
      const voice = pricedVoice();
      const made = await scene(`pipeline-max-duration-${spoken}`, { engine: "openai-realtime", language, maxCallSeconds: 45 }, { pipeline: PIPELINE, synthesizer: voice.synthesizer });
      const session = made.start();
      await answered(made.callId);
      made.harness.clock.advance(45_000);
      expect(made.harness.timers.fire(45_000)).toBe(1);
      await waitFor(() => voice.texts.includes(FAREWELL.maxDuration[spoken]), "the farewell");
      made.harness.timers.fire(6000);
      expect(await session.done).toMatchObject({ endReason: "max_duration" });
    });
  }

  it("en-US: if the agent stays silent after caller speech, voice receives the repeat prompt in English", async () => {
    const voice = pricedVoice();
    // Only one partial transcript. The guard ends the turn, and the brain responds without text, leaving the
    // agent silent.
    const ear = pricedTranscriber([{ afterAudioMs: 100, text: "I want to", final: false }]);
    const made = await scene("pipeline-ask-to-repeat-en", { engine: "openai-realtime", greeting: "Hello.", language: "en-US", maxCallSeconds: 3600 }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    fakeBrain?.reply([usage(20, 0)]);
    const session = made.start();
    await answered(made.callId);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    // The guard does not listen to the caller during the greeting. Advance the clock past the greeting,
    // whose audio armed "ainda está aí?".
    await waitFor(() => made.harness.timers.held().some((delay) => delay >= IDLE_FIRST_MS && delay < 100_000), "the greeting audio");
    made.harness.clock.advance(IDLE_FIRST_MS);
    made.transport.callerAudio(100);
    await waitFor(() => made.harness.timers.held().includes(AFTER_WORDS_MS), "the silence guard to arm");
    made.harness.clock.advance(AFTER_WORDS_MS);
    expect(made.harness.timers.fire(AFTER_WORDS_MS)).toBe(1);
    for (let round = 0; round < 2 && !voice.texts.includes(ASK_TO_REPEAT.en); round++) {
      await waitFor(() => made.harness.timers.held().includes(AFTER_CLOSE_MS), "the guard to wait for the answer");
      made.harness.clock.advance(AFTER_CLOSE_MS);
      made.harness.timers.fire(AFTER_CLOSE_MS);
      await settle();
    }
    await waitFor(() => voice.texts.includes(ASK_TO_REPEAT.en), "the request to repeat");
    expect(voice.texts).not.toContain(ASK_TO_REPEAT["pt-BR"]);
    made.transport.callerHangup();
    await session.done;
  });

  it("en-US at the cap: plays the prepared English farewell from opening without synthesizing a new one", async () => {
    const voice = pricedVoice();
    const ear = pricedTranscriber([{ afterAudioMs: 200, text: "I want to leave a message.", final: true }]);
    const made = await scene("pipeline-ceiling-en", { engine: "openai-realtime", greeting: "Hello.", language: "en-US", costCeilingCents: 50 }, { pipeline: PIPELINE, transcriber: ear.transcriber, synthesizer: voice.synthesizer });
    fakeBrain?.reply([text("Done."), usage(1_000_000, 10)]);
    const session = made.start();
    await answered(made.callId);
    // As falas prontas da abertura, já no idioma do agente.
    expect(voice.texts.slice(0, 2)).toEqual([PIPELINE_FAILURE_SPEECH.en, FAREWELL.costCeiling.en]);
    await waitFor(() => ear.sessions.length === 1, "the transcriber to open");
    made.transport.callerAudio(200);
    await waitFor(async () => (await kindsOf(app, made.callId)).includes("cost_ceiling_reached"), "the cost ceiling");
    const speaksAtCeiling = voice.speaks();
    await waitFor(async () => (await eventsOf(app, made.callId)).some((event) => event.kind === "transcript_agent" && event.payload.text === FAREWELL.costCeiling.en), "the farewell");
    made.harness.timers.fire(6000);
    expect(await session.done).toMatchObject({ status: "completed", endReason: "cost_ceiling" });
    expect(voice.speaks()).toBe(speaksAtCeiling);
    expect(voice.texts).not.toContain(FAREWELL.costCeiling["pt-BR"]);
  });

  it("es-MX with transfer: prepares the transfer prompt and both farewells in Spanish", async () => {
    const voice = pricedVoice();
    const made = await scene("pipeline-transfer-es", { engine: "openai-realtime", greeting: "Hola.", language: "es-MX", transferTo: "+5531988887777" }, { pipeline: PIPELINE, synthesizer: voice.synthesizer });
    const session = made.start();
    await answered(made.callId);
    expect(voice.texts.slice(0, 3)).toEqual([PIPELINE_TRANSFER_SPEECH.es, FAREWELL.costCeiling.es, FAREWELL.costCeilingTransfer.es]);
    made.transport.callerHangup();
    await session.done;
  });

  it("preserves Portuguese farewells and uses English when the requested language is unavailable", async () => {
    expect(FAREWELL.maxDuration["pt-BR"]).toBe("Esta ligação chegou ao tempo máximo e vou precisar encerrar. Se ainda precisar de algo, é só ligar de novo. Obrigado.");
    expect(FAREWELL.costCeiling["pt-BR"]).toBe(CEILING_FAREWELL);
    expect(FAREWELL.costCeilingTransfer["pt-BR"]).toBe(CEILING_TRANSFER_FAREWELL);
    const voice = pricedVoice();
    const made = await scene("pipeline-fr", { engine: "openai-realtime", language: "fr-FR" }, { pipeline: PIPELINE, synthesizer: voice.synthesizer });
    const session = made.start();
    await answered(made.callId);
    expect(voice.texts.slice(0, 2)).toEqual([PIPELINE_FAILURE_SPEECH.en, FAREWELL.costCeiling.en]);
    made.transport.callerHangup();
    await session.done;
  });
});
