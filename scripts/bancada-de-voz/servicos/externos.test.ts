/**
 * Use local WebSocket stubs on port 0 with no real provider key. Verify endpoint, headers,
 * configuration, audio, and close. Check partial and final results, usage, errors, invalid schema,
 * and key redaction.
 */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ws, type WebSocket } from "../dependencias";
import type { Linha } from "../linhas";
import type { Relogio } from "../tempo-real";
import { criarAssemblyAI } from "./assemblyai";
import { criarDeepgram } from "./deepgram";
import { criarSoniox } from "./soniox";
import type { EventosDaSessao, ServicoMedido } from "./tipos";

const CHAVE = "chave-falsa-0123456789abcdef";
const VOCABULARIO = ["Mendonça", "ARCANEX Voice"];

interface ServidorFalso {
  url: string;
  pedido: { url: string; autorizacao: string };
  textos: string[];
  binarios: number;
  mandar(mensagem: unknown): void;
  fechar(codigo?: number): void;
  parar(): Promise<void>;
}

const servidores: ServidorFalso[] = [];
afterEach(async () => {
  await Promise.all(servidores.splice(0).map((s) => s.parar()));
  vi.restoreAllMocks();
});

/** `aoTexto` responde a cada mensagem de texto do cliente. `recusar` devolve HTTP na abertura. */
async function servidorFalso(opcoes: { aoTexto?: (texto: string, s: ServidorFalso) => void; recusar?: number } = {}): Promise<ServidorFalso> {
  const servidor = new ws.WebSocketServer({
    port: 0,
    host: "127.0.0.1",
    ...(opcoes.recusar ? { verifyClient: (_info: unknown, pronto: (ok: boolean, codigo?: number) => void) => pronto(false, opcoes.recusar) } : {}),
  });
  await once(servidor, "listening");
  let cliente: WebSocket | undefined;
  const falso: ServidorFalso = {
    url: `ws://127.0.0.1:${(servidor.address() as AddressInfo).port}/caminho`,
    pedido: { url: "", autorizacao: "" },
    textos: [],
    binarios: 0,
    mandar: (m) => cliente?.send(typeof m === "string" ? m : JSON.stringify(m)),
    fechar: (codigo = 1000) => cliente?.close(codigo),
    parar: async () => {
      for (const s of servidor.clients) s.terminate();
      await new Promise((resolve) => servidor.close(resolve));
    },
  };
  servidor.on("connection", (socket, pedido) => {
    cliente = socket;
    falso.pedido.url = pedido.url ?? "";
    falso.pedido.autorizacao = pedido.headers.authorization ?? "";
    socket.on("message", (dado, binario) => {
      if (binario) falso.binarios++;
      else {
        falso.textos.push(dado.toString());
        opcoes.aoTexto?.(dado.toString(), falso);
      }
    });
  });
  servidores.push(falso);
  return falso;
}

/** Wait for loopback network state without relying on host time, up to 400 ticks of 5 ms each. */
async function ate(condicao: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condicao(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(condicao()).toBe(true);
}

function relogioFalso(): Relogio {
  let agora = 0;
  return { agora: () => (agora += 10), esperarAte: async () => {} };
}

function coletor(): EventosDaSessao & { parciais: string[]; finais: string[]; erros: Error[] } {
  const c = { parciais: [] as string[], finais: [] as string[], erros: [] as Error[] };
  return { ...c, parcial: (t) => c.parciais.push(t), final: (t) => c.finais.push(t), erro: (e) => c.erros.push(e) };
}

async function abrir(servico: ServicoMedido, linha: Linha = "estreita", vocabulario: readonly string[] = VOCABULARIO) {
  const eventos = coletor();
  const sessao = await servico.abrir({ idioma: "pt-BR", vocabulario }, linha, eventos, relogioFalso());
  return { eventos, sessao };
}

describe("deepgram", () => {
  const resultado = (texto: string, final: boolean) => ({ type: "Results", is_final: final, speech_final: final, channel: { alternatives: [{ transcript: texto, confidence: 0.9 }] } });

  it("opens with model, language, audio, partial results, and vocabulary in the URL and sends the key only in the header", async () => {
    const s = await servidorFalso({ aoTexto: (t, srv) => JSON.parse(t).type === "CloseStream" && (srv.mandar({ type: "Metadata", duration: 1 }), srv.fechar()) });
    const { eventos, sessao } = await abrir(criarDeepgram({ url: s.url, chave: () => CHAVE }));
    const url = new URL(s.pedido.url, "ws://x");
    expect(Object.fromEntries([...url.searchParams].filter(([k]) => k !== "keyterm"))).toMatchObject({ model: "nova-3", language: "pt-BR", encoding: "linear16", sample_rate: "8000", channels: "1", interim_results: "true" });
    expect(url.searchParams.getAll("keyterm")).toEqual(VOCABULARIO);
    expect(s.pedido.autorizacao).toBe(`Token ${CHAVE}`);
    expect(s.pedido.url).not.toContain(CHAVE);

    for (let i = 0; i < 3; i++) sessao.enviar(Buffer.alloc(320));
    await ate(() => s.binarios === 3);
    s.mandar(resultado("Miguel Men", false));
    s.mandar(resultado("", false));
    s.mandar(resultado("Miguel Mendonça.", true));
    await ate(() => eventos.finais.length === 1);
    expect(eventos.parciais).toEqual(["Miguel Men"]);
    expect(eventos.finais).toEqual(["Miguel Mendonça."]);

    expect(await sessao.fechar()).toEqual({ custoUsd: null });
    expect(JSON.parse(s.textos.at(-1) ?? "{}")).toEqual({ type: "CloseStream" });
    expect(eventos.erros).toEqual([]);
  });

  it("uses 16 kHz for a wideband line and omits keyterm without vocabulary", async () => {
    const s = await servidorFalso({ aoTexto: (_t, srv) => srv.fechar() });
    const { sessao } = await abrir(criarDeepgram({ url: s.url, chave: () => CHAVE }), "larga", []);
    const url = new URL(s.pedido.url, "ws://x");
    expect(url.searchParams.get("sample_rate")).toBe("16000");
    expect(url.searchParams.getAll("keyterm")).toEqual([]);
    await sessao.fechar();
  });

  it("reports schema errors without payloads and provider errors without keys", async () => {
    const s = await servidorFalso({ aoTexto: (_t, srv) => srv.fechar() });
    const { eventos, sessao } = await abrir(criarDeepgram({ url: s.url, chave: () => CHAVE }));
    s.mandar({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: 42 }] } });
    s.mandar({ type: "Desconhecido", texto: "fala secreta" });
    s.mandar({ type: "Error", variant: "Auth", description: `chave ${CHAVE} recusada` });
    await ate(() => eventos.erros.length === 3);
    expect(eventos.erros[0]?.message).toMatch(/does not match the schema \(.*channel\.alternatives\.0\.transcript/);
    expect(eventos.erros[1]?.message).not.toContain("fala secreta");
    expect(eventos.erros[2]?.message).toBe("deepgram: Auth: chave *** recusada");
    expect(eventos.finais).toEqual([]);
    await sessao.fechar();
  });

  it("reports the HTTP error for a refused connection and skips a service with no key", async () => {
    const s = await servidorFalso({ recusar: 401 });
    await expect(criarDeepgram({ url: s.url, chave: () => CHAVE }).abrir({ idioma: "pt-BR", vocabulario: [] }, "estreita", coletor(), relogioFalso())).rejects.toThrow("deepgram: refused the connection (HTTP 401)");
    expect(criarDeepgram({ chave: () => undefined }).indisponivel()).toBe("API key missing (BANCADA_DEEPGRAM_API_KEY)");
    expect(criarDeepgram({ chave: () => CHAVE }).indisponivel()).toBeNull();
  });

  it("reports a mid-session disconnect as an error", async () => {
    const s = await servidorFalso();
    const { eventos, sessao } = await abrir(criarDeepgram({ url: s.url, chave: () => CHAVE }));
    s.fechar(1011);
    await ate(() => eventos.erros.length === 1);
    expect(eventos.erros[0]?.message).toBe("deepgram: closed the connection early (code 1011)");
    await sessao.fechar();
  });
});

describe("assemblyai", () => {
  const turno = (transcript: string, fim: boolean, formatado: boolean, words: { text: string }[] = []) => ({ type: "Turn", turn_order: 0, transcript, end_of_turn: fim, turn_is_formatted: formatado, end_of_turn_confidence: 0.5, words, utterance: "" });

  it("opens with the multilingual model, sample rate, encoding, vocabulary and authorization header", async () => {
    const s = await servidorFalso({
      aoTexto: (t, srv) => {
        if (JSON.parse(t).type !== "Terminate") return;
        srv.mandar({ type: "Termination", audio_duration_seconds: 30, session_duration_seconds: 36 });
        srv.fechar();
      },
    });
    const { eventos, sessao } = await abrir(criarAssemblyAI({ url: s.url, chave: () => CHAVE }));
    const url = new URL(s.pedido.url, "ws://x");
    expect(Object.fromEntries(url.searchParams)).toEqual({ speech_model: "universal-streaming-multilingual", sample_rate: "8000", encoding: "pcm_s16le", format_turns: "true", keyterms_prompt: JSON.stringify(VOCABULARIO) });
    expect(s.pedido.autorizacao).toBe(CHAVE);

    s.mandar({ type: "Begin", id: "x", expires_at: 1, configuration: { model: "universal-streaming-multilingual" } });
    sessao.enviar(Buffer.alloc(320));
    await ate(() => s.binarios === 1);
    s.mandar(turno("", false, false, [{ text: "miguel" }]));
    s.mandar(turno("miguel mendonça", true, false));
    s.mandar(turno("Miguel Mendonça.", true, true));
    await ate(() => eventos.finais.length === 1);
    expect(eventos.parciais).toEqual(["miguel"]);
    expect(eventos.finais).toEqual(["Miguel Mendonça."]);

    const { custoUsd } = await sessao.fechar();
    expect(custoUsd).toBeCloseTo((36 / 3600) * 0.15, 10);
    expect(JSON.parse(s.textos.at(-1) ?? "{}")).toEqual({ type: "Terminate" });
    expect(eventos.erros).toEqual([]);
  });

  it("rejects a mismatched model, redacts the key from the error, and estimates cost without Termination", async () => {
    const s = await servidorFalso({ aoTexto: (_t, srv) => srv.fechar() });
    const { eventos, sessao } = await abrir(criarAssemblyAI({ url: s.url, chave: () => CHAVE }), "larga", []);
    expect(new URL(s.pedido.url, "ws://x").searchParams.has("keyterms_prompt")).toBe(false);
    expect(new URL(s.pedido.url, "ws://x").searchParams.get("sample_rate")).toBe("16000");
    s.mandar({ type: "Begin", id: "x", configuration: { model: "universal-streaming-english" } });
    s.mandar({ error: `Invalid API key ${CHAVE}` });
    s.mandar({ type: "Turn", transcript: "sem os outros campos" });
    await ate(() => eventos.erros.length === 3);
    expect(eventos.erros.map((e) => e.message)).toEqual([
      'assemblyai: the service applied model "universal-streaming-english" instead of "universal-streaming-multilingual"',
      "assemblyai: Invalid API key ***",
      expect.stringMatching(/^assemblyai: response does not match the schema/),
    ]);
    expect(await sessao.fechar()).toEqual({ custoUsd: null });
  });

  it("skips when the key is missing and reserves three times the price because billing uses session duration", () => {
    const servico = criarAssemblyAI({ chave: () => undefined });
    expect(servico.indisponivel()).toBe("API key missing (BANCADA_ASSEMBLYAI_API_KEY)");
    expect(servico.preco.tetoUsdPorMinuto).toBeCloseTo(3 * servico.preco.usdPorMinuto, 12);
  });
});

describe("soniox", () => {
  it("keeps the key in the header and sends configuration before audio", async () => {
    const s = await servidorFalso({
      aoTexto: (t, srv) => {
        if (t !== "") return;
        srv.mandar({ tokens: [], final_audio_proc_ms: 900, total_audio_proc_ms: 900, finished: true });
        srv.fechar();
      },
    });
    const { eventos, sessao } = await abrir(criarSoniox({ url: s.url, chave: () => CHAVE }));
    expect(s.pedido.autorizacao).toBe(`Bearer ${CHAVE}`);
    await ate(() => s.textos.length === 1);
    const config = JSON.parse(s.textos[0] ?? "{}") as Record<string, unknown>;
    expect(config).toEqual({ model: "stt-rt-v6", audio_format: "pcm_s16le", sample_rate: 8000, num_channels: 1, language_hints: ["pt"], enable_endpoint_detection: true, context: { terms: VOCABULARIO } });
    expect(s.textos[0]).not.toContain(CHAVE);

    sessao.enviar(Buffer.alloc(320));
    await ate(() => s.binarios === 1);
    s.mandar({ tokens: [{ text: "Mi", is_final: false }], final_audio_proc_ms: 0, total_audio_proc_ms: 100 });
    s.mandar({ tokens: [{ text: "Miguel", is_final: true }, { text: " Men", is_final: false }] });
    s.mandar({ tokens: [{ text: " Men", is_final: true }, { text: "donça", is_final: true }, { text: "<end>", is_final: true }] });
    s.mandar({ tokens: [{ text: " tudo", is_final: true }] });
    await ate(() => eventos.finais.length === 1 && eventos.parciais.length === 3);
    // Emit the full transcript at <end> so words split between tokens are joined.
    expect(eventos.finais).toEqual(["Miguel Mendonça"]);
    expect(eventos.parciais).toEqual(["Mi", "Miguel Men", "tudo"]);

    expect(await sessao.fechar()).toEqual({ custoUsd: null });
    // An empty text frame closes the connection and flushes final text that has no <end> token.
    expect(s.textos.at(-1)).toBe("");
    expect(eventos.finais).toEqual(["Miguel Mendonça", "tudo"]);
    expect(eventos.erros).toEqual([]);
  });

  it("omits empty vocabulary context and reports provider and schema errors", async () => {
    const s = await servidorFalso({ aoTexto: (t, srv) => t === "" && srv.fechar() });
    const { eventos, sessao } = await abrir(criarSoniox({ url: s.url, chave: () => CHAVE }), "larga", []);
    await ate(() => s.textos.length === 1);
    const config = JSON.parse(s.textos[0] ?? "{}") as Record<string, unknown>;
    expect(config.sample_rate).toBe(16000);
    expect("context" in config).toBe(false);
    s.mandar({ error_code: 401, error_type: "unauthenticated", error_message: `bad key ${CHAVE}` });
    s.mandar({ tokens: [{ text: 1 }] });
    await ate(() => eventos.erros.length === 2);
    expect(eventos.erros[0]?.message).toBe("soniox: unauthenticated: bad key ***");
    expect(eventos.erros[1]?.message).toMatch(/^soniox: response does not match the schema \(tokens\.0/);
    await sessao.fechar();
  });
});

describe("redacts the service key", () => {
  it("keeps all three keys out of output, events, and errors", async () => {
    const escrito: string[] = [];
    const guardar = (pedaco: string | Uint8Array): boolean => (escrito.push(String(pedaco)), true);
    vi.spyOn(process.stdout, "write").mockImplementation(guardar);
    vi.spyOn(process.stderr, "write").mockImplementation(guardar);
    const visto: string[] = [];
    for (const criar of [criarDeepgram, criarAssemblyAI, criarSoniox]) {
      const s = await servidorFalso({ aoTexto: (_t, srv) => srv.fechar(4001) });
      const servico = criar({ url: s.url, chave: () => CHAVE });
      const { eventos, sessao } = await abrir(servico);
      s.mandar({ type: "Error", error: CHAVE, error_code: 1, error_message: CHAVE, description: CHAVE });
      s.mandar(`texto que não é JSON ${CHAVE}`);
      await ate(() => eventos.erros.length >= 2);
      await sessao.fechar();
      visto.push(servico.rotulo, servico.modelo, servico.preco.fonte, s.pedido.url, ...eventos.parciais, ...eventos.finais, ...eventos.erros.map((e) => `${e.message} ${e.stack ?? ""}`));
      const recusa = await servidorFalso({ recusar: 403 });
      const falha = await criar({ url: recusa.url, chave: () => CHAVE }).abrir({ idioma: "pt-BR", vocabulario: [] }, "estreita", coletor(), relogioFalso()).catch((e: Error) => e);
      visto.push(String(falha), (falha as Error).stack ?? "");
    }
    vi.restoreAllMocks();
    expect(visto.length).toBeGreaterThan(10);
    for (const texto of [...visto, ...escrito]) expect(texto).not.toContain(CHAVE);
  });

  it("reports a failed connection with the service prefix and redacts its key", async () => {
    // A just-closed local port rejects the TCP connection before HTTP.
    const livre = new ws.WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(livre, "listening");
    const porta = (livre.address() as AddressInfo).port;
    await new Promise((resolve) => livre.close(resolve));
    const escrito: string[] = [];
    const guardar = (pedaco: string | Uint8Array): boolean => (escrito.push(String(pedaco)), true);
    vi.spyOn(process.stdout, "write").mockImplementation(guardar);
    vi.spyOn(process.stderr, "write").mockImplementation(guardar);
    const visto: string[] = [];
    for (const [id, criar] of [["deepgram", criarDeepgram], ["assemblyai", criarAssemblyAI], ["soniox", criarSoniox]] as const) {
      // Include a fixture key in the URL so an error echoing the endpoint would expose it without
      // redaction.
      const falha = await criar({ url: `ws://127.0.0.1:${porta}/${CHAVE}`, chave: () => CHAVE }).abrir({ idioma: "pt-BR", vocabulario: [] }, "estreita", coletor(), relogioFalso()).catch((e: Error) => e);
      expect(falha).toBeInstanceOf(Error);
      expect((falha as Error).message).toMatch(new RegExp(`^${id}: connection failed \\(`));
      visto.push(String(falha), (falha as Error).stack ?? "");
    }
    vi.restoreAllMocks();
    for (const texto of [...visto, ...escrito]) expect(texto).not.toContain(CHAVE);
  });
});
