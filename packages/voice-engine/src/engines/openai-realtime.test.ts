import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pcm16ToUlaw } from "../resample";
import { nextEvent, startFakeProvider } from "../testing/fake-provider";
import { expireAtOnce, startFakeHttp } from "../testing/fake-http";
import type { ClassifyOptions, KeyCheckOptions, SideUsageLine, VoiceSession, VoiceSessionConfig } from "../types";
import { estimateCostCents } from "../pricing";
import engine, { usageOf } from "./openai-realtime";

const config: VoiceSessionConfig = {
  instructions: "Você atende a clínica.",
  greeting: "Clínica Bela, bom dia!",
  language: "pt-BR",
  tools: [{ name: "end_call", description: "Encerra a ligação", parameters: { type: "object", properties: {} } }],
};
const ofType = (type: string) => (message: Record<string, unknown>) => message.type === type;

let fake: Awaited<ReturnType<typeof startFakeProvider>>;
beforeEach(async () => {
  fake = await startFakeProvider();
});
afterEach(() => fake.stop());

async function openSession(overrides: Partial<VoiceSessionConfig> = {}) {
  const connecting = engine.connect({ ...config, ...overrides }, "sk-teste", { baseUrl: fake.url, model: "modelo-x" });
  const update = await fake.waitFor(ofType("session.update"));
  fake.send({ type: "session.updated", session: {} });
  return { session: await connecting, update };
}

describe("openai-realtime (contrato com servidor falso)", () => {
  it("abre e configura a sessão: chave, modelo, μ-law, voz, idioma, instruções e ferramentas", async () => {
    const { update } = await openSession({ voiceId: "cedar" });
    expect(fake.request.url).toBe("/?model=modelo-x");
    expect(fake.request.authorization).toBe("Bearer sk-teste");
    expect(update).toMatchObject({
      session: {
        type: "realtime",
        instructions: expect.stringMatching(/^Você atende a clínica\.[\s\S]*pt-BR/),
        output_modalities: ["audio"],
        audio: {
          input: { format: { type: "audio/pcmu" }, transcription: { language: "pt" }, turn_detection: { interrupt_response: true } },
          output: { format: { type: "audio/pcmu" }, voice: "cedar" },
        },
        tools: [{ type: "function", name: "end_call", description: "Encerra a ligação", parameters: { type: "object" } }],
      },
    });
  });

  // A abertura de hoje, gravada como texto: agente sem termos não pode mandar ao provedor nada além disto.
  const SESSAO_SEM_VOCABULARIO =
    '{"type":"session.update","session":{"type":"realtime","instructions":"Você atende a clínica.\\n\\nSpeak only in pt-BR.","output_modalities":["audio"],' +
    '"audio":{"input":{"format":{"type":"audio/pcmu"},"transcription":{"model":"gpt-4o-mini-transcribe","language":"pt"},' +
    '"turn_detection":{"type":"server_vad","create_response":true,"interrupt_response":true}},"output":{"format":{"type":"audio/pcmu"},"voice":"marin"}},' +
    '"tools":[{"type":"function","name":"end_call","description":"Encerra a ligação","parameters":{"type":"object","properties":{}}}]}}';

  it.each([["ausente", undefined], ["vazio", []]])("vocabulário %s: a abertura é byte a byte a de antes", async (_, vocabulary) => {
    const { update } = await openSession({ vocabulary });
    expect(JSON.stringify(update)).toBe(SESSAO_SEM_VOCABULARIO);
  });

  it("vocabulário: os termos vão ao prompt da transcrição e às instruções, antes do idioma", async () => {
    const { update } = await openSession({ vocabulary: ["Melgaço", "DeskVoice"] });
    expect(update).toMatchObject({
      session: {
        instructions: "Você atende a clínica.\n\nNames and terms that may come up in this call, spelled as written: Melgaço; DeskVoice.\n\nSpeak only in pt-BR.",
      },
    });
    const session = update.session as { audio: { input: { transcription: unknown } } };
    expect(session.audio.input.transcription).toEqual({
      model: "gpt-4o-mini-transcribe",
      language: "pt",
      prompt: "Names and terms that may appear: Melgaço, DeskVoice.",
    });
  });

  it.each([["ausente", undefined], ["normal", "normal" as const]])("ambiente %s: a abertura é byte a byte a de antes", async (_, listeningEnvironment) => {
    const { update } = await openSession({ listeningEnvironment });
    expect(JSON.stringify(update)).toBe(SESSAO_SEM_VOCABULARIO);
  });

  it("ambiente barulhento: redução de ruído near_field e fim de turno pelo sentido, com a interrupção do provedor", async () => {
    const { update } = await openSession({ listeningEnvironment: "noisy" });
    const session = update.session as { audio: { input: Record<string, unknown> } };
    expect(session.audio.input).toEqual({
      format: { type: "audio/pcmu" },
      transcription: { model: "gpt-4o-mini-transcribe", language: "pt" },
      noise_reduction: { type: "near_field" },
      turn_detection: { type: "semantic_vad", eagerness: "auto", create_response: true, interrupt_response: true },
    });
    // Só a entrada de áudio muda: o resto da abertura é o de sempre.
    const { audio: _audio, ...rest } = update.session as Record<string, unknown>;
    const { audio: _today, ...todayRest } = (JSON.parse(SESSAO_SEM_VOCABULARIO) as { session: Record<string, unknown> }).session;
    expect(rest).toEqual(todayRest);
  });

  it("custo separa áudio, texto e cache, como a OpenAI cobra", () => {
    // Uma resposta no meio da conversa: o prompt e a conversa anterior voltam como entrada, quase tudo em cache.
    const usage = usageOf({
      input_tokens: 9000,
      output_tokens: 300,
      input_token_details: { text_tokens: 3000, audio_tokens: 6000, cached_tokens: 8000, cached_tokens_details: { text_tokens: 2800, audio_tokens: 5200 } },
      output_token_details: { text_tokens: 60, audio_tokens: 240 },
    });
    expect(usage).toEqual({ inputTokens: 800, textInputTokens: 200, cachedInputTokens: 8000, outputTokens: 240, textOutputTokens: 60 });
    // 800×32 + 200×4 + 8000×0,40 + 240×64 + 60×24 por milhão = US$ 0,0472: 5 centavos, e não os 31
    // de cobrar toda a entrada como áudio novo.
    expect(estimateCostCents(engine.pricing, usage)).toBe(5);
    expect(estimateCostCents(engine.pricing, { inputTokens: 9000, outputTokens: 300 })).toBe(31);
    // Sem o detalhe, tudo vai no preço cheio de áudio.
    expect(usageOf({ input_tokens: 9000, output_tokens: 300 })).toEqual({ inputTokens: 9000, outputTokens: 300 });
  });

  it("usa o modelo padrão e faz o agente falar primeiro", async () => {
    const connecting = engine.connect(config, "sk", { baseUrl: fake.url });
    await fake.waitFor(ofType("session.update"));
    expect(fake.request.url).toBe("/?model=gpt-realtime-2.1");
    fake.send({ type: "session.updated", session: {} });
    await connecting;
    const greeting = await fake.waitFor(ofType("response.create"));
    expect(greeting).toMatchObject({ response: { instructions: expect.stringContaining("Clínica Bela, bom dia!") } });
  });

  it("envia o áudio de quem ligou em μ-law 8 kHz, sem reamostrar", async () => {
    const { session } = await openSession({ greeting: undefined });
    const pcm = Buffer.from(new Int16Array([0, 1000, -1000, 20000]).buffer);
    session.sendAudio(pcm);
    const append = await fake.waitFor(ofType("input_audio_buffer.append"));
    expect(Buffer.from(append.audio as string, "base64").equals(pcm16ToUlaw(pcm))).toBe(true);
  });

  it("fala recebida em μ-law vira audio PCM16 8 kHz; transcrições e uso são repassados", async () => {
    const { session } = await openSession({ greeting: undefined });
    const transcripts: string[] = [];
    session.on("transcript", (turn) => transcripts.push(`${turn.speaker}: ${turn.text}`));
    const audio = nextEvent(session, "audio");
    const usage = nextEvent(session, "usage");
    fake.send({ type: "conversation.item.input_audio_transcription.completed", transcript: "quero remarcar\n" });
    fake.send({ type: "response.output_audio.delta", delta: Buffer.alloc(160, 0xff).toString("base64") });
    fake.send({ type: "response.output_audio_transcript.done", transcript: "Claro, para quando?" });
    fake.send({ type: "response.done", response: { usage: { input_tokens: 300, output_tokens: 80 } } });
    expect((await audio)[0].equals(Buffer.alloc(320))).toBe(true);
    expect((await usage)[0]).toEqual({ inputTokens: 300, outputTokens: 80 });
    expect(transcripts).toEqual(["user: quero remarcar", "agent: Claro, para quando?"]);
  });

  it("chamada de ferramenta vira toolCall; o resultado é devolvido e a continuação é pedida", async () => {
    const { session } = await openSession({ greeting: undefined });
    const call = nextEvent(session, "toolCall");
    fake.send({ type: "response.function_call_arguments.done", call_id: "call_1", name: "end_call", arguments: '{"reason":"fim"}' });
    expect((await call)[0]).toEqual({ id: "call_1", name: "end_call", args: { reason: "fim" } });
    session.sendToolResult("call_1", { ok: true });
    expect(await fake.waitFor(ofType("conversation.item.create"))).toEqual({
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call_1", output: '{"ok":true}' },
    });
    expect(await fake.waitFor(ofType("response.create"))).toEqual({ type: "response.create", response: {} });
  });

  it("speech_stopped vira callerTurnEnded com source vad, uma vez; speech_started não", async () => {
    const { session } = await openSession({ greeting: undefined });
    const ended: Array<{ source: string }> = [];
    session.on("callerTurnEnded", (signal) => ended.push(signal));
    const interrupted = nextEvent(session, "interrupted");
    fake.send({ type: "input_audio_buffer.speech_started", audio_start_ms: 100, item_id: "i1" });
    await interrupted;
    expect(ended).toEqual([]);
    const stopped = nextEvent(session, "callerTurnEnded");
    fake.send({ type: "input_audio_buffer.speech_stopped", audio_end_ms: 900, item_id: "i1" });
    expect((await stopped)[0]).toEqual({ source: "vad" });
    expect(ended).toEqual([{ source: "vad" }]);
  });

  it("say() durante uma resposta em curso espera o response.done", async () => {
    const { session } = await openSession();
    await fake.waitFor(ofType("response.create")); // saudação
    session.say("Esta ligação é gravada");
    const interrupted = nextEvent(session, "interrupted");
    fake.send({ type: "input_audio_buffer.speech_started" });
    await interrupted; // tudo o que o motor enviaria antes disto já chegou ao servidor falso
    fake.send({ type: "response.done", response: {} });
    const queued = await fake.waitFor(ofType("response.create"));
    expect(queued).toMatchObject({ response: { instructions: expect.stringContaining("Esta ligação é gravada") } });
  });

  describe("orientação (guide)", () => {
    const MARCADOR = Buffer.alloc(320, 7);
    const marcador = pcm16ToUlaw(MARCADOR).toString("base64");
    /** Tudo o que o motor mandar ao servidor falso até o áudio-marcador, na ordem. */
    function recordUntilMarker() {
      const seen: Array<Record<string, unknown>> = [];
      const reached = fake.waitFor((message) => {
        if (message.type === "input_audio_buffer.append" && message.audio === marcador) return true;
        seen.push(message);
        return false;
      });
      return { seen, reached };
    }
    const systemItem = (text: string) => ({
      type: "conversation.item.create",
      item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
    });

    it("manda exatamente um item de sistema e nenhum response.create, sem passar por say", async () => {
      const { session } = await openSession({ greeting: undefined });
      const say = vi.spyOn(session, "say");
      const { seen, reached } = recordUntilMarker();
      session.guide?.("Reforce o que está incluso.");
      session.sendAudio(MARCADOR);
      await reached;
      expect(seen).toEqual([systemItem("Reforce o que está incluso.")]);
      expect(say).not.toHaveBeenCalled();
    });

    it("com resposta em curso, espera o response.done e solta as orientações na ordem, antes da próxima resposta", async () => {
      const { session } = await openSession();
      await fake.waitFor(ofType("response.create")); // saudação: resposta em curso
      session.guide?.("primeira");
      session.guide?.("segunda");
      session.guide?.("terceira");
      session.say("marcador de fala"); // fica na fila de respostas
      const before = recordUntilMarker();
      session.sendAudio(MARCADOR);
      await before.reached;
      expect(before.seen).toEqual([]);

      const after = recordUntilMarker();
      fake.send({ type: "response.done", response: {} });
      // O motor processa o response.done antes do próximo evento: o marcador vem depois.
      const interrupted = nextEvent(session, "interrupted");
      fake.send({ type: "input_audio_buffer.speech_started" });
      await interrupted;
      session.sendAudio(MARCADOR);
      await after.reached;
      expect(after.seen.map((m) => (m.type === "response.create" ? "response.create" : m))).toEqual([
        systemItem("primeira"),
        systemItem("segunda"),
        systemItem("terceira"),
        "response.create",
      ]);
    });

    it("erro do provedor solta a orientação que esperava, sem pedir resposta", async () => {
      const { session } = await openSession();
      await fake.waitFor(ofType("response.create"));
      session.guide?.("depois do erro");
      const after = recordUntilMarker();
      const failed = nextEvent(session, "error");
      fake.send({ type: "error", error: { message: "recusado" } });
      await failed;
      session.sendAudio(MARCADOR);
      await after.reached;
      expect(after.seen).toEqual([systemItem("depois do erro")]);
    });

    it("depois de close, nada sai: nem a orientação na fila, nem uma nova", async () => {
      const { session } = await openSession();
      await fake.waitFor(ofType("response.create"));
      const seen: Array<Record<string, unknown>> = [];
      void fake.waitFor((message) => {
        seen.push(message);
        return false;
      });
      session.guide?.("na fila");
      await session.close();
      session.guide?.("depois do fim");
      await new Promise((resolve) => setImmediate(resolve));
      expect(seen.filter((m) => m.type === "conversation.item.create")).toEqual([]);
    });
  });

  it("interrupção do usuário vira interrupted", async () => {
    const { session } = await openSession();
    const interrupted = nextEvent(session, "interrupted");
    fake.send({ type: "input_audio_buffer.speech_started", audio_start_ms: 10, item_id: "item_1" });
    await expect(interrupted).resolves.toEqual([]);
  });

  describe("corte da fala interrompida (played)", () => {
    // `ms` de fala em μ-law (8 bytes por ms), no formato do provedor.
    const speech = (itemId: string, ms: number) => ({
      type: "response.output_audio.delta",
      response_id: "r1",
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta: Buffer.alloc(ms * 8, 0xff).toString("base64"),
    });
    // Recebe a fala e espera o último pedaço virar `audio`: o motor já contou tudo.
    const emit = async (session: VoiceSession, ...deltas: ReturnType<typeof speech>[]) => {
      let left = deltas.length;
      const heard = new Promise<void>((resolve) => session.on("audio", () => --left === 0 && resolve()));
      for (const delta of deltas) fake.send(delta);
      await heard;
    };
    // A primeira mensagem de corte ou de marcador: sem corte, o marcador vem primeiro.
    const nextCut = async (session: VoiceSession) => {
      session.say("marcador");
      return fake.waitFor((m) => m.type === "conversation.item.truncate" || m.type === "response.create");
    };

    it("2 s emitidos e 700 ms tocados: corta o item em 700 ms", async () => {
      const { session } = await openSession({ greeting: undefined });
      await emit(session, speech("msg_1", 500), speech("msg_1", 1000), speech("msg_1", 500));
      session.played?.(700);
      expect(await nextCut(session)).toEqual({ type: "conversation.item.truncate", item_id: "msg_1", content_index: 0, audio_end_ms: 700 });
    });

    it("dois itens seguidos: o corte cai no segundo, contado do início dele", async () => {
      const { session } = await openSession({ greeting: undefined });
      await emit(session, speech("msg_1", 1200), speech("msg_2", 800), speech("msg_2", 400));
      session.played?.(1500);
      expect(await nextCut(session)).toEqual({ type: "conversation.item.truncate", item_id: "msg_2", content_index: 0, audio_end_ms: 300 });
    });

    it("dois itens emitidos e a interrupção no meio do primeiro: o corte cai no primeiro", async () => {
      const { session } = await openSession({ greeting: undefined });
      await emit(session, speech("msg_1", 1000), speech("msg_2", 1000));
      session.played?.(400);
      expect(await nextCut(session)).toEqual({ type: "conversation.item.truncate", item_id: "msg_1", content_index: 0, audio_end_ms: 400 });
    });

    it("item que começa num ms fracionário: audio_end_ms sai inteiro, arredondado para baixo", async () => {
      const { session } = await openSession({ greeting: undefined });
      // 101 bytes são 12,625 ms: o segundo item começa no ms 12,625 do emitido.
      const odd = { ...speech("msg_1", 0), delta: Buffer.alloc(101, 0xff).toString("base64") };
      await emit(session, odd, speech("msg_2", 1000));
      session.played?.(500);
      const cut = await nextCut(session);
      expect(cut).toEqual({ type: "conversation.item.truncate", item_id: "msg_2", content_index: 0, audio_end_ms: 487 });
      expect(Number.isInteger((cut as { audio_end_ms: number }).audio_end_ms)).toBe(true);
    });

    it("item que já tocou inteiro não é cortado", async () => {
      const { session } = await openSession({ greeting: undefined });
      await emit(session, speech("msg_1", 1000));
      session.played?.(1000);
      session.played?.(1400);
      expect(await nextCut(session)).toMatchObject({ type: "response.create" });
    });

    it("depois de um corte, o emitido volta a ser o tocado: o item seguinte conta dali", async () => {
      const { session } = await openSession({ greeting: undefined });
      await emit(session, speech("msg_1", 2000));
      session.played?.(700);
      expect(await fake.waitFor(ofType("conversation.item.truncate"))).toMatchObject({ item_id: "msg_1", audio_end_ms: 700 });
      // A ponte descartou 1300 ms; a próxima fala começa no ms 700 do que tocou.
      await emit(session, speech("msg_2", 1000));
      session.played?.(1100);
      expect(await nextCut(session)).toEqual({ type: "conversation.item.truncate", item_id: "msg_2", content_index: 0, audio_end_ms: 400 });
    });
  });

  it("sinal de fala de quem ligou: início de fala vira { words: false } e transcrição parcial com texto vira { words: true }", async () => {
    const { session } = await openSession({ greeting: undefined });
    const signals: Array<{ words: boolean }> = [];
    session.on("callerActivity", (signal) => signals.push(signal));
    const interrupted = nextEvent(session, "interrupted");
    fake.send({ type: "input_audio_buffer.speech_started", audio_start_ms: 100, item_id: "i1" });
    await interrupted;
    fake.send({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", content_index: 0, delta: "   " });
    const words = nextEvent(session, "callerActivity");
    fake.send({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", content_index: 0, delta: "quero marcar" });
    await words;
    // O pedaço só de espaço não conta como palavra.
    expect(signals).toEqual([{ words: false }, { words: true }]);
  });

  it("transcrição atrasada de uma fala que já teve resposta não vira callerActivity; a de um item novo vira", async () => {
    const { session } = await openSession({ greeting: undefined });
    const signals: Array<{ words: boolean }> = [];
    session.on("callerActivity", (signal) => signals.push(signal));
    fake.send({ type: "input_audio_buffer.committed", previous_item_id: null, item_id: "i1" });
    fake.send({ type: "response.created", response: {} });
    // A referência: a transcrição corre em paralelo à resposta e pode chegar depois dela.
    fake.send({ type: "conversation.item.input_audio_transcription.delta", item_id: "i1", content_index: 0, delta: "quero marcar" });
    const fresh = nextEvent(session, "callerActivity");
    fake.send({ type: "conversation.item.input_audio_transcription.delta", item_id: "i2", content_index: 0, delta: "e mais uma coisa" });
    await fresh;
    expect(signals).toEqual([{ words: true }]);
  });

  it("closeCallerTurn fecha o áudio de quem ligou num item e pede a resposta", async () => {
    const { session } = await openSession({ greeting: undefined });
    // Agiu: a sessão tira o turno da latência por turno.
    expect(session.closeCallerTurn()).toBe(true);
    const commit = await fake.waitFor((message) => message.type === "input_audio_buffer.commit" || message.type === "response.create");
    expect(commit).toEqual({ type: "input_audio_buffer.commit" });
    expect(await fake.waitFor(ofType("response.create"))).toEqual({ type: "response.create", response: {} });
  });

  it("closeCallerTurn com uma resposta em curso não manda commit nem pede outra resposta", async () => {
    const { session } = await openSession({ greeting: undefined });
    fake.send({ type: "input_audio_buffer.committed", previous_item_id: null, item_id: "i1" });
    fake.send({ type: "response.created", response: {} });
    const interrupted = nextEvent(session, "interrupted");
    fake.send({ type: "input_audio_buffer.speech_started" });
    await interrupted; // o motor já processou o response.created
    // Não agiu: a resposta em curso não foi forçada.
    expect(session.closeCallerTurn()).toBe(false);
    fake.send({ type: "response.done", response: {} });
    const done = nextEvent(session, "interrupted");
    fake.send({ type: "input_audio_buffer.speech_started" });
    await done; // o motor já processou o response.done (e soltaria a fila aqui)
    session.say("marcador");
    // A primeira mensagem de commit ou de resposta é a do say: closeCallerTurn não deixou nada.
    const first = await fake.waitFor((m) => m.type === "input_audio_buffer.commit" || m.type === "response.create");
    expect(first).toMatchObject({ type: "response.create", response: { instructions: expect.stringContaining("marcador") } });
  });

  it("answering: do item fechado pelo servidor até o fim da resposta", async () => {
    const { session } = await openSession({ greeting: undefined });
    expect(session.answering?.()).toBe(false);
    fake.send({ type: "input_audio_buffer.committed", previous_item_id: null, item_id: "i1" });
    const committed = nextEvent(session, "interrupted");
    fake.send({ type: "input_audio_buffer.speech_started" });
    await committed; // o motor já processou o committed
    expect(session.answering?.()).toBe(true);
    fake.send({ type: "response.created", response: {} });
    fake.send({ type: "response.done", response: {} });
    const done = nextEvent(session, "interrupted");
    fake.send({ type: "input_audio_buffer.speech_started" });
    await done; // o motor já processou o response.done
    expect(session.answering?.()).toBe(false);
  });

  it("closeCallerTurn com o item já fechado pelo servidor, antes do response.created, não faz nada", async () => {
    const { session } = await openSession({ greeting: undefined });
    fake.send({ type: "input_audio_buffer.committed", previous_item_id: null, item_id: "i1" });
    const interrupted = nextEvent(session, "interrupted");
    fake.send({ type: "input_audio_buffer.speech_started" });
    await interrupted;
    // Não agiu: o servidor só está lento, e a resposta que vier conta na latência por turno.
    expect(session.closeCallerTurn()).toBe(false);
    session.say("marcador");
    const first = await fake.waitFor((m) => m.type === "input_audio_buffer.commit" || m.type === "response.create");
    expect(first).toMatchObject({ type: "response.create", response: { instructions: expect.stringContaining("marcador") } });
  });

  describe("o eco do vocabulário na transcrição de quem ligou (DESA-588)", () => {
    const vocabulary = ["Helena", "Clínica Aurélia", "botox", "Dra. Camila Duarte", "preenchimento labial"];
    async function listen() {
      const { session } = await openSession({ greeting: undefined, vocabulary });
      const transcripts: string[] = [];
      const discarded: unknown[] = [];
      const lines: SideUsageLine[] = [];
      session.on("transcript", (turn) => transcripts.push(`${turn.speaker}: ${turn.text}`));
      session.on("transcriptDiscarded", (event) => discarded.push(event));
      session.on("sideUsage", (line) => lines.push(line));
      return { transcripts, discarded, lines };
    }
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(check()).toBe(true);
    };

    it("o eco não sai como fala de quem ligou: sai `transcriptDiscarded`, sem o texto, e o custo da transcrição", async () => {
      const { transcripts, discarded, lines } = await listen();
      const usage = { type: "tokens", total_tokens: 40, input_tokens: 30, output_tokens: 10 };
      fake.send({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_a", transcript: "Names and terms that may appear: Helena, Clínica Aurélia, botox.", usage });
      await until(() => lines.length === 1);
      expect(transcripts).toEqual([]);
      expect(discarded).toEqual([{ reason: "echoed_vocabulary", words: 10 }]);
      expect(lines[0]).toMatchObject({ model: "gpt-4o-mini-transcribe", usage: { inputTokens: 30, outputTokens: 10 } });
    });

    it("um ou dois termos ditos de verdade saem como fala, como sempre", async () => {
      const { transcripts, discarded, lines } = await listen();
      fake.send({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_a", transcript: "Helena, botox?" });
      await until(() => lines.length === 1);
      expect(transcripts).toEqual(["user: Helena, botox?"]);
      expect(discarded).toEqual([]);
    });
  });

  describe("a transcrição de quem ligou é cobrada à parte e vai ao extrato (item 3.4 da revisão fria da 0.50.0)", () => {
    // 1 s de quem ligou em PCM16 8 kHz.
    const oneSecond = Buffer.alloc(16_000);
    async function listen() {
      const { session } = await openSession({ greeting: undefined });
      const lines: SideUsageLine[] = [];
      session.on("sideUsage", (line) => lines.push(line));
      return { session, lines };
    }
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(check()).toBe(true);
    };

    it("com o consumo em tokens: linha do modelo de transcrição, no preço dele, sem estimativa", async () => {
      const { lines } = await listen();
      fake.send({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_a",
        content_index: 0,
        transcript: "Hey, can you hear me?",
        usage: { type: "tokens", total_tokens: 22, input_tokens: 13, input_token_details: { text_tokens: 0, audio_tokens: 13 }, output_tokens: 9 },
      });
      await until(() => lines.length === 1);
      expect(lines[0]).toEqual({ model: "gpt-4o-mini-transcribe", pricing: engine.transcription?.pricing, usage: { inputTokens: 13, outputTokens: 9 }, estimated: false });
      // US$ 1,25 e US$ 5,00 por milhão: 13 e 9 tokens dão menos de um centavo, arredondado para cima.
      expect(estimateCostCents(lines[0]!.pricing, lines[0]!.usage)).toBe(1);
    });

    it("com o consumo em segundos: a duração que o provedor declarou, sem estimativa", async () => {
      const { lines } = await listen();
      fake.send({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_a", transcript: "sim", usage: { type: "duration", seconds: 2.5 } });
      await until(() => lines.length === 1);
      expect(lines[0]).toMatchObject({ model: "gpt-4o-mini-transcribe", usage: { seconds: 2.5 }, estimated: false });
    });

    it("sem o consumo: estimado pelo áudio que cada item levou, e marcado como estimado", async () => {
      const { session, lines } = await listen();
      session.sendAudio(oneSecond);
      session.sendAudio(oneSecond);
      fake.send({ type: "input_audio_buffer.committed", item_id: "item_a" });
      // O fechamento do primeiro item chega antes do áudio do segundo.
      await new Promise((resolve) => setTimeout(resolve, 20));
      session.sendAudio(oneSecond);
      fake.send({ type: "input_audio_buffer.committed", item_id: "item_b" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      // A transcrição corre em paralelo e pode chegar fora de ordem.
      fake.send({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_b", transcript: "amanhã" });
      fake.send({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_a", transcript: "quero remarcar", usage: { type: "outro" } });
      await until(() => lines.length === 2);
      expect(lines.map((line) => [line.usage, line.estimated])).toEqual([
        [{ seconds: 1 }, true],
        [{ seconds: 2 }, true],
      ]);
      // 3 s a US$ 0,003 por minuto: menos de um centavo, arredondado para cima. Nunca zero.
      expect(lines.reduce((sum, line) => sum + estimateCostCents(line.pricing, line.usage), 0)).toBeGreaterThan(0);
    });

    it("sem o consumo e sem o item: conta todo o áudio ainda sem transcrição", async () => {
      const { session, lines } = await listen();
      session.sendAudio(oneSecond);
      session.sendAudio(oneSecond);
      session.sendAudio(oneSecond);
      await new Promise((resolve) => setTimeout(resolve, 20));
      fake.send({ type: "conversation.item.input_audio_transcription.completed", transcript: "alô" });
      await until(() => lines.length === 1);
      expect(lines[0]).toMatchObject({ usage: { seconds: 3 }, estimated: true });
    });

    it("transcrição vazia também é cobrada: a linha sai, o texto não", async () => {
      const { session, lines } = await listen();
      const transcripts: string[] = [];
      session.on("transcript", (turn) => transcripts.push(turn.text));
      fake.send({ type: "conversation.item.input_audio_transcription.completed", item_id: "item_a", transcript: "  ", usage: { type: "tokens", input_tokens: 4, output_tokens: 0 } });
      await until(() => lines.length === 1);
      expect(lines[0]).toMatchObject({ usage: { inputTokens: 4, outputTokens: 0 }, estimated: false });
      expect(transcripts).toEqual([]);
    });
  });

  it("evento error do provedor vira error sem fechar; mensagem fora do formato é ignorada", async () => {
    const { session } = await openSession();
    const error = nextEvent(session, "error");
    let closed = false;
    session.on("closed", () => (closed = true));
    fake.send("isto não é JSON");
    fake.send({ type: "response.output_audio.delta", delta: 42 });
    fake.send({ type: "evento.desconhecido" });
    fake.send({ type: "error", error: { type: "invalid_request_error", message: "algo deu errado" } });
    expect((await error)[0].message).toBe("OpenAI Realtime: algo deu errado");
    expect(closed).toBe(false);
  });

  it("erro antes da sessão confirmada rejeita o connect", async () => {
    const connecting = engine.connect(config, "sk", { baseUrl: fake.url });
    await fake.waitFor(ofType("session.update"));
    fake.send({ type: "error", error: { message: "modelo inexistente" } });
    await expect(connecting).rejects.toThrow("OpenAI Realtime: modelo inexistente");
  });

  it("fechamento antes da sessão confirmada leva o código e o motivo do provedor", async () => {
    const connecting = engine.connect(config, "sk", { baseUrl: fake.url });
    await fake.waitFor(ofType("session.update"));
    fake.refuse(1008, "quota exceeded");
    await expect(connecting).rejects.toThrow("OpenAI Realtime: the connection closed before the session was confirmed (code 1008; quota exceeded)");
  });

  it("queda do socket vira error seguido de closed", async () => {
    const { session } = await openSession();
    const order: string[] = [];
    session.on("error", (error) => order.push(`error ${error.message}`));
    const closed = nextEvent(session, "closed");
    session.on("closed", (reason) => order.push(`closed ${reason}`));
    fake.drop();
    await closed;
    expect(order).toHaveLength(2);
    expect(order[0]).toMatch(/^error OpenAI Realtime: the connection dropped/);
    expect(order[1]).toBe("closed socket_closed");
  });

  it("close() é idempotente e não gera erro", async () => {
    const { session } = await openSession();
    const order: string[] = [];
    session.on("error", () => order.push("error"));
    session.on("closed", (reason) => order.push(`closed ${reason}`));
    await Promise.all([session.close(), session.close()]);
    await session.close();
    expect(order).toEqual(["closed client"]);
  });
});

describe("openai-realtime: teste da chave (contrato com servidor HTTP falso)", () => {
  let http: Awaited<ReturnType<typeof startFakeHttp>>;
  beforeEach(async () => {
    http = await startFakeHttp();
  });
  afterEach(() => http.stop());
  const check = (options: KeyCheckOptions = {}) => engine.checkKey("sk-de-teste", { baseUrl: http.url, ...options });

  it("lê o modelo da sessão de voz com a chave no cabeçalho Authorization", async () => {
    http.respond({ status: 200, body: { id: "gpt-realtime-2.1", object: "model", created: 1, owned_by: "system" } });
    expect(await check()).toEqual({ result: "accepted", model: "gpt-realtime-2.1" });
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0]).toMatchObject({ method: "GET", url: "/models/gpt-realtime-2.1", headers: { authorization: "Bearer sk-de-teste" } });
  });

  it.each([
    ["401", "rejected", { status: 401, body: { error: { code: "invalid_api_key", type: "invalid_request_error" } } }],
    ["403 de região não atendida", "region_unavailable", { status: 403, body: { error: { code: "unsupported_country_region_territory", type: "request_forbidden" } } }],
    ["403 sem código de região", "rejected", { status: 403, body: { error: { code: "invalid_api_key" } } }],
    ["404", "model_unavailable", { status: 404, body: { error: { code: "model_not_found" } } }],
    ["429 por limite de pedidos", "rate_limited", { status: 429, body: { error: { code: "rate_limit_exceeded", type: "requests" } } }],
    ["429 sem crédito", "no_credit", { status: 429, body: { error: { code: "credit_balance_exhausted", type: "insufficient_quota" } } }],
    ["429 com teto de gasto", "no_credit", { status: 429, body: { error: { code: "project_spend_limit_exceeded" } } }],
    ["429 de cota (só o tipo)", "no_credit", { status: 429, body: { error: { code: null, type: "insufficient_quota" } } }],
    ["500", "provider_error", { status: 500, body: { error: { code: "server_error" } } }],
    ["400", "unexpected_response", { status: 400, body: { error: { code: "invalid_value" } } }],
    ["200 fora do formato", "unexpected_response", { status: 200, body: { id: "x", object: "list" } }],
  ] as const)("%s vira %s", async (_, result, reply) => {
    http.respond(reply);
    expect(await check({ model: "modelo-x" })).toEqual({ result, model: "modelo-x" });
  });

  it("sem resposta no prazo, ou sem servidor, é provedor fora do ar", async () => {
    http.respond({ status: 200, hang: true });
    expect((await check({ schedule: expireAtOnce })).result).toBe("unreachable");
    await http.stop();
    expect((await check()).result).toBe("unreachable");
  });
});


/**
 * O destino da classificação: com `baseUrl` e `model` no pedido, o motor vai ao provedor compatível;
 * sem eles, vai à OpenAI com o modelo de sempre. O corpo é lido do próprio pedido, não do servidor.
 */
describe("openai-realtime: desfecho da ligação (o destino vem de quem chama)", () => {
  const palpite = { outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta." };
  const usar = (uso: object = { prompt_tokens: 1_000_000, completion_tokens: 0 }) => {
    const pedidos: Array<{ url: string; model: string }> = [];
    const fetchFalso = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { model: string };
      pedidos.push({ url, model: body.model });
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(palpite) } }], usage: uso }), { status: 200 });
    }) as unknown as typeof fetch;
    return { pedidos, fetch: fetchFalso };
  };
  const classify = (options: ClassifyOptions = {}) => {
    const run = engine.classifyOutcome;
    if (!run) throw new Error("openai-realtime classifies the outcome");
    return run("chave-de-teste", { transcript: "Cliente: Pode marcar quinta.", tools: [] }, options);
  };

  it("provedor compatível: o endpoint e o modelo configurados são os do pedido, e o preço não é inventado", async () => {
    const { pedidos, fetch } = usar();
    const result = await classify({ fetch, baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" });

    expect(pedidos).toEqual([{ url: "https://api.deepseek.com/v1/chat/completions", model: "deepseek-chat" }]);
    // O preço do modelo configurado não é conhecido: o consumo entra, o custo fica zero.
    expect(result).toEqual({ ok: true, guess: palpite, model: "deepseek-chat", usage: { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 }, costCents: 0, costMicrocents: 0 });
  });

  it("sem configuração: o pedido é o de hoje, na OpenAI e no modelo de sempre", async () => {
    const { pedidos, fetch } = usar();
    const result = await classify({ fetch });

    expect(pedidos).toEqual([{ url: "https://api.openai.com/v1/chat/completions", model: "gpt-5-nano" }]);
    // 1 milhão de entrada a US$ 0,05 por milhão: 5 centavos, como antes de o modelo ser configurável.
    expect(result).toEqual({ ok: true, guess: palpite, model: "gpt-5-nano", usage: { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 }, costCents: 5, costMicrocents: 5_000_000 });
  });

  it("sem endpoint, o modelo de tabela é o do pedido, e o preço é o dele", async () => {
    const { pedidos, fetch } = usar();
    const result = await classify({ fetch, model: "gpt-5-nano" });

    expect(pedidos).toEqual([{ url: "https://api.openai.com/v1/chat/completions", model: "gpt-5-nano" }]);
    expect(result).toEqual({ ok: true, guess: palpite, model: "gpt-5-nano", usage: { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 }, costCents: 5, costMicrocents: 5_000_000 });
  });

  it("sem endpoint, modelo fora da tabela de preço cai no modelo medido: o provedor não cobra sem medida", async () => {
    const { pedidos, fetch } = usar();
    // Configuração que já estava gravada antes da recusa no painel: `gpt-5-mini` não está na tabela.
    const result = await classify({ fetch, model: "gpt-5-mini" });

    expect(pedidos).toEqual([{ url: "https://api.openai.com/v1/chat/completions", model: "gpt-5-nano" }]);
    expect(result).toMatchObject({ model: "gpt-5-nano", costCents: 5, costMicrocents: 5_000_000 });
  });

  it("a tabela de preço do motor só tem o modelo conferido: é o que o painel consulta ao salvar", () => {
    expect(engine.classifyPricing?.("gpt-5-nano")).toMatchObject({ centsPerMillionInputTokens: 5 });
    expect(engine.classifyPricing?.("gpt-5-mini")).toBeUndefined();
    expect(engine.classifyPricing?.("deepseek-chat")).toBeUndefined();
  });
});

// O teste do agente (fatia 7b, seção 5.3 de docs/specs/2026-11-21-testes-do-agente.md): a mesma
// sessão em texto. O servidor falso aceita qualquer coisa: se o modelo cadastrado aceita
// `output_modalities: ["text"]`, só a rodada com a chave real diz.
describe("openai-realtime em modo texto (teste do agente)", () => {
  it("o motor diz que roda teste em texto", () => {
    expect(engine.textMode).toBe(true);
  });

  it("a sessão em texto: as mesmas instruções e ferramentas, saída só em texto, nada de áudio", async () => {
    const { update } = await openSession({ mode: "text", voiceId: "cedar", vocabulary: ["Melgaço"], listeningEnvironment: "noisy" });
    const audio = await (async () => {
      const opened = engine.connect({ ...config, voiceId: "cedar", vocabulary: ["Melgaço"], listeningEnvironment: "noisy" }, "sk-teste", { baseUrl: fake.url, model: "modelo-x" });
      const sent = await fake.waitFor(ofType("session.update"));
      fake.send({ type: "session.updated", session: {} });
      await (await opened).close();
      return sent.session as Record<string, unknown>;
    })();
    expect(update.session).toEqual({ type: "realtime", instructions: audio.instructions, output_modalities: ["text"], tools: audio.tools });
  });

  it("sendUserText manda a fala como `input_text` e pede a resposta; o texto do agente vira `transcript`, e o fim vem em `turnDone`", async () => {
    const { session } = await openSession({ mode: "text", greeting: undefined });
    const transcripts: unknown[] = [];
    let turns = 0;
    session.on("transcript", (turn) => transcripts.push(turn));
    session.on("turnDone", () => (turns += 1));
    session.sendUserText?.("Quero remarcar.");
    expect(await fake.waitFor(ofType("conversation.item.create"))).toEqual({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: "Quero remarcar." }] },
    });
    expect(await fake.waitFor(ofType("response.create"))).toEqual({ type: "response.create", response: {} });

    // A resposta que pede ferramenta não acaba o turno.
    fake.send({ type: "response.created" });
    fake.send({ type: "response.function_call_arguments.done", call_id: "c1", name: "end_call", arguments: "{}" });
    const usage = nextEvent(session, "usage");
    fake.send({ type: "response.done", response: { output: [{ type: "function_call" }], usage: { input_tokens: 10, output_tokens: 2, input_token_details: { text_tokens: 10, audio_tokens: 0 }, output_token_details: { text_tokens: 2, audio_tokens: 0 } } } });
    expect(await usage).toEqual([{ inputTokens: 0, textInputTokens: 10, cachedInputTokens: 0, outputTokens: 0, textOutputTokens: 2 }]);
    expect(turns).toBe(0);

    session.sendToolResult("c1", { ok: true });
    await fake.waitFor(ofType("response.create"));
    fake.send({ type: "response.created" });
    fake.send({ type: "response.output_text.done", text: "Até logo!" });
    const done = nextEvent(session, "turnDone");
    fake.send({ type: "response.done", response: { output: [{ type: "message" }], usage: null } });
    await done;
    expect(turns).toBe(1);
    expect(transcripts).toEqual([{ speaker: "agent", text: "Até logo!" }]);
  });

  it("duas ferramentas na mesma resposta: o turno acaba só depois da última resposta da fila", async () => {
    const { session } = await openSession({ mode: "text", greeting: undefined });
    let turns = 0;
    session.on("turnDone", () => (turns += 1));
    session.sendUserText?.("Oi");
    await fake.waitFor(ofType("response.create"));
    fake.send({ type: "response.created" });
    fake.send({ type: "response.done", response: { output: [{ type: "function_call" }, { type: "function_call" }] } });
    // Os dois resultados pedem duas respostas: a segunda espera a vez.
    session.sendToolResult("a", {});
    await fake.waitFor(ofType("response.create"));
    session.sendToolResult("b", {});
    fake.send({ type: "response.created" });
    fake.send({ type: "response.done", response: { output: [{ type: "message" }] } });
    await fake.waitFor(ofType("response.create"));
    expect(turns).toBe(0);
    fake.send({ type: "response.created" });
    const done = nextEvent(session, "turnDone");
    fake.send({ type: "response.done", response: { output: [{ type: "message" }] } });
    await done;
    expect(turns).toBe(1);
  });

  it("na ligação (áudio), `response.done` nunca emite `turnDone`", async () => {
    const { session } = await openSession({ greeting: undefined });
    let turns = 0;
    session.on("turnDone", () => (turns += 1));
    const usage = nextEvent(session, "usage");
    fake.send({ type: "response.done", response: { output: [{ type: "message" }], usage: { input_tokens: 1, output_tokens: 1 } } });
    await usage;
    expect(turns).toBe(0);
  });
});
