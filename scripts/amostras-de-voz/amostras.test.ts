/**
 * Test samples with a stub engine, without network, credentials, or `ffmpeg`. Cover the cap,
 * stopping before a request that does not fit, skipping a provider without a key and exiting 0,
 * redacting output and the manifest, excluding divergent samples from `sample`, and matching the
 * manifest model to the engine default.
 */
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { EnginePricing, VoiceEngine, VoiceSession, VoiceSessionEvents } from "../../packages/voice-engine/src/types";
import { custoEmDolares } from "../bancada-de-voz/servicos/_motor-de-hoje";
import { FRASES, falouAFrase, gerarAmostras, lerTeto, MAXIMO_DE_FALA_S, PIOR_CASO_POR_PEDIDO, trechoDeSample, type Manifesto, type MotorDasAmostras, type Pecas } from "./amostras";
import { MOTORES } from "./motores";

const CHAVE = "sk-amostra-falsa-0123456789abcdef";
/** Stub a worst-case request cost of exactly US$ 0.10. */
const PRECO: EnginePricing = { centsPerMillionOutputTokens: 5000, centsPerMillionInputTokens: 0, centsPerMillionTextOutputTokens: 0, checkedOn: "2026-11-23", source: "teste" };
const PIOR = custoEmDolares(PRECO, PIOR_CASO_POR_PEDIDO);

/** Behavior of each stub engine voice when it receives `say`. */
type Comportamento = "fala" | "outra coisa" | "vaza a chave" | "fala a chave" | "sem usage" | "não para" | "uso parcial e não para" | "uso parcial e cala" | "uso parcial e cai";

interface Registro {
  conexoes: string[];
}

function motorFalso(vozes: Record<string, Comportamento>, registro: Registro): VoiceEngine {
  return {
    id: "falso",
    label: "Falso",
    provider: "none",
    processingLocation: { kind: "undeclared" },
    pricing: PRECO,
    voices: Object.keys(vozes).map((id) => ({ id })),
    checkKey: async () => ({ result: "not_needed" }),
    async connect(config, apiKey) {
      registro.conexoes.push(`${config.voiceId}/${config.language}`);
      if (apiKey !== CHAVE) throw new Error("chave errada");
      const ouvintes: Partial<{ [K in keyof VoiceSessionEvents]: VoiceSessionEvents[K][] }> = {};
      const emitir = <K extends keyof VoiceSessionEvents>(nome: K, ...args: Parameters<VoiceSessionEvents[K]>): void => {
        for (const ouvinte of ouvintes[nome] ?? []) (ouvinte as (...a: unknown[]) => void)(...args);
      };
      const comportamento = vozes[config.voiceId ?? ""] ?? "fala";
      const sessao: VoiceSession = {
        on(nome, ouvinte) {
          (ouvintes[nome] ??= []).push(ouvinte as never);
        },
        sendAudio() {},
        sendToolResult() {},
        closeCallerTurn: () => true,
        say(texto) {
          if (comportamento === "vaza a chave") {
            emitir("error", new Error(`401: chave ${apiKey} recusada`));
            emitir("closed", "socket_closed");
            return;
          }
          if (comportamento.startsWith("uso parcial")) {
            // Gemini sends partial `usageMetadata` during speech at a cost below the reservation.
            // The response never finishes.
            emitir("audio", Buffer.alloc(16000 * 2));
            emitir("usage", { outputTokens: 100 });
            if (comportamento === "uso parcial e não para") emitir("audio", Buffer.alloc((MAXIMO_DE_FALA_S + 1) * 16000));
            if (comportamento === "uso parcial e cai") emitir("closed", "socket_closed");
            return;
          }
          if (comportamento === "não para") {
            emitir("audio", Buffer.alloc((MAXIMO_DE_FALA_S + 1) * 16000));
            return;
          }
          emitir("audio", Buffer.alloc(16000 * 4));
          const falado = comportamento === "outra coisa" ? "Claro! Posso ajudar com isso." : comportamento === "fala a chave" ? `a chave é ${apiKey}` : texto.toUpperCase();
          emitir("transcript", { speaker: "agent", text: falado });
          // Small actual cost: 800 output tokens at US$ 50/M = US$ 0.04.
          if (comportamento !== "sem usage") emitir("usage", { outputTokens: 800 });
        },
        async close() {},
      };
      return sessao;
    },
  };
}

const pastas: string[] = [];
afterEach(async () => {
  for (const pasta of pastas.splice(0)) await rm(pasta, { recursive: true, force: true });
});

async function rodar(
  argv: string[],
  vozes: Record<string, Comportamento>,
  ambiente: NodeJS.ProcessEnv = { AMOSTRAS_FALSO_API_KEY: CHAVE },
  codificar?: Pecas["codificar"],
  outrasPecas: Partial<Pecas> = {},
) {
  const saida = await mkdtemp(join(tmpdir(), "amostras-teste-"));
  pastas.push(saida);
  const registro: Registro = { conexoes: [] };
  const linhas: string[] = [];
  const motor: MotorDasAmostras = { id: "falso", modelo: "falso-1", variavelDaChave: "AMOSTRAS_FALSO_API_KEY", carregar: async () => motorFalso(vozes, registro) };
  const pecas: Pecas = {
    motores: [motor],
    // The test’s MP3 is plain PCM so it needs no ffmpeg.
    codificar:
      codificar ??
      (async (pcm, destino) => {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(destino, pcm);
      }),
    conferirCodificador: async () => null,
    esperar: () => Promise.resolve(),
    agora: () => new Date("2026-11-23T12:00:00Z"),
    saida: (linha) => linhas.push(linha),
    ambiente,
    saidaPadrao: saida,
    ...outrasPecas,
  };
  const codigo = await gerarAmostras(argv, pecas);
  const texto = linhas.join("\n");
  const manifesto = async (): Promise<Manifesto> => JSON.parse(await readFile(join(saida, "manifesto.json"), "utf8")) as Manifesto;
  return { codigo, texto, registro, saida, manifesto };
}

describe("budget cap", () => {
  it("requires a cap between 0 and 2", () => {
    expect(lerTeto([])).toMatch(/is required/);
    expect(lerTeto(["--teto-usd", "2.01"])).toMatch(/between 0 and 2/);
    expect(lerTeto(["--teto-usd", "-1"])).toMatch(/between 0 and 2/);
    expect(lerTeto(["--teto-usd", "abc"])).toMatch(/between 0 and 2/);
    expect(lerTeto(["--teto-usd", "2"])).toBe(2);
  });

  it("makes no request when the cap is missing or above 2", async () => {
    for (const argv of [[], ["--teto-usd", "3"]]) {
      const { codigo, registro } = await rodar(argv, { Ana: "fala" });
      expect(codigo).not.toBe(0);
      expect(registro.conexoes).toEqual([]);
    }
  });

  it("stops before the first request that exceeds the remaining budget and skips subsequent requests", async () => {
    // Worst case US$ 0.10, actual cost US$ 0.04, and cap US$ 0.15. Request 1 fits (0 + 0.10) and
    // request 2 fits (0.04 + 0.10 = 0.14). Request 3 exceeds the cap (0.08 + 0.10 = 0.18).
    expect(PIOR).toBeCloseTo(0.1, 10);
    const { codigo, registro, texto } = await rodar(["--teto-usd", "0.15"], { Ana: "fala", Bia: "fala" });
    expect(codigo).toBe(0);
    expect(registro.conexoes).toEqual(["Ana/pt-BR", "Ana/en-US"]);
    expect(texto).toContain("falso/Ana.es: stopped at the budget cap (US$ 0.0800 spent) before sending the request");
    expect(texto).toContain("Skipped at the budget cap (4): falso/Ana.es, falso/Bia.pt-BR, falso/Bia.en, falso/Bia.es");
    expect(texto).toContain("Total spend: US$ 0.0800 of US$ 0.15");
    expect(texto).toContain("  falso: US$ 0.0800");
  });

  it("makes no requests and spends zero when the cap is zero", async () => {
    const { registro, texto } = await rodar(["--teto-usd", "0"], { Ana: "fala" });
    expect(registro.conexoes).toEqual([]);
    expect(texto).toContain("Total spend: US$ 0.0000");
  });

  it("reports the worst-case reservation as an estimate when usage is unavailable", async () => {
    const { manifesto, texto } = await rodar(["--teto-usd", "2", "--vozes", "Ana"], { Ana: "sem usage" });
    const lido = await manifesto();
    expect(lido.amostras.every((a) => a.custoUsd === PIOR && a.custoEstimado)).toBe(true);
    expect(texto).toContain(`Total spend: US$ ${(3 * PIOR).toFixed(4)}`);
  });

  it("charges the worst-case estimate for incomplete responses with partial usage", async () => {
    const parcial = custoEmDolares(PRECO, { outputTokens: 100 });
    expect(parcial).toBeLessThan(PIOR);
    const { manifesto, texto } = await rodar(["--teto-usd", "2"], { Ana: "uso parcial e não para", Bia: "uso parcial e cala", Caio: "uso parcial e cai" });
    const lido = await manifesto();
    expect(lido.amostras.map((a) => `${a.voz}:${a.situacao}`)).toEqual([
      ...["Ana:cortado", "Ana:cortado", "Ana:cortado"],
      ...["Bia:sem fala", "Bia:sem fala", "Bia:sem fala"],
      ...["Caio:falhou", "Caio:falhou", "Caio:falhou"],
    ]);
    expect(lido.amostras.every((a) => a.custoUsd === PIOR && a.custoEstimado)).toBe(true);
    expect(texto).toContain(`Total spend: US$ ${(9 * PIOR).toFixed(4)}`);
  });
});

describe("API key handling", () => {
  it("reports the missing key and exits 0 without opening a session or writing output", async () => {
    const { codigo, registro, texto, saida } = await rodar(["--teto-usd", "2"], { Ana: "fala" }, {});
    expect(codigo).toBe(0);
    expect(registro.conexoes).toEqual([]);
    expect(texto).toContain("falso: Not generated. API key missing (AMOSTRAS_FALSO_API_KEY).");
    expect(await readdir(saida)).toEqual([]);
  });

  it("redacts the key from errors, terminal output, and the manifest", async () => {
    const { texto, saida, manifesto } = await rodar(["--teto-usd", "2"], { Ana: "vaza a chave" });
    expect(texto).toContain("401: chave *** recusada");
    expect(texto).not.toContain(CHAVE);
    expect(JSON.stringify(await manifesto())).toContain("***");
    expect(await readFile(join(saida, "manifesto.json"), "utf8")).not.toContain(CHAVE);
    expect((await manifesto()).amostras.every((a) => a.situacao === "falhou")).toBe(true);
  });

  it("continues after an MP3 write failure and records it without a file or key", async () => {
    const { codigo, texto, manifesto, registro } = await rodar(["--teto-usd", "2"], { Ana: "fala", Bia: "fala" }, undefined, async (_, destino) => {
      if (destino.includes("Ana")) throw new Error(`ffmpeg recusou (chave ${CHAVE})`);
    });
    expect(codigo).toBe(0);
    expect(registro.conexoes).toHaveLength(6);
    const lido = await manifesto();
    expect(lido.amostras.filter((a) => a.voz === "Ana").map((a) => [a.situacao, a.arquivo, a.erro])).toEqual(
      ["pt-BR", "en", "es"].map(() => ["falhou", undefined, "Could not write MP3: ffmpeg recusou (chave ***)"]),
    );
    expect(texto).not.toContain(CHAVE);
    expect(trechoDeSample(lido).join("\n")).not.toContain("Ana");
    expect(trechoDeSample(lido).join("\n")).toContain('id: "Bia"');
  });
});

describe("key redaction in transcripts and terminal output", () => {
  it("writes the transcript to the manifest and terminal with the key redacted", async () => {
    const { texto, saida, manifesto } = await rodar(["--teto-usd", "2"], { Ana: "fala a chave" });
    expect((await manifesto()).amostras.map((a) => [a.situacao, a.falado])).toEqual(["pt-BR", "en", "es"].map(() => ["divergente", "a chave é ***"]));
    expect(await readFile(join(saida, "manifesto.json"), "utf8")).not.toContain(CHAVE);
    expect(texto).toContain('Spoke: "a chave é ***"');
    expect(texto).not.toContain(CHAVE);
  });

  it("redacts terminal output even when it did not come from the manifest", async () => {
    const { codigo, texto, registro } = await rodar(["--teto-usd", "2"], { Ana: "fala" }, undefined, undefined, {
      conferirCodificador: async () => `libmp3lame ausente (chave ${CHAVE})`,
    });
    expect(codigo).toBe(1);
    expect(registro.conexoes).toEqual([]);
    expect(texto).toContain("MP3 encoder unavailable (libmp3lame ausente (chave ***)). No requests were made.");
    expect(texto).not.toContain(CHAVE);
  });
});

describe("transcript mismatch", () => {
  it("marks a mismatched transcript, uses a distinct filename, and omits the sample from the map", async () => {
    const { manifesto, saida, texto } = await rodar(["--teto-usd", "2"], { Ana: "fala", Bia: "outra coisa" });
    const lido = await manifesto();
    const bia = lido.amostras.filter((a) => a.voz === "Bia");
    expect(bia.map((a) => a.situacao)).toEqual(["divergente", "divergente", "divergente"]);
    expect(bia[0]).toMatchObject({ arquivo: "falso/Bia.pt-BR.divergente.mp3", falado: "Claro! Posso ajudar com isso.", frase: FRASES["pt-BR"], modelo: "falso-1", data: "2026-11-23T12:00:00.000Z" });
    expect((await readdir(join(saida, "falso"))).sort()).toEqual(
      ["Ana.en.mp3", "Ana.es.mp3", "Ana.pt-BR.mp3", "Bia.en.divergente.mp3", "Bia.es.divergente.mp3", "Bia.pt-BR.divergente.mp3"].sort(),
    );
    const trecho = trechoDeSample(lido).join("\n");
    expect(trecho).toContain('{ id: "Ana", sample: { "pt-BR": "voice-samples/falso/Ana.pt-BR.mp3", en: "voice-samples/falso/Ana.en.mp3", es: "voice-samples/falso/Ana.es.mp3" } },');
    expect(trecho).not.toContain("Bia");
    expect(texto).toContain(trecho);
  });

  it("cuts off continuous speech and omits the sample from the map", async () => {
    const { manifesto } = await rodar(["--teto-usd", "2"], { Ana: "não para" });
    const lido = await manifesto();
    expect(lido.amostras.map((a) => a.situacao)).toEqual(["cortado", "cortado", "cortado"]);
    expect(trechoDeSample(lido).join("\n")).not.toContain("Ana");
  });

  it("ignores case, accents, and punctuation and detects extra words", () => {
    expect(falouAFrase("ola aqui e a assistente da sua empresa como posso ajudar", FRASES["pt-BR"])).toBe(true);
    expect(falouAFrase("Hola, soy la asistente de tu empresa. En qué puedo ayudarte", FRASES.es)).toBe(true);
    expect(falouAFrase("Olá, aqui é a assistente da sua empresa. Como posso ajudar hoje?", FRASES["pt-BR"])).toBe(false);
  });
});

describe("partial reruns", () => {
  it("regenerates only voices selected by --vozes and keeps the remaining manifest entries", async () => {
    const primeira = await rodar(["--teto-usd", "2"], { Ana: "outra coisa", Bia: "fala" });
    const registro: Registro = { conexoes: [] };
    const linhas: string[] = [];
    const codigo = await gerarAmostras(["--teto-usd", "2", "--vozes", "Ana", "--saida", primeira.saida], {
      motores: [{ id: "falso", modelo: "falso-1", variavelDaChave: "K_API_KEY", carregar: async () => motorFalso({ Ana: "fala", Bia: "fala" }, registro) }],
      codificar: async () => undefined,
      conferirCodificador: async () => null,
      esperar: () => Promise.resolve(),
      agora: () => new Date("2026-11-23T13:00:00Z"),
      saida: (linha) => linhas.push(linha),
      ambiente: { K_API_KEY: CHAVE },
      saidaPadrao: "/nao/usada",
    });
    expect(codigo).toBe(0);
    expect(registro.conexoes.every((c) => c.startsWith("Ana/"))).toBe(true);
    const lido = await primeira.manifesto();
    expect(lido.amostras).toHaveLength(6);
    expect(lido.amostras.filter((a) => a.voz === "Ana").map((a) => a.situacao)).toEqual(["ok", "ok", "ok"]);
  });

  it("makes no requests for an unknown engine in --motores", async () => {
    const { codigo, registro, texto } = await rodar(["--teto-usd", "2", "--motores", "falso,outro"], { Ana: "fala" });
    expect(codigo).not.toBe(0);
    expect(texto).toContain("Unknown engine: outro");
    expect(registro.conexoes).toEqual([]);
  });
});

describe("product voice engines", () => {
  it("writes the same engine default model used for calls to the manifest", () => {
    for (const motor of MOTORES) {
      const fonte = readFileSync(new URL(`../../packages/voice-engine/src/engines/${motor.id}.ts`, import.meta.url), "utf8");
      expect(/const DEFAULT_MODEL = "([^"]+)"/.exec(fonte)?.[1]).toBe(motor.modelo);
    }
  });

  it("uses the dedicated sample API key for each engine", () => {
    expect(MOTORES.map((m) => m.variavelDaChave).sort()).toEqual(["AMOSTRAS_GEMINI_API_KEY", "AMOSTRAS_OPENAI_API_KEY"]);
  });
});
