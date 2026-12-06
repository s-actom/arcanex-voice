import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import openai from "../brains/openai";
import { BRAIN_TIMEOUT_MS, createPipelineEngine, PIPELINE_BRAIN_MAX_TOKENS, PIPELINE_BRAIN_RETRY_SPEECH, PIPELINE_FAILURE_SPEECH, PIPELINE_TRANSFER_SPEECH, restAfterPartial, TRANSCRIBER_CLOSE_MS } from "./pipeline";
import { FixedSpeechCache } from "../synthesis";
import { createSimulatedSynthesizer, toneFor } from "../synthesizers/simulated";
import { createSimulatedTranscriber, type SimulatedTranscription, type SimulatedTranscriptScript } from "../transcribers/simulated";
import type { Brain, BrainChatEvents } from "../brain";
import {
  KEY_CHECK_RESULTS,
  PipelineOpenError,
  PipelinePieceError,
  SynthesizerOpenError,
  TranscriberOpenError,
  type PieceUsageLine,
  type PipelineConnectOptions,
  type PipelinePieces,
  type Speech,
  type SpeechSynthesizer,
  type VoiceSession,
  type VoiceSessionConfig,
} from "../types";

// Run the actual OpenAI brain (`brains/openai`) with `fetch` redirected to a local stub.

type Step = { data: unknown } | { hold: Promise<void> };
type Reply = { status: number; body: string } | Step[];

/** The HTTP stub uses port 0 and responds with SSE chunks. `hold` keeps later chunks pending until the test releases them. */
async function startFakeBrain() {
  const replies: Reply[] = [];
  const requests: Array<{ messages: Array<Record<string, unknown>>; tools: unknown[]; maxCompletionTokens: unknown }> = [];
  const open = new Set<ServerResponse>();
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    request.on("end", () => {
      const body = JSON.parse(raw) as { messages: Array<Record<string, unknown>>; tools?: unknown[]; max_completion_tokens?: unknown };
      requests.push({ messages: body.messages, tools: body.tools ?? [], maxCompletionTokens: body.max_completion_tokens });
      const reply = replies.shift() ?? [{ data: { choices: [{ index: 0, delta: { content: "(sem roteiro)" } }] } }];
      if (!Array.isArray(reply)) {
        response.writeHead(reply.status, { "content-type": "application/json" }).end(reply.body);
        return;
      }
      open.add(response);
      response.writeHead(200, { "content-type": "text/event-stream" });
      void (async () => {
        for (const step of reply) {
          if ("hold" in step) await step.hold;
          else response.write(`data: ${JSON.stringify(step.data)}\n\n`);
        }
        response.end("data: [DONE]\n\n");
        open.delete(response);
      })();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fetch = ((url: string, init: RequestInit) => globalThis.fetch(url.replace("https://api.openai.com", base), init)) as typeof globalThis.fetch;
  return {
    fetch,
    requests,
    reply: (...next: Reply[]) => void replies.push(...next),
    async stop() {
      for (const response of open) response.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const text = (content: string) => ({ data: { choices: [{ index: 0, delta: { content } }] } });
const usage = (prompt: number, completion: number) => ({ data: { choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } } });
const tool = (id: string, name: string, args: string) => ({
  data: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: args } }] }, finish_reason: "tool_calls" }] },
});
const gate = () => {
  let release = (): void => undefined;
  const hold = new Promise<void>((resolve) => (release = resolve));
  return { hold: { hold }, release };
};

// ---- a voz: a simulada, contada ----

/** The simulated voice records every `speak`, text submission, and `end` requested by the session. */
function countedVoice(base: SpeechSynthesizer = createSimulatedSynthesizer()) {
  const log: string[] = [];
  const speeches: Speech[] = [];
  let keyChecks = 0;
  const synthesizer: SpeechSynthesizer = {
    ...base,
    async checkKey(apiKey, options) {
      keyChecks += 1;
      return base.checkKey(apiKey, options);
    },
    async speak(config, apiKey, options) {
      const speech = await base.speak(config, apiKey, options);
      const n = speeches.push(speech);
      log.push(`open ${n}`);
      return {
        on: (event, handler) => speech.on(event, handler),
        push: (value, opts) => {
          log.push(`push ${n} ${JSON.stringify(value)}${opts?.flush ? " flush" : ""}`);
          speech.push(value, opts);
        },
        end: () => {
          log.push(`end ${n}`);
          speech.end();
        },
        cancel: () => {
          log.push(`cancel ${n}`);
          speech.cancel();
        },
      };
    },
  };
  return { synthesizer, log, opens: () => speeches.length, keyChecks: () => keyChecks };
}

// Pipeline session helpers.

const ORG = "org-a";
const FRAME = Buffer.alloc(320); // 20 ms de PCM16 a 8 kHz
const config: VoiceSessionConfig = {
  instructions: "Você é a recepção da clínica.",
  language: "pt-BR",
  tools: [{ name: "agendar", description: "Marca um horário.", parameters: { type: "object", properties: { dia: { type: "string" } } } }],
};

/** Wait for loopback network events and `setImmediate` without host time, up to 2000 event-loop turns. */
async function until(condition: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 2000; turn++) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`não aconteceu: ${what}`);
}

function record(session: VoiceSession) {
  const events: string[] = [];
  const pieceUsage: PieceUsageLine[] = [];
  const errors: Error[] = [];
  const toolCalls: Array<{ id: string; name: string; args: unknown }> = [];
  let audioBytes = 0;
  const audio: Buffer[] = [];
  session.on("transcript", (turn) => events.push(`${turn.speaker}: ${turn.text}`));
  session.on("audio", (pcm) => {
    audioBytes += pcm.length;
    audio.push(pcm);
  });
  session.on("callerActivity", () => events.push("activity"));
  session.on("callerTurnEnded", ({ source }) => events.push(`turn ended (${source})`));
  session.on("toolCall", (call) => {
    toolCalls.push(call);
    events.push(`tool ${call.name} ${JSON.stringify(call.args)}`);
  });
  session.on("pieceUsage", (line) => pieceUsage.push(line));
  session.on("error", (error) => {
    errors.push(error);
    events.push(`error ${error instanceof PipelinePieceError ? `${error.piece} ${error.reason} ${error.fatal ? "fatal" : "segue"}` : error.message}`);
  });
  session.on("closed", (reason) => events.push(`closed ${reason}`));
  return { events, pieceUsage, errors, toolCalls, audio, audioBytes: () => audioBytes };
}

/** Emit an unscripted event from the transcriber, such as a standalone `error` or `closed`. */
function emitOn(session: SimulatedTranscription | undefined, event: "error" | "closed", value: unknown): void {
  if (!session) throw new Error("a transcrição não abriu");
  (session as unknown as { emit(event: string, value: unknown): void }).emit(event, value);
}

/** Send `ms` of caller audio in 20 ms frames. */
function speak(session: VoiceSession, ms: number): void {
  for (let sent = 0; sent < ms; sent += 20) session.sendAudio(FRAME);
}

let brain: Awaited<ReturnType<typeof startFakeBrain>> | undefined;
afterEach(async () => {
  await brain?.stop();
  brain = undefined;
});

function piecesOf(voice: SpeechSynthesizer, script: SimulatedTranscriptScript, overrides: Partial<PipelinePieces> = {}): PipelinePieces {
  return {
    transcriber: { piece: createSimulatedTranscriber({ script }), apiKey: "" },
    brain: { piece: openai, apiKey: "chave-inventada-do-teste", model: "gpt-5-nano", price: { centsPerMillionInputTokens: 5, centsPerMillionOutputTokens: 40, source: "teste", checkedOn: "2026-11-23" } },
    synthesizer: { piece: voice, apiKey: "", voiceId: "simulated" },
    ...overrides,
  };
}

async function open(pieces: PipelinePieces, extra: Partial<PipelineConnectOptions> = {}, cache = new FixedSpeechCache(), sessionConfig: VoiceSessionConfig = config) {
  if (!brain) throw new Error("sem cérebro");
  const engine = createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: cache });
  const session = await engine.connect(sessionConfig, "", { pieces, organizationId: ORG, ...extra });
  return { session, log: record(session) };
}

const THREE_TURNS: SimulatedTranscriptScript = [
  { afterAudioMs: 100, text: "Oi, bom" },
  { afterAudioMs: 200, text: "Oi, bom dia.", final: true },
  { afterAudioMs: 400, text: "Quero marcar para terça.", final: true },
  { afterAudioMs: 600, text: "Obrigado, tchau.", final: true },
];

describe("pipeline acceptance (slice 3a)", () => {
  it("streams three turns with a tool in the middle, produces audio before the whole brain reply arrives, and emits pieceUsage for every component", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    const first = gate();
    const afterTool = gate();
    const last = gate();
    brain.reply(
      [text("Bom dia! "), first.hold, text("Como posso ajudar?"), usage(30, 6)],
      [tool("c1", "agendar", '{"dia":"terça"}'), usage(40, 5)],
      [text("Marquei para terça. "), afterTool.hold, text("Mais alguma coisa?"), usage(60, 7)],
      [text("Até logo! "), last.hold, text("Obrigado pela ligação."), usage(70, 5)],
    );
    const { session, log } = await open(piecesOf(voice.synthesizer, THREE_TURNS));
    const fixedOpens = voice.opens(); // Prepared failure prompt from connect.

    // Turn 1: the partial signals activity and the final reaches the brain.
    speak(session, 200);
    await until(() => voice.opens() > fixedOpens, "a voz abrir no primeiro texto do cérebro");
    await until(() => log.audioBytes() > 0, "o primeiro áudio");
    // The brain has paused mid-response, but first-sentence audio has already played.
    expect(log.audioBytes()).toBe(toneFor([..."Bom dia! "].length).length);
    expect(log.events).not.toContain("agent: Bom dia! Como posso ajudar?");
    first.release();
    await until(() => log.events.includes("agent: Bom dia! Como posso ajudar?"), "o fim da resposta 1");

    // Turn 2: the brain requests a tool and its result starts another brain request.
    speak(session, 200);
    await until(() => log.toolCalls.length === 1, "a ferramenta");
    expect(log.toolCalls[0]).toEqual({ id: "c1", name: "agendar", args: { dia: "terça" } });
    const beforeTool = log.audioBytes();
    session.sendToolResult("c1", { ok: true, quando: "terça 10h" });
    await until(() => log.audioBytes() > beforeTool, "o áudio depois da ferramenta");
    expect(log.events).not.toContain("agent: Marquei para terça. Mais alguma coisa?");
    afterTool.release();
    await until(() => log.events.includes("agent: Marquei para terça. Mais alguma coisa?"), "o fim da resposta 2");

    // Turno 3.
    const beforeLast = log.audioBytes();
    speak(session, 200);
    await until(() => log.audioBytes() > beforeLast, "o áudio do turno 3");
    expect(log.events).not.toContain("agent: Até logo! Obrigado pela ligação.");
    last.release();
    await until(() => log.events.includes("agent: Até logo! Obrigado pela ligação."), "o fim da resposta 3");
    await until(() => log.pieceUsage.filter((line) => line.piece === "brain").length === 4, "o consumo dos 4 pedidos");
    // Every flushed chunk becomes its test tone. Hang up only after the final utterance plays fully.
    const chunks = ["Bom dia! ", "Como posso ajudar?", "Marquei para terça. ", "Mais alguma coisa?", "Até logo! ", "Obrigado pela ligação."];
    const allAudio = chunks.reduce((sum, chunk) => sum + toneFor([...chunk].length).length, 0);
    await until(() => log.audioBytes() === allAudio, "o áudio inteiro das três respostas");
    await until(() => voice.log.includes("end 4"), "o fim da última fala");
    await session.close();

    expect(log.events.filter((event) => !event.startsWith("activity"))).toEqual([
      "turn ended (transcript)",
      "user: Oi, bom dia.",
      "agent: Bom dia! Como posso ajudar?",
      "turn ended (transcript)",
      "user: Quero marcar para terça.",
      'tool agendar {"dia":"terça"}',
      "agent: Marquei para terça. Mais alguma coisa?",
      "turn ended (transcript)",
      "user: Obrigado, tchau.",
      "agent: Até logo! Obrigado pela ligação.",
      "closed client",
    ]);
    expect(log.errors).toEqual([]);

    // History sent to the brain: instructions, utterances, requested tool, and tool result.
    expect(brain.requests).toHaveLength(4);
    expect(brain.requests[3]?.messages).toEqual([
      { role: "system", content: config.instructions },
      { role: "user", content: "Oi, bom dia." },
      { role: "assistant", content: "Bom dia! Como posso ajudar?" },
      { role: "user", content: "Quero marcar para terça." },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "agendar", arguments: '{"dia":"terça"}' } }] },
      { role: "tool", tool_call_id: "c1", content: '{"ok":true,"quando":"terça 10h"}' },
      { role: "assistant", content: "Marquei para terça. Mais alguma coisa?" },
      { role: "user", content: "Obrigado, tchau." },
    ]);
    expect(brain.requests[0]?.tools).toHaveLength(1);

    // Each component emits its own usage with its own pricing.
    const brainLines = log.pieceUsage.filter((line) => line.piece === "brain");
    expect(brainLines[0]).toEqual({ piece: "brain", id: "openai", model: "gpt-5-nano", usage: { inputTokens: 30, cachedInputTokens: 0, outputTokens: 6 }, costMicrocents: 390, estimated: false });
    const voiceLines = log.pieceUsage.filter((line) => line.piece === "synthesizer");
    expect(voiceLines[0]).toMatchObject({ piece: "synthesizer", id: "simulated", model: "simulated", characters: [...PIPELINE_FAILURE_SPEECH["pt-BR"]].length, estimated: true });
    const spoken = ["Bom dia! Como posso ajudar?", "Marquei para terça. Mais alguma coisa?", "Até logo! Obrigado pela ligação."].join("");
    expect(voiceLines.slice(1).reduce((sum, line) => sum + (line.characters ?? 0), 0)).toBe([...spoken].length);
    expect(log.pieceUsage.filter((line) => line.piece === "transcriber")).toEqual([{ piece: "transcriber", id: "simulated", usage: { seconds: 0.6 }, costMicrocents: 0, estimated: false }]);

    // The voice receives each text chunk promptly, flushes at sentence ends, and opens and closes speech for
    // each response.
    expect(voice.log.filter((line) => !line.startsWith("push 1") && !line.startsWith("open 1") && !line.startsWith("end 1"))).toEqual([
      "open 2",
      'push 2 "Bom dia! " flush',
      'push 2 "Como posso ajudar?" flush',
      "end 2",
      "open 3",
      'push 3 "Marquei para terça. " flush',
      'push 3 "Mais alguma coisa?" flush',
      "end 3",
      "open 4",
      'push 4 "Até logo! " flush',
      'push 4 "Obrigado pela ligação." flush',
      "end 4",
    ]);
  });
});

describe("pipeline: an open synthesis session becomes idle (inactivity_timeout)", () => {
  it("opens speech on the first brain text, closes it at the end, and keeps no speech open during a tool call", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    const slow = gate();
    brain.reply([slow.hold, text("Pronto."), usage(10, 2)], [tool("c9", "agendar", "{}"), usage(10, 2)]);
    const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }, { afterAudioMs: 40, text: "Marca.", final: true }]));
    const fixedOpens = voice.opens();
    speak(session, 20);
    await until(() => brain?.requests.length === 1, "o pedido ao cérebro");
    // The brain is still thinking, with no voice session open while it waits.
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(voice.opens()).toBe(fixedOpens);
    slow.release();
    await until(() => voice.log.includes(`end ${fixedOpens + 1}`), "a fala fechar no fim da resposta");
    expect(voice.opens()).toBe(fixedOpens + 1);

    // A tool-only round opens no speech. The tool runs with no synthesis active.
    speak(session, 20);
    await until(() => log.toolCalls.length === 1, "a ferramenta");
    expect(voice.opens()).toBe(fixedOpens + 1);
    // The brain deadline expires before ElevenLabs’s 20 s idle timeout.
    expect(BRAIN_TIMEOUT_MS).toBeLessThan(20_000);
    await session.close();
  });
});

describe("pipeline say, guide, and guard-driven turn end", () => {
  it("`say` sends directly to the voice, and a cached fixed utterance plays without opening synthesis", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    const farewell = "Preciso encerrar esta ligação agora.";
    const { session, log } = await open(piecesOf(voice.synthesizer, []), { fixedSpeech: [farewell] });
    const fixedOpens = voice.opens();
    expect(fixedOpens).toBe(2);
    session.say("Esta ligação é gravada.");
    await until(() => voice.log.includes(`end ${fixedOpens + 1}`), "a fala do say");
    await until(() => log.audioBytes() === toneFor([..."Esta ligação é gravada."].length).length, "o áudio do say");
    expect(brain.requests).toHaveLength(0);

    const before = log.audioBytes();
    session.say(farewell);
    await until(() => log.audioBytes() > before, "a despedida pronta");
    expect(log.audioBytes() - before).toBe(toneFor([...farewell].length).length);
    expect(voice.opens()).toBe(fixedOpens + 1);
    expect(log.events).toEqual(["agent: Esta ligação é gravada.", `agent: ${farewell}`]);
    await session.close();
  });

  it("`guide` adds a system message to the next request without speaking it", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    brain.reply([text("Certo."), usage(10, 2)]);
    const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }]));
    session.guide?.("Quem ligou já é cliente.");
    expect(log.events).toEqual([]);
    speak(session, 20);
    await until(() => brain?.requests.length === 1, "o pedido");
    expect(brain.requests[0]?.messages).toEqual([
      { role: "system", content: config.instructions },
      { role: "user", content: "Oi." },
      { role: "system", content: "Quem ligou já é cliente." },
    ]);
    await until(() => log.events.includes("agent: Certo."), "a resposta");
    await session.close();
  });

  it("`closeCallerTurn` uses the last partial when no final arrived and ignores an identical late final as a duplicate turn", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    brain.reply([text("Pois não."), usage(10, 2)]);
    const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Quero falar com" }, { afterAudioMs: 40, text: "Quero falar com", final: true }]));
    expect(session.closeCallerTurn()).toBe(false);
    speak(session, 20);
    await until(() => log.events.includes("activity"), "o parcial");
    expect(session.closeCallerTurn()).toBe(true);
    await until(() => log.events.includes("agent: Pois não."), "a resposta ao parcial");
    speak(session, 20);
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(brain.requests).toHaveLength(1);
    expect(log.events.filter((event) => event.startsWith("user:"))).toEqual(["user: Quero falar com"]);
    await session.close();
  });

  it("when a late final extends the partial used by `closeCallerTurn`, turns only the remaining text into a new request without losing words", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    brain.reply([text("Pois não."), usage(10, 2)], [text("Vou chamar a Ana."), usage(12, 3)]);
    const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Quero falar com" }, { afterAudioMs: 40, text: "Quero falar com a Ana.", final: true }]));
    speak(session, 20);
    await until(() => log.events.includes("activity"), "o parcial");
    expect(session.closeCallerTurn()).toBe(true);
    speak(session, 20);
    await until(() => log.events.includes("agent: Vou chamar a Ana."), "a resposta ao resto");
    expect(log.events.filter((event) => event.startsWith("user:"))).toEqual(["user: Quero falar com", "user: a Ana."]);
    expect(brain.requests).toHaveLength(2);
    expect(brain.requests[1]?.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["Quero falar com", "a Ana."]);
    await session.close();
  });

  it("if the partial used by `closeCallerTurn` ends inside a word, sends the remainder from the word’s beginning", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    brain.reply([text("Pois não."), usage(10, 2)], [text("Vou chamar a Ana."), usage(12, 3)]);
    const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Quero falar co" }, { afterAudioMs: 40, text: "Quero falar com a Ana.", final: true }]));
    speak(session, 20);
    await until(() => log.events.includes("activity"), "o parcial");
    expect(session.closeCallerTurn()).toBe(true);
    speak(session, 20);
    await until(() => log.events.includes("agent: Vou chamar a Ana."), "a resposta ao resto");
    expect(log.events.filter((event) => event.startsWith("user:"))).toEqual(["user: Quero falar co", "user: com a Ana."]);
    expect(brain.requests[1]?.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["Quero falar co", "com a Ana."]);
    await session.close();
  });

  it("`restAfterPartial` starts at a word boundary across accents, digits, hyphens, and apostrophes", () => {
    // If the cut was mid-word, resume from that word’s beginning.
    expect(restAfterPartial("Quero falar co", "Quero falar com a Ana.")).toBe("com a Ana.");
    expect(restAfterPartial("Quero falar com a Jo", "Quero falar com a Joana, por favor.")).toBe("Joana, por favor.");
    expect(restAfterPartial("É sobre a ligaç", "É sobre a ligação de ontem.")).toBe("ligação de ontem.");
    expect(restAfterPartial("O pedido 12", "O pedido 1234 atrasou.")).toBe("1234 atrasou.");
    expect(restAfterPartial("Esqueci o guarda", "Esqueci o guarda-chuva aqui.")).toBe("guarda-chuva aqui.");
    expect(restAfterPartial("Esqueci o guarda-", "Esqueci o guarda-chuva aqui.")).toBe("guarda-chuva aqui.");
    expect(restAfterPartial("Um copo d", "Um copo d'água gelada.")).toBe("d'água gelada.");
    // A combining accent in NFD belongs to the preceding letter.
    expect(restAfterPartial("Falar com o Jose", "Falar com o Jose\u0301 agora.")).toBe("Jose\u0301 agora.");
    // At a word boundary, accept spaces or punctuation on either side.
    expect(restAfterPartial("Quero falar com", "Quero falar com a Ana.")).toBe("a Ana.");
    expect(restAfterPartial("Quero falar com", "Quero falar com, por favor, a Ana.")).toBe("por favor, a Ana.");
    expect(restAfterPartial("Sim", "Sim. ¿Y usted?")).toBe("¿Y usted?");
    expect(restAfterPartial("Sim.", "Sim. Pode ser.")).toBe("Pode ser.");
    expect(restAfterPartial("Sim -", "Sim - claro.")).toBe("claro.");
    expect(restAfterPartial("Quero falar com", "Quero falar com")).toBe("");
  });

  it("`restAfterPartial` treats a final that only completes a cut word as no new turn with or without punctuation", () => {
    expect(restAfterPartial("Quero marca", "Quero marcar.")).toBe("");
    expect(restAfterPartial("Quero com", "Quero comprar.")).toBe("");
    expect(restAfterPartial("Quero marca", "Quero marcar")).toBe("");
    expect(restAfterPartial("Quero marca", "Quero marcar?!")).toBe("");
    expect(restAfterPartial("Quero falar com a Jo", "Quero falar com a Joana.")).toBe("");
    expect(restAfterPartial("Esqueci o guarda", "Esqueci o guarda-chuva.")).toBe("");
    expect(restAfterPartial("Um copo d", "Um copo d'água…")).toBe("");
    expect(restAfterPartial("Falar com o Jose", "Falar com o Jose\u0301.")).toBe("");
    // Another word after the completed one is new speech.
    expect(restAfterPartial("Quero marca", "Quero marcar hoje.")).toBe("marcar hoje.");
  });

  it("a final that only completes the word truncated by `closeCallerTurn` does not start a second turn", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    brain.reply([text("Pois não."), usage(10, 2)]);
    const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Quero marca" }, { afterAudioMs: 40, text: "Quero marcar.", final: true }]));
    speak(session, 20);
    await until(() => log.events.includes("activity"), "o parcial");
    expect(session.closeCallerTurn()).toBe(true);
    await until(() => log.events.includes("agent: Pois não."), "a resposta ao parcial");
    speak(session, 20);
    for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(brain.requests).toHaveLength(1);
    expect(log.events.filter((event) => event.startsWith("user:"))).toEqual(["user: Quero marca"]);
    await session.close();
  });
});

describe("pipeline fixed-utterance cache is isolated by organization", () => {
  it("organizations sharing a voiceId synthesize and pay separately, while a second call within an organization reuses its cache", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    const cache = new FixedSpeechCache();
    const engine = createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: cache });
    const connect = async (organizationId: string) => {
      const session = await engine.connect(config, "", { pieces: piecesOf(voice.synthesizer, []), organizationId, fixedSpeech: ["Tchau."] });
      const log = record(session);
      await new Promise((resolve) => setImmediate(resolve));
      await session.close();
      return log.pieceUsage.filter((line) => line.piece === "synthesizer").reduce((sum, line) => sum + (line.characters ?? 0), 0);
    };
    const paid = [...PIPELINE_FAILURE_SPEECH["pt-BR"]].length + [..."Tchau."].length;
    expect(await connect("org-a")).toBe(paid);
    expect(voice.opens()).toBe(2);
    expect(await connect("org-b")).toBe(paid);
    expect(voice.opens()).toBe(4);
    // A repeat call for the same organization uses cached audio without new synthesis or cost, while still
    // checking the key.
    expect(await connect("org-a")).toBe(0);
    expect(voice.opens()).toBe(4);
    expect(voice.keyChecks()).toBe(1);
  });

  it("neither organization plays the other’s cached utterance and each hears its own voice", async () => {
    brain = await startFakeBrain();
    const cache = new FixedSpeechCache();
    // Both accounts use the same `voiceId`, but each returns different audio.
    const voiceOf = (fill: number): SpeechSynthesizer => {
      const base = createSimulatedSynthesizer();
      return {
        ...base,
        async speak(c, k, o) {
          const speech = await base.speak(c, k, o);
          return {
            ...speech,
            on: (event, handler) => (event === "audio" ? speech.on("audio", (pcm) => (handler as (b: Buffer) => void)(Buffer.alloc(pcm.length, fill))) : speech.on(event, handler)),
            push: (t, f) => speech.push(t, f),
            end: () => speech.end(),
            cancel: () => speech.cancel(),
          };
        },
      };
    };
    const engine = createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: cache });
    const heard: Buffer[] = [];
    for (const [organizationId, fill] of [["org-a", 1], ["org-b", 2]] as const) {
      const session = await engine.connect(config, "", { pieces: piecesOf(voiceOf(fill), []), organizationId, fixedSpeech: ["Tchau."] });
      session.on("audio", (pcm) => heard.push(pcm));
      session.say("Tchau.");
      await until(() => heard.length === (organizationId === "org-a" ? 1 : 2), "a despedida");
      await session.close();
    }
    expect(heard[0]?.every((byte) => byte === 1)).toBe(true);
    expect(heard[1]?.every((byte) => byte === 2)).toBe(true);
  });
});

describe("pipeline Failure behavior (3.4) keeps callers from hearing silence", () => {
  it("mid-call transcription error and closure plays the prepared failure prompt and identifies the failing component", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, fail: "o serviço caiu" }]));
    speak(session, 20);
    await until(() => log.events.includes("closed failed"), "o fim");
    // Standalone `error` warns. A subsequent `closed` ends the call and supplies the reason.
    expect(log.events).toEqual(["error transcriber unreachable segue", `agent: ${PIPELINE_FAILURE_SPEECH["pt-BR"]}`, "error transcriber unreachable fatal", "closed failed"]);
    expect(log.audioBytes()).toBe(toneFor([...PIPELINE_FAILURE_SPEECH["pt-BR"]].length).length);
    expect(log.errors[1]).toMatchObject({ piece: "transcriber", pieceId: "simulated", fatal: true });
  });

  it("transcription error without closed emits a warning and keeps the conversation going", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Pois não."), usage(10, 2)]);
    const voice = countedVoice();
    let heard: SimulatedTranscription | undefined;
    const transcriber = createSimulatedTranscriber({ script: [{ afterAudioMs: 40, text: "Quero marcar.", final: true }], onSession: (opened) => (heard = opened) });
    const { session, log } = await open(piecesOf(voice.synthesizer, [], { transcriber: { piece: transcriber, apiKey: "" } }));
    emitOn(heard, "error", new TranscriberOpenError("rate_limited", "deepgram: 429 Too Many Requests"));
    speak(session, 40);
    await until(() => log.events.includes("agent: Pois não."), "a resposta depois do aviso");
    expect(log.events.filter((event) => event !== "activity")).toEqual(["error transcriber rate_limited segue", "turn ended (transcript)", "user: Quero marcar.", "agent: Pois não."]);
    expect(log.events).not.toContain("closed failed");
    expect(log.errors[0]).toMatchObject({ piece: "transcriber", reason: "rate_limited", fatal: false });
    await session.close();
  });

  it("a discarded final vocabulary echo emits `transcriptDiscarded` without a turn boundary, and subsequent real speech starts a turn (DESA-588)", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Pois não."), usage(10, 2)]);
    const voice = countedVoice();
    let heard: SimulatedTranscription | undefined;
    const transcriber = createSimulatedTranscriber({ script: [], onSession: (opened) => (heard = opened) });
    const { session, log } = await open(piecesOf(voice.synthesizer, [], { transcriber: { piece: transcriber, apiKey: "" } }));
    session.on("transcriptDiscarded", (discarded) => log.events.push(`discarded ${discarded.reason} ${discarded.words}`));
    const piece = (value: object) => (heard as unknown as { emit(event: string, value: unknown): void }).emit("piece", { alternatives: [], ...value });
    speak(session, 20);
    piece({ text: "Helena, Clínica Aurélia, ", final: false, endMs: 100 });
    piece({ text: "", final: true, endMs: 2000, discarded: { reason: "echoed_vocabulary", words: 7 } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(brain.requests).toEqual([]);
    expect(log.events).toEqual(["activity", "discarded echoed_vocabulary 7"]);
    piece({ text: "Quero marcar.", final: true, endMs: 3000 });
    await until(() => log.events.includes("agent: Pois não."), "a resposta à fala real");
    expect(log.events.filter((event) => event !== "activity")).toEqual(["discarded echoed_vocabulary 7", "turn ended (transcript)", "user: Quero marcar.", "agent: Pois não."]);
    expect(brain.requests).toHaveLength(1);
    expect(brain.requests[0]?.messages.filter((message) => message.role === "user")).toEqual([{ role: "user", content: "Quero marcar." }]);
    await session.close();
  });

  it("after discarding an echoed final, `closeCallerTurn()` has no pending partial to close and does not call the brain (DESA-588, C4)", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Pois não."), usage(10, 2)]);
    const voice = countedVoice();
    let heard: SimulatedTranscription | undefined;
    const transcriber = createSimulatedTranscriber({ script: [], onSession: (opened) => (heard = opened) });
    const { session } = await open(piecesOf(voice.synthesizer, [], { transcriber: { piece: transcriber, apiKey: "" } }));
    const piece = (value: object) => (heard as unknown as { emit(event: string, value: unknown): void }).emit("piece", { alternatives: [], ...value });
    speak(session, 20);
    piece({ text: "Helena, Clínica Aurélia, ", final: false, endMs: 100 });
    piece({ text: "", final: true, endMs: 2000, discarded: { reason: "echoed_vocabulary", words: 7 } });
    expect(session.closeCallerTurn()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(brain.requests).toEqual([]);
    await session.close();
  });

  it("a mid-call typed TranscriberOpenError sets the reason on the following closed event", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    let heard: SimulatedTranscription | undefined;
    const transcriber = createSimulatedTranscriber({ script: [], onSession: (opened) => (heard = opened) });
    const { log } = await open(piecesOf(voice.synthesizer, [], { transcriber: { piece: transcriber, apiKey: "" } }));
    emitOn(heard, "error", new TranscriberOpenError("no_credit", "deepgram: quota exceeded for this project"));
    emitOn(heard, "closed", "failed");
    await until(() => log.events.includes("closed failed"), "o fim");
    expect(log.events).toEqual(["error transcriber no_credit segue", `agent: ${PIPELINE_FAILURE_SPEECH["pt-BR"]}`, "error transcriber no_credit fatal", "closed failed"]);
    // Keep the provider text only in the log message.
    expect(log.errors[1]?.message).toContain("quota exceeded");
  });

  it("closed without an earlier error is fatal with reason unreachable", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    let heard: SimulatedTranscription | undefined;
    const transcriber = createSimulatedTranscriber({ script: [], onSession: (opened) => (heard = opened) });
    const { log } = await open(piecesOf(voice.synthesizer, [], { transcriber: { piece: transcriber, apiKey: "" } }));
    emitOn(heard, "closed", "failed");
    await until(() => log.events.includes("closed failed"), "o fim");
    expect(log.events).toEqual([`agent: ${PIPELINE_FAILURE_SPEECH["pt-BR"]}`, "error transcriber unreachable fatal", "closed failed"]);
  });

  it("voice failure during speech plays the prepared prompt without live synthesis", async () => {
    brain = await startFakeBrain();
    // The brain stalls mid-response and the voice fails while the brain is still speaking.
    const stuck = gate();
    brain.reply([text("Vou ver isso. "), stuck.hold, text("Um instante."), usage(10, 4)]);
    const base = createSimulatedSynthesizer();
    let opened = 0;
    const breaking: SpeechSynthesizer = {
      ...base,
      async speak(c, k, o) {
        const speech = await base.speak(c, k, o);
        opened += 1;
        if (opened === 1) return speech; // Prepared failure prompt from connect.
        const handlers: Array<(error: Error) => void> = [];
        return {
          on: (event, handler) => (event === "error" ? handlers.push(handler as (error: Error) => void) : speech.on(event, handler)),
          push: () => queueMicrotask(() => handlers.forEach((handler) => handler(new SynthesizerOpenError("no_credit", "elevenlabs: quota_exceeded")))),
          end: () => undefined,
          cancel: () => speech.cancel(),
        };
      },
    };
    const { session, log } = await open(piecesOf(breaking, [{ afterAudioMs: 20, text: "Oi.", final: true }]));
    speak(session, 20);
    await until(() => log.events.includes("closed failed"), "o fim");
    expect(log.events.filter((event) => event !== "activity")).toEqual(["turn ended (transcript)", "user: Oi.", `agent: ${PIPELINE_FAILURE_SPEECH["pt-BR"]}`, "error synthesizer no_credit fatal", "closed failed"]);
    expect(log.audioBytes()).toBe(toneFor([...PIPELINE_FAILURE_SPEECH["pt-BR"]].length).length);
    expect(log.errors[0]?.message).not.toContain("chave");
  });

  it("after voice failure, emits transcription usage before `closed`, even if the component returns usage asynchronously after close()", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Oi!"), usage(10, 1)]);
    const base = createSimulatedSynthesizer();
    let opened = 0;
    const breaking: SpeechSynthesizer = {
      ...base,
      async speak(c, k, o) {
        opened += 1;
        if (opened === 1) return base.speak(c, k, o); // Prepared failure prompt from connect.
        throw new SynthesizerOpenError("no_credit", "elevenlabs: quota_exceeded");
      },
    };
    // A real component closes over the network, so final usage can arrive after calling close().
    const transcriber = createSimulatedTranscriber({
      script: [{ afterAudioMs: 20, text: "Oi.", final: true }],
      onSession: (session) => {
        const close = session.close.bind(session);
        session.close = async () => {
          await new Promise((resolve) => setImmediate(resolve));
          await close();
        };
      },
    });
    const { session, log } = await open(piecesOf(breaking, [], { transcriber: { piece: transcriber, apiKey: "" } }));
    const order: string[] = [];
    session.on("pieceUsage", (line) => order.push(`usage ${line.piece}`));
    session.on("closed", (reason) => order.push(`closed ${reason}`));
    speak(session, 20);
    await until(() => log.events.includes("closed failed"), "o fim");
    expect(order.filter((step) => step === "usage transcriber" || step.startsWith("closed"))).toEqual(["usage transcriber", "closed failed"]);
    expect(log.pieceUsage.find((line) => line.piece === "transcriber")?.usage.seconds).toBeCloseTo(0.02);
  });

  it("voice failure with a transcriber that never closes emits `closed` on deadline instead of hanging", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Oi!"), usage(10, 1)]);
    const base = createSimulatedSynthesizer();
    let opened = 0;
    const breaking: SpeechSynthesizer = {
      ...base,
      async speak(c, k, o) {
        opened += 1;
        if (opened === 1) return base.speak(c, k, o);
        throw new SynthesizerOpenError("no_credit", "elevenlabs: quota_exceeded");
      },
    };
    const transcriber = createSimulatedTranscriber({
      script: [{ afterAudioMs: 20, text: "Oi.", final: true }],
      onSession: (session) => void (session.close = () => new Promise<void>(() => undefined)),
    });
    const { session, log } = await open(piecesOf(breaking, [], { transcriber: { piece: transcriber, apiKey: "" } }));
    speak(session, 20);
    await until(() => log.events.includes("error synthesizer no_credit fatal"), "a falha");
    // `closed` waits for transcription shutdown. When shutdown hangs, only the deadline releases it.
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(log.events).not.toContain("closed failed");
    await new Promise((resolve) => setTimeout(resolve, TRANSCRIBER_CLOSE_MS + 200));
    expect(log.events).toContain("closed failed");
  });

  it("failure to open a live synthesis session also plays the prepared prompt", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Oi!"), usage(10, 1)]);
    const base = createSimulatedSynthesizer();
    let opened = 0;
    const refusing: SpeechSynthesizer = {
      ...base,
      async speak(c, k, o) {
        opened += 1;
        if (opened > 1) throw new SynthesizerOpenError("rate_limited", "elevenlabs: 429");
        return base.speak(c, k, o);
      },
    };
    const { session, log } = await open(piecesOf(refusing, [{ afterAudioMs: 20, text: "Oi.", final: true }]));
    speak(session, 20);
    await until(() => log.events.includes("closed failed"), "o fim");
    expect(log.events.slice(-3)).toEqual([`agent: ${PIPELINE_FAILURE_SPEECH["pt-BR"]}`, "error synthesizer rate_limited fatal", "closed failed"]);
    expect(log.audioBytes()).toBe(toneFor([...PIPELINE_FAILURE_SPEECH["pt-BR"]].length).length);
  });

  it("one brain failure asks the caller to repeat and continues, while two consecutive failures play the failure prompt", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    brain.reply({ status: 500, body: "{}" }, { status: 503, body: "{}" });
    const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }, { afterAudioMs: 40, text: "Oi?", final: true }]));
    speak(session, 20);
    await until(() => log.events.includes(`agent: ${PIPELINE_BRAIN_RETRY_SPEECH["pt-BR"]}`), "o pedido de repetir");
    await until(() => log.audioBytes() === toneFor([...PIPELINE_BRAIN_RETRY_SPEECH["pt-BR"]].length).length, "o áudio do pedido de repetir");
    expect(log.events).toContain("error brain provider_error segue");
    expect(log.events).not.toContain("closed failed");
    speak(session, 20);
    await until(() => log.events.includes("closed failed"), "o fim");
    expect(log.events.slice(-3)).toEqual([`agent: ${PIPELINE_FAILURE_SPEECH["pt-BR"]}`, "error brain provider_error fatal", "closed failed"]);
    // The provider did not charge for HTTP rejection, so zero is a measured cost.
    expect(log.pieceUsage.filter((line) => line.piece === "brain")).toEqual([
      { piece: "brain", id: "openai", model: "gpt-5-nano", usage: {}, costMicrocents: 0, estimated: false },
      { piece: "brain", id: "openai", model: "gpt-5-nano", usage: {}, costMicrocents: 0, estimated: false },
    ]);
  });

  it("a success resets consecutive brain failures, so only consecutive failures end the call", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    brain.reply({ status: 500, body: "{}" }, [text("Agora sim."), usage(10, 2)], { status: 500, body: "{}" });
    const script: SimulatedTranscriptScript = [1, 2, 3].map((n) => ({ afterAudioMs: n * 20, text: `Fala ${n}.`, final: true }));
    const { session, log } = await open(piecesOf(voice.synthesizer, script));
    for (const expected of [1, 2, 3]) {
      speak(session, 20);
      await until(() => brain?.requests.length === expected && log.events.filter((event) => event.startsWith("agent:")).length === expected, `a resposta ${expected}`);
    }
    expect(log.events).not.toContain("closed failed");
    expect(log.events.filter((event) => event.startsWith("error"))).toEqual(["error brain provider_error segue", "error brain provider_error segue"]);
    await session.close();
  });

  it("a brain without known pricing emits usage without a cost instead of reporting zero", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    brain.reply([text("Oi."), usage(10, 2)]);
    const pieces = piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }]);
    const { session, log } = await open({ ...pieces, brain: { ...pieces.brain, price: undefined } });
    speak(session, 20);
    await until(() => log.pieceUsage.some((line) => line.piece === "brain"), "o consumo");
    const line = log.pieceUsage.find((each) => each.piece === "brain");
    expect(line).toEqual({ piece: "brain", id: "openai", model: "gpt-5-nano", usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 }, estimated: false });
    expect(line && "costMicrocents" in line).toBe(false);
    await session.close();
  });

  it("a completed call that reports {} with known pricing estimates from request and response bytes", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    // A brain finishes without reporting usage, as Anthropic can with cache writes.
    const silent: Brain = {
      ...openai,
      chat() {
        const handlers: Partial<{ [K in keyof BrainChatEvents]: BrainChatEvents[K] }> = {};
        setImmediate(() => {
          handlers.text?.("Olá!");
          handlers.usage?.({}, false);
          handlers.done?.();
        });
        return { on: (event, handler) => void Object.assign(handlers, { [event]: handler }), cancel: () => undefined };
      },
    };
    const pieces = piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }]);
    const { session, log } = await open({ ...pieces, brain: { ...pieces.brain, piece: silent } });
    speak(session, 20);
    await until(() => log.pieceUsage.some((line) => line.piece === "brain"), "o consumo");
    const line = log.pieceUsage.find((each) => each.piece === "brain");
    expect(line?.estimated).toBe(true);
    expect(line?.usage.inputTokens).toBeGreaterThan(0);
    expect(line?.usage.outputTokens).toBe(Buffer.byteLength("Olá!", "utf8"));
    expect(line?.costMicrocents).toBeGreaterThan(0);
    await session.close();
  });
});

describe("motor pipeline: a abertura", () => {
  it("refuses to open without components because pipeline has no default components", async () => {
    const engine = createPipelineEngine();
    await expect(engine.connect(config, "")).rejects.toThrow(/PipelineConnectOptions/);
    expect(engine.id).toBe("pipeline");
    expect(await engine.checkKey("")).toEqual({ result: "not_needed" });
  });

  it("voice setup refusal fails opening and closes the transcriber if already open", async () => {
    brain = await startFakeBrain();
    const base = createSimulatedSynthesizer();
    const refusing: SpeechSynthesizer = { ...base, speak: async () => Promise.reject(new SynthesizerOpenError("rejected", "elevenlabs: 401")) };
    const closed: string[] = [];
    const transcriber = createSimulatedTranscriber({ script: [], onSession: (s) => s.on("closed", (reason) => closed.push(reason)) });
    const pieces = piecesOf(refusing, [], { transcriber: { piece: transcriber, apiKey: "" } });
    const refused = open(pieces);
    await expect(refused).rejects.toBeInstanceOf(PipelineOpenError);
    await expect(refused).rejects.toMatchObject({ piece: "synthesizer", pieceId: "simulated", reason: "rejected", spent: [] });
    expect(closed).toEqual(["client"]);
  });

  it("transcriber setup refusal fails opening and reports the cost of already synthesized fixed prompts", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    const pieces = piecesOf(voice.synthesizer, [], { transcriber: { piece: createSimulatedTranscriber({ refuse: "no_credit" }), apiKey: "" } });
    const refused = open(pieces, { fixedSpeech: ["Tchau."] });
    await expect(refused).rejects.toMatchObject({ piece: "transcriber", reason: "no_credit" });
    const error = (await refused.catch((caught: unknown) => caught)) as PipelineOpenError;
    const characters = [...PIPELINE_FAILURE_SPEECH["pt-BR"]].length + [..."Tchau."].length;
    expect(error.spent).toEqual([{ piece: "synthesizer", id: "simulated", model: voice.synthesizer.defaultModel, usage: {}, characters, costMicrocents: expect.any(Number), estimated: true }]);
    expect(error.message).not.toContain("chave");
  });

  it("plays the greeting through the voice without calling the brain", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    const engine = createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: new FixedSpeechCache() });
    const session = await engine.connect({ ...config, greeting: "Clínica Boa Vista, bom dia." }, "", { pieces: piecesOf(voice.synthesizer, []), organizationId: ORG });
    const log = record(session);
    await until(() => log.audioBytes() === toneFor([..."Clínica Boa Vista, bom dia."].length).length, "a saudação");
    expect(log.events).toEqual(["agent: Clínica Boa Vista, bom dia."]);
    expect(brain.requests).toHaveLength(0);
    await session.close();
  });
});

describe("pipeline worst-case cost checks for each brain request (slice 3b-2)", () => {
  const FAREWELL = "Preciso encerrar esta ligação agora.";
  /** First-request worst case: instructions, caller text, and tools as input at one token per byte, plus 4,096 output tokens, priced at 5 and 40 cents per million. */
  const firstWorst = (heard: string): number => {
    const input =
      Buffer.byteLength(JSON.stringify([{ role: "system", content: config.instructions }, { role: "user", content: heard }]), "utf8") +
      Buffer.byteLength(JSON.stringify(config.tools), "utf8");
    return input * 5 + PIPELINE_BRAIN_MAX_TOKENS * 40;
  };
  /** The session opener controls remaining budget and records who requested the goodbye. Play it through `say`, like `reachCeiling`. */
  const ceilingOf = (remaining: () => number | undefined, onReached: (worst: number | undefined) => void) => ({ remainingMicrocents: remaining, reached: onReached });

  it("sends the engine output cap as `max_completion_tokens` = 4,096 to OpenAI", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Oi."), usage(10, 2)]);
    const { session, log } = await open(piecesOf(countedVoice().synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }]));
    speak(session, 20);
    await until(() => log.pieceUsage.some((line) => line.piece === "brain"), "o consumo");
    expect(brain.requests[0]?.maxCompletionTokens).toBe(PIPELINE_BRAIN_MAX_TOKENS);
    await session.close();
  });

  it("if worst-case cost exceeds the remaining budget, skips the request and plays the prepared goodbye without new synthesis", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    const worst = firstWorst("Oi.");
    const reached: Array<number | undefined> = [];
    // Play the goodbye through the session as the call session’s `reachCeiling` does.
    const holder: { session?: VoiceSession } = {};
    const opened = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }]), {
      fixedSpeech: [FAREWELL],
      ceiling: ceilingOf(
        () => worst - 1,
        (value) => {
          reached.push(value);
          holder.session?.say(FAREWELL);
        },
      ),
    });
    const session = opened.session;
    holder.session = session;
    const opensAfterOpening = voice.opens();
    speak(session, 20);
    await until(() => reached.length === 1, "a despedida pedida");
    await until(() => opened.log.audioBytes() === toneFor([...FAREWELL].length).length, "o áudio da despedida");
    expect(reached).toEqual([worst]);
    expect(brain.requests).toHaveLength(0);
    expect(voice.opens()).toBe(opensAfterOpening);
    expect(opened.log.pieceUsage.filter((line) => line.piece === "brain")).toEqual([]);
    expect(opened.log.events).toEqual(["activity", "turn ended (transcript)", "user: Oi.", `agent: ${FAREWELL}`]);
    await session.close();
  });

  it("sends the request when worst-case cost exactly matches the remaining budget", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Oi."), usage(10, 2)]);
    const worst = firstWorst("Oi.");
    const reached: Array<number | undefined> = [];
    const { session, log } = await open(piecesOf(countedVoice().synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }]), {
      ceiling: ceilingOf(() => worst, (value) => reached.push(value)),
    });
    speak(session, 20);
    await until(() => log.pieceUsage.some((line) => line.piece === "brain"), "o consumo");
    expect(brain.requests).toHaveLength(1);
    expect(reached).toEqual([]);
    await session.close();
  });

  it("after a tool result, checks the cap again and prevents a second request if the budget ran out mid-turn", async () => {
    brain = await startFakeBrain();
    brain.reply([tool("c1", "agendar", '{"dia":"terça"}'), usage(10, 2)]);
    let remaining = Number.MAX_SAFE_INTEGER;
    const reached: Array<number | undefined> = [];
    const { session, log } = await open(piecesOf(countedVoice().synthesizer, [{ afterAudioMs: 20, text: "Quero terça.", final: true }]), {
      ceiling: ceilingOf(() => remaining, (value) => reached.push(value)),
    });
    speak(session, 20);
    await until(() => log.toolCalls.length === 1, "a ferramenta");
    remaining = 0;
    session.sendToolResult("c1", { ok: true });
    await until(() => reached.length === 1, "a recusa do segundo pedido");
    expect(brain.requests).toHaveLength(1);
    expect(reached[0]).toBeGreaterThan(0);
    await session.close();
  });

  it("with a cap and no brain price, cannot estimate the request and does not send it", async () => {
    brain = await startFakeBrain();
    const reached: Array<number | undefined> = [];
    const pieces = piecesOf(countedVoice().synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }]);
    const { session } = await open({ ...pieces, brain: { ...pieces.brain, price: undefined } }, { ceiling: ceilingOf(() => Number.MAX_SAFE_INTEGER, (value) => reached.push(value)) });
    speak(session, 20);
    await until(() => reached.length === 1, "a recusa");
    expect(reached).toEqual([undefined]);
    expect(brain.requests).toHaveLength(0);
    await session.close();
  });

  it("without a cap (`remainingMicrocents` undefined), sends without checking cost", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Oi."), usage(10, 2)]);
    const reached: Array<number | undefined> = [];
    const { session, log } = await open(piecesOf(countedVoice().synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }]), {
      ceiling: ceilingOf(() => undefined, (value) => reached.push(value)),
    });
    speak(session, 20);
    await until(() => log.pieceUsage.some((line) => line.piece === "brain"), "o consumo");
    expect(brain.requests).toHaveLength(1);
    expect(reached).toEqual([]);
    await session.close();
  });

  it("unpriced component reason `pipeline_piece_unpriced` stays out of the key error vocabulary", () => {
    expect(KEY_CHECK_RESULTS).not.toContain("pipeline_piece_unpriced");
    expect(KEY_CHECK_RESULTS).toHaveLength(10);
  });
});

// Slice 3c-1: per-turn latency and startup notes measured using the caller-supplied clock.

/** Stub session clock (convention 10) advances only when the test requests it. */
function manualClock(start = Date.UTC(2026, 10, 24, 12, 0, 0)) {
  let now = start;
  return { clock: { now: () => new Date(now) }, advance: (ms: number) => void (now += ms), at: () => now - start };
}

/**
 * Components use known delays. The voice advances the clock by `voiceMs` before the first audio of each
 * configured utterance. The test emits transcription segments manually, with or without `endMs`.
 */
function timedPieces(clock: ReturnType<typeof manualClock>, options: { voiceMs: number }) {
  const armed = { voice: false };
  const voice = countedVoice(
    createSimulatedSynthesizer((task) =>
      setImmediate(() => {
        if (armed.voice) {
          armed.voice = false;
          clock.advance(options.voiceMs);
        }
        task();
      }),
    ),
  );
  const sessions: SimulatedTranscription[] = [];
  const transcriber = createSimulatedTranscriber({ script: [], onSession: (session) => sessions.push(session) });
  const heard = (piece: { text: string; final: boolean; endMs?: number }): void => {
    const session = sessions[0];
    if (!session) throw new Error("a transcrição não abriu");
    (session as unknown as { emit(event: string, value: unknown): void }).emit("piece", { alternatives: [], ...piece });
  };
  return { voice, transcriber, heard, armVoice: () => void (armed.voice = true) };
}

function latencies(session: VoiceSession) {
  const seen: Array<Record<string, unknown>> = [];
  session.on("pipelineTurnLatency", (latency) => seen.push({ ...latency }));
  return seen;
}

describe("pipeline per-turn latency using the session clock (slice 3c-1)", () => {
  it("measures exact known delays of 300 ms to the final segment, 500 ms for the brain, and 200 ms for the voice", async () => {
    brain = await startFakeBrain();
    const clock = manualClock();
    const pieces = timedPieces(clock, { voiceMs: 200 });
    const thinking = gate();
    // Two text chunks and two audio chunks. Only the first completes the turn’s timing.
    brain.reply([thinking.hold, text("Bom dia, "), text("pois não."), usage(10, 4)]);
    const { session, log } = await open(piecesOf(pieces.voice.synthesizer, [], { transcriber: { piece: pieces.transcriber, apiKey: "" } }), { clock: clock.clock });
    const seen = latencies(session);
    // The stream starts at the first audio sent to transcription.
    speak(session, 20);
    // Speech ended 100 ms into the stream. The final segment arrives 300 ms later.
    clock.advance(400);
    pieces.heard({ text: "Oi, bom dia.", final: true, endMs: 100 });
    await until(() => brain?.requests.length === 1, "o pedido ao cérebro");
    clock.advance(500);
    pieces.armVoice();
    thinking.release();
    await until(() => seen.length === 1, "a latência do turno");
    expect(seen).toEqual([{ endpointMs: 300, brainFirstTextMs: 500, voiceFirstAudioMs: 200, totalMs: 1000, endFromArrival: false, tool: false }]);
    // Emit once per turn, regardless of later audio chunks in the same response.
    await until(() => log.events.includes("agent: Bom dia, pois não."), "o fim da resposta");
    await until(() => log.audio.length === 2, "os dois pedaços de áudio da resposta");
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toHaveLength(1);
    await session.close();
  });

  it("without `endMs`, uses segment arrival as speech end with endpointMs 0 and endFromArrival, while `endMs` avoids the marker", async () => {
    brain = await startFakeBrain();
    const clock = manualClock();
    const pieces = timedPieces(clock, { voiceMs: 200 });
    brain.reply([text("Pois não."), usage(10, 2)], [text("Claro."), usage(10, 2)]);
    const { session } = await open(piecesOf(pieces.voice.synthesizer, [], { transcriber: { piece: pieces.transcriber, apiKey: "" } }), { clock: clock.clock });
    const seen = latencies(session);
    speak(session, 20);
    clock.advance(400);
    pieces.armVoice();
    pieces.heard({ text: "Oi.", final: true });
    await until(() => seen.length === 1, "a latência do turno 1");
    expect(seen[0]).toEqual({ endpointMs: 0, brainFirstTextMs: 0, voiceFirstAudioMs: 200, totalMs: 200, endFromArrival: true, tool: false });
    clock.advance(1000);
    pieces.armVoice();
    pieces.heard({ text: "Quero marcar.", final: true, endMs: 1300 });
    await until(() => seen.length === 2, "a latência do turno 2");
    // The stream began at zero. At 1,600 ms on the clock (400 + 200 for voice + 1,000), stream time 1,300 ms
    // is 300 ms before arrival.
    expect(seen[1]).toEqual({ endpointMs: 300, brainFirstTextMs: 0, voiceFirstAudioMs: 200, totalMs: 500, endFromArrival: false, tool: false });
    await session.close();
  });

  it("if `endMs` falls after arrival due to provider clock skew, uses arrival to avoid negative latency", async () => {
    brain = await startFakeBrain();
    const clock = manualClock();
    const pieces = timedPieces(clock, { voiceMs: 0 });
    brain.reply([text("Pois não."), usage(10, 2)]);
    const { session } = await open(piecesOf(pieces.voice.synthesizer, [], { transcriber: { piece: pieces.transcriber, apiKey: "" } }), { clock: clock.clock });
    const seen = latencies(session);
    speak(session, 20);
    clock.advance(100);
    pieces.heard({ text: "Oi.", final: true, endMs: 900 });
    await until(() => seen.length === 1, "a latência do turno");
    expect(seen[0]).toMatchObject({ endpointMs: 0, endFromArrival: true, totalMs: 0 });
    await session.close();
  });

  it("a tool turn emits once with `tool: true` and time to the first response audio", async () => {
    brain = await startFakeBrain();
    const clock = manualClock();
    const pieces = timedPieces(clock, { voiceMs: 200 });
    const thinking = gate();
    brain.reply([tool("c1", "agendar", '{"dia":"terça"}'), usage(40, 5)], [thinking.hold, text("Marquei para terça."), usage(60, 7)]);
    const { session, log } = await open(piecesOf(pieces.voice.synthesizer, [], { transcriber: { piece: pieces.transcriber, apiKey: "" } }), { clock: clock.clock });
    const seen = latencies(session);
    speak(session, 20);
    clock.advance(400);
    pieces.heard({ text: "Quero marcar para terça.", final: true, endMs: 100 });
    await until(() => log.toolCalls.length === 1, "a ferramenta");
    // The tool takes 1,000 ms, the second brain request takes 500 ms to first text, and voice takes 200 ms.
    clock.advance(1000);
    session.sendToolResult("c1", { ok: true });
    await until(() => brain?.requests.length === 2, "o pedido depois da ferramenta");
    clock.advance(500);
    pieces.armVoice();
    thinking.release();
    await until(() => seen.length === 1, "a latência do turno");
    expect(seen).toEqual([{ endpointMs: 300, brainFirstTextMs: 500, voiceFirstAudioMs: 200, totalMs: 2000, endFromArrival: false, tool: true }]);
    await until(() => log.events.includes("agent: Marquei para terça."), "o fim da resposta");
    expect(seen).toHaveLength(1);
    await session.close();
  });

  it("emits no latency if no reply audio played because of brain failure, a cap, empty output, or call closure", async () => {
    brain = await startFakeBrain();
    const clock = manualClock();
    const pieces = timedPieces(clock, { voiceMs: 200 });
    const never = gate();
    brain.reply({ status: 500, body: "{}" }, [usage(10, 0)], [never.hold, text("Isto não chega a tocar.")]);
    const { session, log } = await open(piecesOf(pieces.voice.synthesizer, [], { transcriber: { piece: pieces.transcriber, apiKey: "" } }), { clock: clock.clock });
    const seen = latencies(session);
    speak(session, 20);
    clock.advance(400);
    pieces.heard({ text: "Oi.", final: true, endMs: 100 });
    await until(() => log.events.includes(`agent: ${PIPELINE_BRAIN_RETRY_SPEECH["pt-BR"]}`), "o pedido de repetir");
    await until(() => log.audioBytes() === toneFor([...PIPELINE_BRAIN_RETRY_SPEECH["pt-BR"]].length).length, "o áudio do pedido de repetir");
    // The empty reply finishes without text or playback.
    pieces.heard({ text: "Oi?", final: true, endMs: 200 });
    await until(() => log.pieceUsage.filter((line) => line.piece === "brain").length === 2, "a resposta vazia");
    // The call ends while the brain is still producing a response.
    pieces.heard({ text: "Alô?", final: true, endMs: 300 });
    await until(() => brain?.requests.length === 3, "o terceiro pedido");
    await session.close();
    never.release();
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual([]);
  });

  it("if the cap blocks the request, emits no latency and excludes the prepared goodbye as a reply", async () => {
    brain = await startFakeBrain();
    const clock = manualClock();
    const pieces = timedPieces(clock, { voiceMs: 200 });
    const holder: { session?: VoiceSession } = {};
    const opened = await open(piecesOf(pieces.voice.synthesizer, [], { transcriber: { piece: pieces.transcriber, apiKey: "" } }), {
      clock: clock.clock,
      fixedSpeech: ["Tchau."],
      ceiling: { remainingMicrocents: () => 0, reached: () => holder.session?.say("Tchau.") },
    });
    holder.session = opened.session;
    const seen = latencies(opened.session);
    speak(opened.session, 20);
    clock.advance(400);
    pieces.heard({ text: "Oi.", final: true, endMs: 100 });
    await until(() => opened.log.audioBytes() === toneFor([..."Tchau."].length).length, "a despedida");
    expect(brain.requests).toHaveLength(0);
    expect(seen).toEqual([]);
    await opened.session.close();
  });

  it("without a session clock, records neither latency events nor startup notes", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Oi."), usage(10, 2)]);
    const { session, log } = await open(piecesOf(countedVoice().synthesizer, [{ afterAudioMs: 20, text: "Oi.", final: true }]));
    const seen = latencies(session);
    speak(session, 20);
    await until(() => log.events.includes("agent: Oi."), "a resposta");
    await until(() => log.audioBytes() > 0, "o áudio");
    expect(seen).toEqual([]);
    expect(session.opening).toBeUndefined();
    await session.close();
  });
});

describe("pipeline startup timing note (slice 3c-1)", () => {
  it("without a cache hit, synthesis verifies the voice key implicitly, while a hit runs and times a separate check", async () => {
    brain = await startFakeBrain();
    const clock = manualClock();
    const armed = { voice: false };
    const base = createSimulatedSynthesizer((task) =>
      setImmediate(() => {
        if (armed.voice) {
          armed.voice = false;
          clock.advance(100);
        }
        task();
      }),
    );
    const voice = countedVoice({
      ...base,
      async checkKey(apiKey, options) {
        await Promise.resolve();
        clock.advance(70);
        return base.checkKey(apiKey, options);
      },
    });
    // Open transcription when the test releases it after advancing the clock.
    let release = (): void => undefined;
    const ear = createSimulatedTranscriber({ script: [] });
    const transcriber = { ...ear, connect: async (...args: Parameters<typeof ear.connect>) => (await new Promise<void>((resolve) => (release = resolve)), ear.connect(...args)) };
    const cache = new FixedSpeechCache();
    const engine = createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: cache });
    const connect = async (transcriberAfterMs: number) => {
      const connecting = engine.connect(config, "", { pieces: piecesOf(voice.synthesizer, [], { transcriber: { piece: transcriber, apiKey: "" } }), organizationId: ORG, fixedSpeech: ["Tchau."], clock: clock.clock });
      // Prepared prompts finish first. Transcription opens `transcriberAfterMs` after startup begins.
      for (let turn = 0; turn < 30; turn++) await new Promise((resolve) => setImmediate(resolve));
      clock.advance(transcriberAfterMs - clock.at());
      release();
      const session = await connecting;
      await session.close();
      return session.opening;
    };

    armed.voice = true;
    const fresh = await connect(150);
    expect(fresh).toEqual({ transcriberMs: 150, fixedSpeechMs: 100, keyCheckMs: null, fixedSpeech: 2, fromCache: 0, totalMs: 150 });
    expect(voice.keyChecks()).toBe(0);

    const before = clock.at();
    const cached = await connect(before + 100);
    expect(cached).toEqual({ transcriberMs: 100, fixedSpeechMs: 70, keyCheckMs: 70, fixedSpeech: 2, fromCache: 2, totalMs: 100 });
    expect(voice.keyChecks()).toBe(1);
  });
});

// Slice 3c-2: `tool` flag based on text origin and the prepared transfer prompt.

describe("pipeline `tool` latency flag tracks the source of the text that produced first audio (slice 3c-2)", () => {
  it("with the stub clock, text before a tool stays `tool: false` even if audio arrives later, while tool-first audio has `tool: true` and includes tool time", async () => {
    brain = await startFakeBrain();
    const clock = manualClock();

    // Case 1: the brain speaks and then asks for a tool. Delay that speech’s audio until after the tool
    // request ends the round. This order previously yielded `tool: true` by mistake.
    const held: Array<() => void> = [];
    const gateVoice = { closed: false };
    const voice = countedVoice(createSimulatedSynthesizer((task) => (gateVoice.closed ? held.push(task) : setImmediate(task))));
    const sessions: SimulatedTranscription[] = [];
    const transcriber = createSimulatedTranscriber({ script: [], onSession: (session) => sessions.push(session) });
    const thinking = gate();
    brain.reply([thinking.hold, text("Vou ver a agenda. "), tool("c1", "agendar", '{"dia":"terça"}'), usage(40, 5)], [text("Marquei para terça."), usage(60, 7)]);
    const first = await open(piecesOf(voice.synthesizer, [], { transcriber: { piece: transcriber, apiKey: "" } }), { clock: clock.clock });
    const seenFirst = latencies(first.session);
    speak(first.session, 20);
    clock.advance(400);
    (sessions[0] as unknown as { emit(event: string, value: unknown): void }).emit("piece", { text: "Quero marcar para terça.", final: true, endMs: 100, alternatives: [] });
    await until(() => brain?.requests.length === 1, "o pedido ao cérebro");
    gateVoice.closed = true;
    clock.advance(500);
    thinking.release();
    await until(() => first.log.toolCalls.length === 1, "a ferramenta pedida");
    expect(seenFirst).toEqual([]);
    // Audio for speech before the tool arrives 200 ms after first text, after the tool round finishes.
    clock.advance(200);
    gateVoice.closed = false;
    for (const task of held.splice(0)) setImmediate(task);
    await until(() => seenFirst.length === 1, "a latência do turno com a fala antes da ferramenta");
    expect(seenFirst).toEqual([{ endpointMs: 300, brainFirstTextMs: 500, voiceFirstAudioMs: 200, totalMs: 1000, endFromArrival: false, tool: false }]);
    // A post-tool reply belongs to the same turn and does not emit another metric.
    clock.advance(1000);
    first.session.sendToolResult("c1", { ok: true });
    await until(() => first.log.events.includes("agent: Marquei para terça."), "a resposta depois da ferramenta");
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(seenFirst).toHaveLength(1);
    await first.session.close();

    // Case 2: the tool precedes any speech. First audio comes from the brain request made after the tool
    // result.
    const pieces = timedPieces(clock, { voiceMs: 200 });
    const answering = gate();
    brain.reply([tool("c2", "agendar", '{"dia":"quarta"}'), usage(40, 5)], [answering.hold, text("Marquei para quarta."), usage(60, 7)]);
    const second = await open(piecesOf(pieces.voice.synthesizer, [], { transcriber: { piece: pieces.transcriber, apiKey: "" } }), { clock: clock.clock });
    const seenSecond = latencies(second.session);
    speak(second.session, 20);
    clock.advance(400);
    pieces.heard({ text: "E quarta?", final: true, endMs: 100 });
    await until(() => second.log.toolCalls.length === 1, "a ferramenta");
    clock.advance(1000);
    second.session.sendToolResult("c2", { ok: true });
    await until(() => brain?.requests.length === 4, "o pedido depois da ferramenta");
    clock.advance(500);
    pieces.armVoice();
    answering.release();
    await until(() => seenSecond.length === 1, "a latência do turno com a ferramenta antes da fala");
    // Total latency from speech end to first audio is 300 + 1,000 for the tool + 500 + 200.
    expect(seenSecond).toEqual([{ endpointMs: 300, brainFirstTextMs: 500, voiceFirstAudioMs: 200, totalMs: 2000, endFromArrival: false, tool: true }]);
    await second.session.close();
  });
});

describe("pipeline prepared transfer prompt (slice 3c-2)", () => {
  it("with `transferOnFailure`, prepares and plays the transfer prompt on failure instead of the failure prompt, and otherwise never synthesizes it", async () => {
    brain = await startFakeBrain();
    const run = async (transferOnFailure: boolean | undefined) => {
      const voice = countedVoice();
      const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, fail: "o serviço caiu" }]), transferOnFailure === undefined ? {} : { transferOnFailure });
      await new Promise((resolve) => setImmediate(resolve));
      const pushedAtOpen = voice.log.filter((line) => line.startsWith("push"));
      const opensAtOpen = voice.opens();
      speak(session, 20);
      await until(() => log.events.includes("closed failed"), "o fim");
      // Failure uses the prepared prompt without asking the voice for more audio.
      expect(voice.opens()).toBe(opensAtOpen);
      const charged = log.pieceUsage.filter((line) => line.piece === "synthesizer").reduce((sum, line) => sum + (line.characters ?? 0), 0);
      return { events: log.events, audioBytes: log.audioBytes(), pushedAtOpen, opensAtOpen, charged };
    };
    const transfers = await run(true);
    expect(transfers.events).toEqual(["error transcriber unreachable segue", `agent: ${PIPELINE_TRANSFER_SPEECH["pt-BR"]}`, "error transcriber unreachable fatal", "closed failed"]);
    expect(transfers.audioBytes).toBe(toneFor([...PIPELINE_TRANSFER_SPEECH["pt-BR"]].length).length);
    expect(transfers.pushedAtOpen).toEqual([`push 1 ${JSON.stringify(PIPELINE_TRANSFER_SPEECH["pt-BR"])} flush`]);
    // Include transfer prompt cost in voice usage like other prepared prompts.
    expect(transfers.charged).toBe([...PIPELINE_TRANSFER_SPEECH["pt-BR"]].length);
    for (const without of [await run(false), await run(undefined)]) {
      expect(without.events).toEqual(["error transcriber unreachable segue", `agent: ${PIPELINE_FAILURE_SPEECH["pt-BR"]}`, "error transcriber unreachable fatal", "closed failed"]);
      expect(without.pushedAtOpen).toEqual([`push 1 ${JSON.stringify(PIPELINE_FAILURE_SPEECH["pt-BR"])} flush`]);
      expect(without.opensAtOpen).toBe(1);
      expect(without.charged).toBe([...PIPELINE_FAILURE_SPEECH["pt-BR"]].length);
    }
  });

  it("caches the transfer prompt by organization, so only another organization pays again", async () => {
    brain = await startFakeBrain();
    const voice = countedVoice();
    const engine = createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: new FixedSpeechCache() });
    const connect = async (organizationId: string) => {
      const session = await engine.connect(config, "", { pieces: piecesOf(voice.synthesizer, []), organizationId, transferOnFailure: true });
      const log = record(session);
      await new Promise((resolve) => setImmediate(resolve));
      await session.close();
      return log.pieceUsage.filter((line) => line.piece === "synthesizer").reduce((sum, line) => sum + (line.characters ?? 0), 0);
    };
    const paid = [...PIPELINE_TRANSFER_SPEECH["pt-BR"]].length;
    expect(await connect("org-a")).toBe(paid);
    expect(voice.opens()).toBe(1);
    expect(await connect("org-a")).toBe(0);
    expect(voice.opens()).toBe(1);
    expect(await connect("org-b")).toBe(paid);
    expect(voice.opens()).toBe(2);
    // The same organization’s failure prompt cannot reuse its transfer prompt cache because the texts
    // differ.
    const plain = await engine.connect(config, "", { pieces: piecesOf(voice.synthesizer, []), organizationId: "org-a" });
    await plain.close();
    expect(voice.opens()).toBe(3);
  });
});

describe("pipeline bills setup even if the session is unused (slice 4, item 2 of slice 3c-2)", () => {
  it("a session closed before its first cycle emits prepared prompt cost once before `closed`; an active session emits it once on the first cycle", async () => {
    brain = await startFakeBrain();
    const engine = createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: new FixedSpeechCache() });
    const paid = [...PIPELINE_FAILURE_SPEECH["pt-BR"]].length;
    // Close in the startup cycle, as when a call ends during or just after setup. Bill usage on `close`.
    const unused = await engine.connect(config, "", { pieces: piecesOf(countedVoice().synthesizer, []), organizationId: "org-a" });
    const seen: string[] = [];
    unused.on("pieceUsage", (line) => seen.push(`${line.piece} ${line.characters ?? 0}`));
    unused.on("closed", () => seen.push("closed"));
    await unused.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen.filter((entry) => entry.startsWith("synthesizer"))).toEqual([`synthesizer ${paid}`]);
    expect(seen.at(-1)).toBe("closed");
    // An active call bills startup on the first cycle. Later `close` does not bill twice.
    const used = await engine.connect(config, "", { pieces: piecesOf(countedVoice().synthesizer, []), organizationId: "org-b" });
    const log = record(used);
    await new Promise((resolve) => setImmediate(resolve));
    await used.close();
    expect(log.pieceUsage.filter((line) => line.piece === "synthesizer").map((line) => line.characters)).toEqual([paid]);
  });

  it("a component dropping before the first cycle emits prepared prompt cost once before `closed` (DESA-433)", async () => {
    brain = await startFakeBrain();
    const engine = createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: new FixedSpeechCache() });
    const paid = [...PIPELINE_FAILURE_SPEECH["pt-BR"]].length;
    let heard: SimulatedTranscription | undefined;
    const transcriber = createSimulatedTranscriber({ script: [], onSession: (opened) => (heard = opened) });
    const session = await engine.connect(config, "", { pieces: piecesOf(countedVoice().synthesizer, [], { transcriber: { piece: transcriber, apiKey: "" } }), organizationId: "org-a" });
    const seen: string[] = [];
    session.on("pieceUsage", (line) => seen.push(`${line.piece} ${line.characters ?? 0}`));
    session.on("closed", (reason) => seen.push(`closed ${reason}`));
    // Transcription fails in the startup cycle, before the first cycle can report setup usage.
    emitOn(heard, "closed", "failed");
    await new Promise((resolve) => setImmediate(resolve));
    await session.close();
    expect(seen.filter((entry) => entry.startsWith("synthesizer"))).toEqual([`synthesizer ${paid}`]);
    expect(seen.indexOf(`synthesizer ${paid}`)).toBeLessThan(seen.indexOf("closed failed"));
  });
});

// Slice 4: interruption.

/**
 * The test drives the simulated voice scheduler. When released, audio emits via `setImmediate`. With `hold`,
 * each audio chunk and its `spoken` text, plus `done`, await `step`. `holdOpening` keeps the next utterance
 * pending until `releaseOpening`.
 */
function gatedVoice() {
  const tasks: Array<() => void> = [];
  let flowing = true;
  const schedule = (task: () => void): void => {
    if (flowing) setImmediate(task);
    else tasks.push(task);
  };
  const counted = countedVoice(createSimulatedSynthesizer(schedule));
  let openingHeld: Promise<void> | undefined;
  let releaseOpening = (): void => undefined;
  const synthesizer: SpeechSynthesizer = {
    ...counted.synthesizer,
    async speak(...args) {
      if (openingHeld) await openingHeld;
      return counted.synthesizer.speak(...args);
    },
  };
  return {
    ...counted,
    synthesizer,
    hold: () => void (flowing = false),
    step: () => tasks.shift()?.(),
    /** Run chunk `index` out of order to deliver audio from a later utterance before the earlier `done`. */
    stepAt: (index: number) => tasks.splice(index, 1)[0]?.(),
    pending: () => tasks.length,
    holdOpening: () => void (openingHeld = new Promise<void>((resolve) => (releaseOpening = resolve))),
    releaseOpening: () => releaseOpening(),
  };
}

/** Capture session events with interruption and total voice usage measured in characters. */
function recordWithInterruption(session: VoiceSession) {
  const log = record(session);
  session.on("interrupted", () => log.events.push("interrupted"));
  const voiceCharacters = () => log.pieceUsage.filter((line) => line.piece === "synthesizer").reduce((sum, line) => sum + (line.characters ?? 0), 0);
  return { ...log, voiceCharacters };
}

async function openRecorded(pieces: PipelinePieces, extra: Partial<PipelineConnectOptions> = {}, sessionConfig: VoiceSessionConfig = config) {
  if (!brain) throw new Error("sem cérebro");
  const engine = createPipelineEngine({ fetch: brain.fetch, fixedSpeechCache: new FixedSpeechCache() });
  const session = await engine.connect(sessionConfig, "", { pieces, organizationId: ORG, ...extra });
  const log = recordWithInterruption(session);
  // Startup cost emits on the first cycle. Count only later voice charges below.
  await new Promise((resolve) => setImmediate(resolve));
  return { session, log, openingCharacters: log.voiceCharacters() };
}

/** Messages in brain request `n`: role, text, and assistant tool calls. */
const messagesOf = (n: number) =>
  (brain?.requests[n]?.messages ?? []).map((message) => ({
    role: message.role,
    content: message.content,
    ...(message.tool_calls ? { tools: (message.tool_calls as Array<{ id: string }>).map((call) => call.id) } : {}),
  }));

const FIRST = "Claro, posso ajudar. ";
const SECOND = "Qual é o seu nome completo?";

describe("pipeline interruption (slice 4)", () => {
  it("caller barge-in stops voice and brain, keeps only played speech in transcript and history, and starts the next request from new caller speech", async () => {
    brain = await startFakeBrain();
    const voice = gatedVoice();
    const script: SimulatedTranscriptScript = [
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Espera" },
      { afterAudioMs: 300, text: "Espera, quero remarcar.", final: true },
    ];
    // The brain sends the first sentence and holds the rest, so its request stays open when the caller
    // interrupts.
    const rest = gate();
    brain.reply([text(FIRST), rest.hold, text(SECOND), usage(30, 12)], [text("Claro, para quando?"), usage(40, 5)]);
    const { session, log, openingCharacters } = await openRecorded(piecesOf(voice.synthesizer, script));
    voice.hold();
    speak(session, 100);
    // The first sentence was sent to synthesis and billed, and only its audio played.
    await until(() => voice.pending() === 1, "a primeira frase gerar");
    voice.step();
    expect(log.audioBytes()).toBe(toneFor([...FIRST].length).length);
    speak(session, 100);
    await until(() => log.events.includes("interrupted"), "a interrupção");
    // Write only the played portion of agent speech to the transcript before the new caller utterance.
    expect(log.events).toEqual(["activity", "turn ended (transcript)", "user: Oi.", "activity", "interrupted", "agent: Claro, posso ajudar."]);
    expect(voice.log.filter((line) => line.startsWith("cancel"))).toEqual(["cancel 2"]);
    // The rest of the brain response arrives after interruption. It reaches no voice session, incurs no
    // voice charge, and never plays.
    rest.release();
    const audioAtInterruption = log.audioBytes();
    while (voice.pending() > 0) voice.step();
    speak(session, 100);
    await until(() => brain?.requests.length === 2, "o próximo pedido");
    expect(log.audioBytes()).toBe(audioAtInterruption);
    expect(voice.log.some((line) => line.includes(SECOND))).toBe(false);
    // The next request contains the truncated agent reply followed by the new caller utterance.
    expect(messagesOf(1).slice(-3)).toEqual([
      { role: "user", content: "Oi." },
      { role: "assistant", content: "Claro, posso ajudar." },
      { role: "user", content: "Espera, quero remarcar." },
    ]);
    // The voice billed only the first sentence that it received. The canceled brain also emitted its usage.
    expect(log.voiceCharacters() - openingCharacters).toBe([...FIRST].length);
    await until(() => log.pieceUsage.filter((line) => line.piece === "brain").length >= 1, "o consumo do pedido cancelado");
    expect(log.pieceUsage.find((line) => line.piece === "brain")?.estimated).toBe(true);
    await session.close();
  });

  it("text queued before the voice opens is unbilled and unsent, and late-opened speech cancels without receiving text", async () => {
    brain = await startFakeBrain();
    const voice = gatedVoice();
    brain.reply([text(FIRST), text(SECOND), usage(30, 12)]);
    const { session, log, openingCharacters } = await openRecorded(piecesOf(voice.synthesizer, [
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Espera" },
      { afterAudioMs: 300, text: "Espera, é outra coisa.", final: true },
    ]));
    voice.holdOpening();
    speak(session, 100);
    await until(() => log.events.includes("user: Oi."), "o turno");
    await until(() => brain?.requests.length === 1, "o pedido");
    // The complete brain reply arrived while the voice session was still opening.
    await new Promise((resolve) => setTimeout(resolve, 50));
    speak(session, 100);
    await until(() => log.events.includes("interrupted"), "a interrupção");
    voice.releaseOpening();
    await until(() => voice.log.includes("cancel 2"), "a fala que abriu tarde ser cancelada");
    expect(voice.log.filter((line) => line.startsWith("push 2"))).toEqual([]);
    expect(log.voiceCharacters()).toBe(openingCharacters);
    // No audio played, so there is no agent transcript or assistant history message, even empty.
    expect(log.events.filter((event) => event.startsWith("agent:"))).toEqual([]);
    brain.reply([text("Pois não."), usage(20, 2)]);
    speak(session, 100);
    await until(() => brain?.requests.length === 2, "o próximo pedido");
    expect(messagesOf(1).slice(-2)).toEqual([
      { role: "user", content: "Oi." },
      { role: "user", content: "Espera, é outra coisa." },
    ]);
    await session.close();
  });

  it("with `listeningEnvironment: \"noisy\"`, nonverbal audio does not interrupt but a nonempty transcript does", async () => {
    brain = await startFakeBrain();
    const voice = gatedVoice();
    brain.reply([text(FIRST), text(SECOND), usage(30, 12)]);
    const { session, log } = await openRecorded(
      piecesOf(voice.synthesizer, [
        { afterAudioMs: 100, text: "Oi.", final: true },
        { afterAudioMs: 200, text: "" },
        { afterAudioMs: 300, text: "   " },
        { afterAudioMs: 400, text: "Espera" },
      ]),
      {},
      { ...config, listeningEnvironment: "noisy" },
    );
    voice.hold();
    speak(session, 100);
    await until(() => voice.pending() >= 1, "a resposta gerar");
    voice.step();
    // A noise segment without words does not interrupt the agent.
    speak(session, 200);
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(log.events).not.toContain("interrupted");
    expect(voice.log.some((line) => line.startsWith("cancel"))).toBe(false);
    speak(session, 100);
    await until(() => log.events.includes("interrupted"), "a interrupção pelo texto");
    expect(voice.log.filter((line) => line.startsWith("cancel"))).toEqual(["cancel 2"]);
    await session.close();
  });

  it("during a tool call, truncates earlier speech, keeps the tool result in history, and starts the next request from new caller speech with truncated history", async () => {
    brain = await startFakeBrain();
    const voice = gatedVoice();
    brain.reply([text("Vou verificar a agenda. "), tool("c1", "agendar", JSON.stringify({ dia: "terça" })), usage(30, 12)], [text("Quarta às dez está livre."), usage(50, 6)]);
    const { session, log } = await openRecorded(
      piecesOf(voice.synthesizer, [
        { afterAudioMs: 100, text: "Quero marcar para terça.", final: true },
        { afterAudioMs: 200, text: "Não, espera" },
        { afterAudioMs: 300, text: "Não, espera, é quarta.", final: true },
      ]),
    );
    voice.hold();
    speak(session, 100);
    await until(() => log.toolCalls.length === 1, "a ferramenta");
    // The caller interrupts and finishes speaking before any of the pre-tool speech plays.
    speak(session, 200);
    await until(() => log.events.includes("user: Não, espera, é quarta."), "a fala nova");
    expect(log.events).toContain("interrupted");
    expect(log.events.filter((event) => event.startsWith("agent:"))).toEqual([]);
    // New caller speech waits for the in-flight tool. The tool result alone does not reopen the brain.
    expect(brain.requests).toHaveLength(1);
    session.sendToolResult("c1", { ok: true });
    await until(() => brain?.requests.length === 2, "o pedido com a fala nova");
    expect(messagesOf(1).slice(-4)).toEqual([
      { role: "user", content: "Quero marcar para terça." },
      { role: "assistant", content: null, tools: ["c1"] },
      { role: "tool", content: JSON.stringify({ ok: true }) },
      { role: "user", content: "Não, espera, é quarta." },
    ]);
    await session.close();
  });

  it("prepared prompts and `say` do not interrupt, so a queued prepared goodbye still plays fully after truncating the reply, with no new synthesis", async () => {
    brain = await startFakeBrain();
    const voice = gatedVoice();
    const farewell = "Preciso encerrar agora. Obrigado.";
    brain.reply([text(FIRST), text(SECOND), usage(30, 12)]);
    const { session, log } = await openRecorded(
      piecesOf(voice.synthesizer, [
        { afterAudioMs: 100, text: "Oi.", final: true },
        { afterAudioMs: 200, text: "Espera" },
        { afterAudioMs: 300, text: "Alô?" },
      ]),
      { fixedSpeech: [farewell] },
    );
    voice.hold();
    speak(session, 100);
    await until(() => voice.pending() >= 1, "a resposta gerar");
    // Queue the prepared goodbye behind the ongoing response.
    session.say(farewell);
    const opens = voice.opens();
    speak(session, 100);
    await until(() => log.events.includes("interrupted"), "a interrupção");
    // No response audio plays after interruption. The prepared goodbye plays fully without opening
    // synthesis.
    expect(log.audioBytes()).toBe(toneFor([...farewell].length).length);
    expect(voice.opens()).toBe(opens);
    expect(log.events.filter((event) => event.startsWith("agent:"))).toEqual([`agent: ${farewell}`]);
    // The caller cannot interrupt when only the prepared prompt is playing.
    speak(session, 100);
    await until(() => log.events.filter((event) => event === "activity").length === 3, "a fala por cima da despedida");
    expect(log.events.filter((event) => event === "interrupted")).toHaveLength(1);
    await session.close();
  });

  it("a fully played reply enters the transcript when playback finishes, with history matching the brain output", async () => {
    brain = await startFakeBrain();
    const voice = gatedVoice();
    brain.reply([text(FIRST), text(SECOND), usage(30, 12)], [text("Anotado."), usage(40, 2)]);
    const { session, log } = await openRecorded(
      piecesOf(voice.synthesizer, [
        { afterAudioMs: 100, text: "Oi.", final: true },
        { afterAudioMs: 200, text: "Maria Souza.", final: true },
      ]),
    );
    voice.hold();
    speak(session, 100);
    await until(() => voice.pending() >= 2, "a resposta gerar");
    // The reply was synthesized but has not played fully, so the transcript remains empty.
    expect(log.events.filter((event) => event.startsWith("agent:"))).toEqual([]);
    while (voice.pending() > 0) voice.step();
    await until(() => log.events.includes(`agent: ${FIRST}${SECOND}`), "a fala inteira na transcrição");
    speak(session, 100);
    await until(() => brain?.requests.length === 2, "o próximo pedido");
    expect(messagesOf(1).slice(-2)).toEqual([
      { role: "assistant", content: `${FIRST}${SECOND}` },
      { role: "user", content: "Maria Souza." },
    ]);
    expect(log.events).not.toContain("interrupted");
    await session.close();
  });

  it("reply audio queued behind `say` never played and is omitted from the final transcript", async () => {
    brain = await startFakeBrain();
    const voice = gatedVoice();
    brain.reply([text(FIRST), usage(30, 6)]);
    const { session, log } = await openRecorded(piecesOf(voice.synthesizer, [{ afterAudioMs: 100, text: "Oi.", final: true }]));
    voice.hold();
    session.say("Um momento, por favor.");
    await until(() => voice.pending() === 2, "o say gerar");
    speak(session, 100);
    await until(() => voice.pending() >= 3, "a resposta gerar");
    // Reply audio and its `spoken` text arrive while `say` still precedes them in the queue, so no reply
    // audio has played yet.
    voice.stepAt(2);
    expect(log.audioBytes()).toBe(0);
    await session.close();
    expect(log.events.filter((event) => event.startsWith("agent:"))).toEqual(["agent: Um momento, por favor."]);
  });

  it("a truncated utterance reporting an error after `cancel` does not drop the call", async () => {
    brain = await startFakeBrain();
    const gated = gatedVoice();
    // The canceled synthesis emits a late error when the provider closes its socket.
    const synthesizer: SpeechSynthesizer = {
      ...gated.synthesizer,
      async speak(...args) {
        const speech = await gated.synthesizer.speak(...args);
        let onError: ((error: Error) => void) | undefined;
        return {
          ...speech,
          on: (event, handler) => {
            if (event === "error") onError = handler as (error: Error) => void;
            speech.on(event, handler);
          },
          cancel: () => {
            speech.cancel();
            onError?.(new SynthesizerOpenError("unreachable", "o socket da fala cortada fechou"));
          },
        };
      },
    };
    brain.reply([text(FIRST), text(SECOND), usage(30, 12)]);
    const { session, log } = await openRecorded(piecesOf(synthesizer, [
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Espera" },
    ]));
    gated.hold();
    speak(session, 100);
    await until(() => gated.pending() >= 1, "a resposta gerar");
    speak(session, 100);
    await until(() => log.events.includes("interrupted"), "a interrupção");
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(log.events.filter((event) => event.startsWith("error") || event.startsWith("closed"))).toEqual([]);
    await session.close();
  });

  it("on close during playback, records only the part played before `closed` and emits nothing later", async () => {
    brain = await startFakeBrain();
    const voice = gatedVoice();
    brain.reply([text(FIRST), text(SECOND), usage(30, 12)]);
    const { session, log } = await openRecorded(piecesOf(voice.synthesizer, [{ afterAudioMs: 100, text: "Oi.", final: true }]));
    voice.hold();
    speak(session, 100);
    await until(() => voice.pending() >= 2, "a resposta gerar");
    voice.step();
    await session.close();
    const atClose = [...log.events];
    expect(atClose.slice(-2)).toEqual(["agent: Claro, posso ajudar.", "closed client"]);
    while (voice.pending() > 0) voice.step();
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    expect(log.events).toEqual(atClose);
  });
});

describe("pipeline acknowledgment (slice 6): \"aham\" and \"sim\" do not interrupt the agent", () => {
  /** Open the session with the voice held, release the first reply sentence, and return with the reply still playing. */
  async function speaking(script: SimulatedTranscriptScript, sessionConfig: VoiceSessionConfig = config) {
    brain = await startFakeBrain();
    const voice = gatedVoice();
    const rest = gate();
    brain.reply([text(FIRST), rest.hold, text(SECOND), usage(30, 12)]);
    const opened = await openRecorded(piecesOf(voice.synthesizer, script), {}, sessionConfig);
    voice.hold();
    speak(opened.session, 100);
    await until(() => voice.pending() === 1, "a primeira frase gerar");
    voice.step();
    return { ...opened, voice, rest };
  }
  const settle = async () => {
    for (let turn = 0; turn < 30; turn++) await new Promise((resolve) => setImmediate(resolve));
  };

  it("\"aham\" during a reply does not interrupt, appears in transcript and later context, and opens no request by itself", async () => {
    const { session, log, voice, rest } = await speaking([
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Aham" },
      { afterAudioMs: 300, text: "Aham.", final: true },
      { afterAudioMs: 400, text: "Quero remarcar.", final: true },
    ]);
    speak(session, 200);
    await until(() => log.events.includes("user: Aham."), "a concordância na transcrição");
    await settle();
    expect(log.events).not.toContain("interrupted");
    expect(voice.log.some((line) => line.startsWith("cancel"))).toBe(false);
    // The whole reply plays and the acknowledgment starts no request.
    rest.release();
    while (voice.pending() > 0 || !log.events.some((event) => event.startsWith("agent:"))) {
      voice.step();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await settle();
    expect(brain?.requests.length).toBe(1);
    expect(log.events.filter((event) => event.startsWith("turn ended"))).toEqual(["turn ended (transcript)"]);
    expect(log.events).toContain(`agent: ${(FIRST + SECOND).trim()}`);
    // The next request for new caller speech includes the acknowledgment in its original position.
    brain?.reply([text("Claro, para quando?"), usage(40, 5)]);
    speak(session, 100);
    await until(() => brain?.requests.length === 2, "o próximo pedido");
    expect(messagesOf(1).slice(-4)).toEqual([
      { role: "user", content: "Oi." },
      { role: "assistant", content: (FIRST + SECOND).trim() },
      { role: "user", content: "Aham." },
      { role: "user", content: "Quero remarcar." },
    ]);
    await session.close();
  });

  it("a segment that starts before the reply and finalizes unchanged during playback counts as acknowledgment", async () => {
    // The partial arrives while the brain is silent. The identical `final` arrives during agent playback.
    // With no new text, playback is what identifies it as acknowledgment.
    brain = await startFakeBrain();
    const voice = gatedVoice();
    const first = gate();
    const rest = gate();
    brain.reply([first.hold, text(FIRST), rest.hold, text(SECOND), usage(30, 12)]);
    const { session, log } = await openRecorded(
      piecesOf(voice.synthesizer, [
        { afterAudioMs: 100, text: "Oi.", final: true },
        { afterAudioMs: 200, text: "Aham" },
        { afterAudioMs: 300, text: "Aham", final: true },
      ]),
    );
    voice.hold();
    speak(session, 200);
    await until(() => log.events.filter((event) => event === "activity").length === 2, "o parcial, antes da resposta");
    first.release();
    await until(() => voice.pending() === 1, "a primeira frase gerar");
    voice.step();
    speak(session, 100);
    await until(() => log.events.includes("user: Aham"), "a concordância na transcrição");
    rest.release();
    while (voice.pending() > 0 || !log.events.some((event) => event.startsWith("agent:"))) {
      voice.step();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await settle();
    expect(log.events).not.toContain("interrupted");
    expect(brain?.requests.length).toBe(1);
    await session.close();
  });

  it("\"sim, mas\": an extending partial interrupts on the first unlisted word", async () => {
    const { session, log, voice } = await speaking([
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Sim," },
      { afterAudioMs: 300, text: "Sim, mas" },
    ]);
    speak(session, 100);
    await settle();
    expect(log.events).not.toContain("interrupted");
    speak(session, 100);
    await until(() => log.events.includes("interrupted"), "a interrupção em \"mas\"");
    expect(voice.log.filter((line) => line.startsWith("cancel"))).toEqual(["cancel 2"]);
    await session.close();
  });

  it("\"não\" still interrupts", async () => {
    const { session, log } = await speaking([
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Não" },
    ]);
    speak(session, 100);
    await until(() => log.events.includes("interrupted"), "a interrupção");
    await session.close();
  });

  it("uses the agent’s language list: \"uh-huh\" does not interrupt in English but \"aham\" does", async () => {
    const english = { ...config, language: "en-US" };
    const first = await speaking([
      { afterAudioMs: 100, text: "Hi.", final: true },
      { afterAudioMs: 200, text: "Uh-huh." },
    ], english);
    speak(first.session, 100);
    await settle();
    expect(first.log.events).not.toContain("interrupted");
    await first.session.close();
    await brain?.stop();

    const second = await speaking([
      { afterAudioMs: 100, text: "Hi.", final: true },
      { afterAudioMs: 200, text: "Aham" },
    ], english);
    speak(second.session, 100);
    await until(() => second.log.events.includes("interrupted"), "a interrupção");
    await second.session.close();
  });

  it("outside agent playback, \"sim\" starts a caller turn and requests a reply", async () => {
    brain = await startFakeBrain();
    brain.reply([text("Posso confirmar?"), usage(20, 3)], [text("Confirmado."), usage(30, 2)]);
    const { session, log } = await openRecorded(piecesOf(createSimulatedSynthesizer(), [
      { afterAudioMs: 100, text: "Quero marcar terça.", final: true },
      { afterAudioMs: 200, text: "Sim.", final: true },
    ]));
    speak(session, 100);
    await until(() => log.events.some((event) => event.startsWith("agent:")), "a primeira resposta sair inteira");
    speak(session, 100);
    await until(() => brain?.requests.length === 2, "o pedido do \"sim\"");
    expect(messagesOf(1).at(-1)).toEqual({ role: "user", content: "Sim." });
    await session.close();
  });

  it("when the guard closes an acknowledgment from a partial, neither it nor its final starts a request", async () => {
    const { session, log, voice, rest } = await speaking([
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Uhum" },
      { afterAudioMs: 300, text: "Uhum.", final: true },
    ]);
    speak(session, 100);
    await until(() => log.events.filter((event) => event === "activity").length === 2, "o parcial");
    expect(session.closeCallerTurn?.()).toBe(true);
    speak(session, 100);
    rest.release();
    while (voice.pending() > 0 || !log.events.some((event) => event.startsWith("agent:"))) {
      voice.step();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await settle();
    expect(log.events).not.toContain("interrupted");
    expect(log.events.filter((event) => event.startsWith("user:"))).toEqual(["user: Oi.", "user: Uhum"]);
    expect(brain?.requests.length).toBe(1);
    await session.close();
  });

  /** Let synthesis and playback of the active response finish so it enters the transcript. */
  async function finishReply(voice: ReturnType<typeof gatedVoice>, rest: ReturnType<typeof gate>, log: { events: string[] }) {
    rest.release();
    while (voice.pending() > 0 || !log.events.some((event) => event.startsWith("agent:"))) {
      voice.step();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await settle();
  }

  it("\"aham\" starting during a reply with a `final` after playback neither starts a turn nor requests a reply", async () => {
    // The response window follows synthesis, which ends before playback. The `final` for "aham" arrives
    // after synthesis, so only `agreementSegment` identifies it as acknowledgment.
    const { session, log, voice, rest } = await speaking([
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Aham" },
      { afterAudioMs: 300, text: "Aham.", final: true },
    ]);
    speak(session, 100);
    await until(() => log.events.filter((event) => event === "activity").length === 2, "o parcial, com a resposta saindo");
    await finishReply(voice, rest, log);
    expect(log.events).toContain(`agent: ${(FIRST + SECOND).trim()}`);
    speak(session, 100);
    await until(() => log.events.includes("user: Aham."), "o `final` da concordância na transcrição");
    await settle();
    expect(log.events).not.toContain("interrupted");
    expect(log.events.filter((event) => event.startsWith("turn ended"))).toEqual(["turn ended (transcript)"]);
    expect(brain?.requests.length).toBe(1);
    await session.close();
  });

  it("after that `final`, \"sim\" outside agent playback starts a turn and requests a reply", async () => {
    // Clear the marker on `final` so a later "sim" is not swallowed as acknowledgment.
    const { session, log, voice, rest } = await speaking([
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Aham" },
      { afterAudioMs: 300, text: "Aham.", final: true },
      { afterAudioMs: 400, text: "Sim.", final: true },
    ]);
    speak(session, 100);
    await until(() => log.events.filter((event) => event === "activity").length === 2, "o parcial, com a resposta saindo");
    await finishReply(voice, rest, log);
    speak(session, 100);
    await until(() => log.events.includes("user: Aham."), "o `final` da concordância na transcrição");
    await settle();
    brain?.reply([text("Confirmado."), usage(40, 2)]);
    speak(session, 100);
    await until(() => log.events.includes("user: Sim."), "o \"sim\" na transcrição");
    await settle();
    expect(log.events.filter((event) => event.startsWith("turn ended"))).toEqual(["turn ended (transcript)", "turn ended (transcript)"]);
    expect(brain?.requests.length).toBe(2);
    expect(messagesOf(1).slice(-2)).toEqual([
      { role: "user", content: "Aham." },
      { role: "user", content: "Sim." },
    ]);
    await session.close();
  });

  it("the guard closes acknowledgment from a partial and the extended `final` remains acknowledgment without a request", async () => {
    const { session, log, voice, rest } = await speaking([
      { afterAudioMs: 100, text: "Oi.", final: true },
      { afterAudioMs: 200, text: "Uhum" },
      { afterAudioMs: 300, text: "Uhum, uhum.", final: true },
    ]);
    speak(session, 100);
    await until(() => log.events.filter((event) => event === "activity").length === 2, "o parcial");
    expect(session.closeCallerTurn?.()).toBe(true);
    speak(session, 100);
    await until(() => log.events.includes("user: uhum."), "o resto da concordância na transcrição");
    await finishReply(voice, rest, log);
    expect(log.events).not.toContain("interrupted");
    expect(log.events.filter((event) => event.startsWith("user:"))).toEqual(["user: Oi.", "user: Uhum", "user: uhum."]);
    expect(log.events.filter((event) => event.startsWith("turn ended"))).toEqual(["turn ended (transcript)"]);
    expect(brain?.requests.length).toBe(1);
    await session.close();
  });
});

describe("pipeline’s three fixed prompts follow the agent language (DESA-517)", () => {
  // The stub voice receives text through the `push` for each utterance.
  const pushed = (voice: ReturnType<typeof countedVoice>): string[] => voice.log.filter((line) => line.startsWith("push"));

  for (const [language, spoken] of [["en-US", "en"], ["es-MX", "es"], ["pt-BR", "pt-BR"], ["fr-FR", "en"]] as const) {
    it(`${language}: prepares failure and transfer prompts in ${spoken} and plays the correct prompt on failure`, async () => {
      brain = await startFakeBrain();
      for (const [transferOnFailure, table] of [[false, PIPELINE_FAILURE_SPEECH], [true, PIPELINE_TRANSFER_SPEECH]] as const) {
        const voice = countedVoice();
        const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, fail: "o serviço caiu" }]), { transferOnFailure }, new FixedSpeechCache(), { ...config, language });
        await new Promise((resolve) => setImmediate(resolve));
        expect(pushed(voice)).toEqual([`push 1 ${JSON.stringify(table[spoken])} flush`]);
        speak(session, 20);
        await until(() => log.events.includes("closed failed"), "o fim");
        expect(log.events).toContain(`agent: ${table[spoken]}`);
      }
    });

    it(`${language}: one brain failure asks the caller to repeat in ${spoken}`, async () => {
      brain = await startFakeBrain();
      const voice = countedVoice();
      brain.reply({ status: 500, body: "{}" });
      const { session, log } = await open(piecesOf(voice.synthesizer, [{ afterAudioMs: 20, text: "Hi.", final: true }]), {}, new FixedSpeechCache(), { ...config, language });
      speak(session, 20);
      await until(() => log.events.includes(`agent: ${PIPELINE_BRAIN_RETRY_SPEECH[spoken]}`), "o pedido de repetir");
      expect(pushed(voice).some((line) => line.includes(JSON.stringify(PIPELINE_BRAIN_RETRY_SPEECH[spoken])))).toBe(true);
      await session.close();
    });
  }

  it("keeps all three pt-BR prompts byte for byte", () => {
    expect(PIPELINE_FAILURE_SPEECH["pt-BR"]).toBe("Estou com um problema técnico e não vou conseguir continuar. Se puder, ligue de novo em alguns minutos. Obrigado.");
    expect(PIPELINE_TRANSFER_SPEECH["pt-BR"]).toBe("Estou com um problema técnico e não vou conseguir continuar. Vou transferir você para uma pessoa da equipe. Um instante, por favor.");
    expect(PIPELINE_BRAIN_RETRY_SPEECH["pt-BR"]).toBe("Desculpe, não consegui responder agora. Pode repetir, por favor?");
  });
});
