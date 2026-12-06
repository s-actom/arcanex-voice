import { describe, expect, it } from "vitest";
import type { VoiceEngine, VoiceSession, VoiceSessionConfig, VoiceSessionEvents } from "../../packages/voice-engine/src/types";
import { AFTER_CLOSE_MS, AFTER_WORDS_MS, ASK_TO_REPEAT, WHILE_SPEAKING_MS } from "../../apps/voice/src/silence-guard";
import {
  FALA_DO_AGENTE,
  JANELA_S,
  bancadaContraOProvedor,
  escutar,
  itensDoMotor,
  medirFraseLonga,
  medirInterrupcao,
  medirResposta,
  piorCasoDoItem,
  tabelaDaInterrupcao,
  tabelaDaResposta,
  type AudioDaFrase,
  type Linha,
  type AudioPorBaixo,
  type Plano,
  type RelogioComAgenda,
} from "./barulho-no-provedor";
import type { MotorDeHoje } from "./servicos/_motor-de-hoje";

const BYTES_POR_MS = 16;

/** The stub clock’s `esperarAte` fires scheduled deadlines in order up to the requested time. */
function relogioFalso(): RelogioComAgenda {
  let agora = 0;
  const prazos: { em: number; fn: () => void; vivo: boolean }[] = [];
  return {
    agora: () => agora,
    agendar: (fn, atrasoMs) => {
      const prazo = { em: agora + atrasoMs, fn, vivo: true };
      prazos.push(prazo);
      return () => {
        prazo.vivo = false;
      };
    },
    esperarAte: async (instante) => {
      for (;;) {
        const proximo = prazos.filter((p) => p.vivo && p.em <= instante).sort((a, b) => a.em - b.em)[0];
        if (!proximo) break;
        proximo.vivo = false;
        agora = Math.max(agora, proximo.em);
        proximo.fn();
      }
      agora = Math.max(agora, instante);
    },
  };
}

/** The stub session records what the benchmark sends and lets the test emit engine events. */
class SessaoFalsa implements VoiceSession {
  readonly handlers = new Map<string, ((...args: never[]) => void)[]>();
  bytesRecebidos = 0;
  readonly falas: string[] = [];
  fechamentos = 0;
  fechada = false;
  aoReceber: (bytesAteAqui: number) => void = () => undefined;
  aoFalar: (texto: string) => void = () => undefined;
  aoFecharOTurno: () => void = () => undefined;

  on<K extends keyof VoiceSessionEvents>(event: K, handler: VoiceSessionEvents[K]): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler as (...args: never[]) => void]);
  }
  emitir<K extends keyof VoiceSessionEvents>(event: K, ...args: Parameters<VoiceSessionEvents[K]>): void {
    for (const h of this.handlers.get(event) ?? []) (h as (...a: Parameters<VoiceSessionEvents[K]>) => void)(...args);
  }
  sendAudio(pcm: Buffer): void {
    this.bytesRecebidos += pcm.length;
    this.aoReceber(this.bytesRecebidos);
  }
  sendToolResult(): void {}
  say(texto: string): void {
    this.falas.push(texto);
    this.aoFalar(texto);
  }
  closeCallerTurn(): void {
    this.fechamentos++;
    this.aoFecharOTurno();
  }
  async close(): Promise<void> {
    this.fechada = true;
  }
}

/** Stub pricing uses 1 cent per second of `usage` so the result is easy to check. */
const motorFalso = { pricing: { centsPerMinute: 60, checkedOn: "2026-11-15", source: "teste" } } as unknown as VoiceEngine;

const audioDoAgente = (ms: number): Buffer => Buffer.alloc(ms * BYTES_POR_MS);

function frase(falaInicioMs: number, falaFimMs: number, totalMs: number): AudioDaFrase {
  return { id: "f1", pcm8k: Buffer.alloc(totalMs * BYTES_POR_MS), falaInicioMs, falaFimMs, ruido: { tipo: "obra", snrDb: 5, snrMedidoDb: 5 } };
}

describe("medirResposta", () => {
  it("measures from speech end to first agent audio at call pace and stops sending after the agent replies", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, false);
    // Speech ends 3 s into the audio. The agent replies 700 ms later and `usage` arrives when the
    // reply ends.
    relogio.agendar(() => sessao.emitir("audio", audioDoAgente(1000)), 3700);
    relogio.agendar(() => sessao.emitir("usage", { seconds: 2 }), 4800);
    const r = await medirResposta(sessao, escuta, relogio, frase(1000, 3000, 24000));

    expect(r).toEqual({ respostaMs: 700, semResposta: false, antecipou: false, guardaFechou: false, guardaPediuRepetir: false, foraDoRitmo: false });
    // Deliver only the audio that would have played before the reply rather than sending the whole
    // file at once.
    expect(sessao.bytesRecebidos).toBe(3700 * BYTES_POR_MS);
    // Use actual `usage` after the reply.
    expect(escuta.custoUsd).toBeCloseTo(0.02);
  });

  it("excludes an agent reply that begins before the phrase ends from response latency", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, false);
    relogio.agendar(() => sessao.emitir("audio", audioDoAgente(500)), 2000);
    const r = await medirResposta(sessao, escuta, relogio, frase(1000, 3000, 24000));
    expect(r.antecipou).toBe(true);
    expect(r.respostaMs).toBeNull();
  });

  it("the guard closes the turn on time when the provider leaves it open, and the agent replies", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, true);
    for (let t = 1000; t <= 3000; t += 500) relogio.agendar(() => sessao.emitir("callerActivity", { words: true }), t);
    // The provider replies 300 ms after the benchmark calls `closeCallerTurn`.
    sessao.aoFecharOTurno = () => relogio.agendar(() => sessao.emitir("audio", audioDoAgente(800)), 300);
    const r = await medirResposta(sessao, escuta, relogio, frase(1000, 3000, 24000));

    expect(sessao.fechamentos).toBe(1);
    expect(escuta.acoes).toEqual([{ acao: "turn_closed", emMs: 3000 + AFTER_WORDS_MS }]);
    expect(r).toMatchObject({ respostaMs: AFTER_WORDS_MS + 300, guardaFechou: true, guardaPediuRepetir: false, semResposta: false });
  });

  it("with a silent agent, the guard closes the turn and the request to repeat is the first audio", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, true);
    relogio.agendar(() => sessao.emitir("callerActivity", { words: true }), 3000);
    sessao.aoFalar = () => relogio.agendar(() => sessao.emitir("audio", audioDoAgente(2000)), 200);
    const r = await medirResposta(sessao, escuta, relogio, frase(1000, 3000, 24000));

    expect(sessao.falas).toEqual([ASK_TO_REPEAT["pt-BR"]]);
    expect(r).toMatchObject({ respostaMs: AFTER_WORDS_MS + AFTER_CLOSE_MS + 200, guardaFechou: true, guardaPediuRepetir: true });
  });

  it("without the guard, the same case stays unanswered until the noise tail ends", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, false);
    for (let t = 1000; t <= 3000; t += 500) relogio.agendar(() => sessao.emitir("callerActivity", { words: true }), t);
    const r = await medirResposta(sessao, escuta, relogio, frase(1000, 3000, 24000));

    expect(sessao.fechamentos).toBe(0);
    expect(r).toMatchObject({ respostaMs: null, semResposta: true, guardaFechou: false });
    expect(sessao.bytesRecebidos).toBe(24000 * BYTES_POR_MS);
  });

  it("excludes off-pace delivery from response latency", async () => {
    const relogio = relogioFalso();
    const travado: RelogioComAgenda = {
      ...relogio,
      // Simulate a 500 ms pause before the tenth chunk.
      esperarAte: (instante) => relogio.esperarAte(instante === 200 ? 700 : instante),
    };
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, travado, false);
    relogio.agendar(() => sessao.emitir("audio", audioDoAgente(500)), 3700);
    const r = await medirResposta(sessao, escuta, travado, frase(1000, 3000, 24000));
    expect(r.foraDoRitmo).toBe(true);
    expect(r.respostaMs).toBeNull();
  });
});

describe("escutar com a guarda", () => {
  it("the engine’s `interrupted` event resets the guard so later caller speech can arm another deadline", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, true);
    // The agent sends 10 s of speech. An engine interruption 1 s later stops it.
    sessao.emitir("audio", audioDoAgente(10000));
    relogio.agendar(() => sessao.emitir("interrupted"), 1000);
    relogio.agendar(() => sessao.emitir("callerActivity", { words: true }), 1500);
    await relogio.esperarAte(1500 + AFTER_WORDS_MS);
    expect(escuta.acoes).toEqual([{ acao: "turn_closed", emMs: 1500 + AFTER_WORDS_MS }]);
    expect(sessao.fechamentos).toBe(1);
  });

  it("pararGuarda cancels the running deadline so the closed session cannot end the turn or speak", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, true);
    sessao.emitir("callerActivity", { words: true });
    await relogio.esperarAte(100);
    escuta.pararGuarda();
    await relogio.esperarAte(60000);
    expect(escuta.acoes).toEqual([]);
    expect(sessao.fechamentos).toBe(0);
    expect(sessao.falas).toEqual([]);
  });
});

describe("piorCasoDoItem", () => {
  // At US$ 0.6/min, the calculation is (audio seconds + 8 s of waiting) / 60 × 0.6.
  const motor = { piorCasoUsdPorMinuto: 0.6 };

  it("response and long phrase reserve the full clip plus 8 s of waiting", () => {
    // 1 s of audio + 8 s = 9 s, or US$ 0.09.
    expect(piorCasoDoItem(motor, "resposta", Buffer.alloc(1000 * BYTES_POR_MS))).toBeCloseTo(0.09, 10);
    // 13 s of audio + 8 s = 21 s, or US$ 0.21.
    expect(piorCasoDoItem(motor, "longa", Buffer.alloc(13000 * BYTES_POR_MS))).toBeCloseTo(0.21, 10);
  });

  it("interruption reserves 10 s of silence before agent speech, a 12 s window, and 8 s of waiting", () => {
    // 10 + 12 + 8 = 30 s, or US$ 0.30 regardless of the background audio.
    expect(piorCasoDoItem(motor, "interrupcao")).toBeCloseTo(0.3, 10);
  });
});

describe("itensDoMotor", () => {
  it("runs the long phrase once per environment with the guard and other measurements with and without it", () => {
    const itens = itensDoMotor(
      { nFrases: 1, frases: [frase(200, 800, 1000)], porBaixo: [{ caso: "uhum", snrDb: null, pcm8k: Buffer.alloc(0) }], longas: [frase(200, 12200, 13000)] },
      ["resposta", "interrupcao", "longa"],
    );
    const resumo = itens.map((i) => `${i.ambiente} ${i.comGuarda ? "on" : "off"} ${i.parte}`);
    expect(resumo).toEqual([
      "normal off resposta",
      "normal off interrupcao",
      "normal on resposta",
      "normal on interrupcao",
      "normal on longa",
      "noisy off resposta",
      "noisy off interrupcao",
      "noisy on resposta",
      "noisy on interrupcao",
      "noisy on longa",
    ]);
  });
});

describe("as tabelas", () => {
  const ruido = { tipo: "obra", snrDb: 5, snrMedidoDb: 5 } as const;
  const resposta = (r: Partial<Extract<Linha, { parte: "resposta" }>["r"]>, comGuarda = true): Linha => ({
    parte: "resposta",
    ambiente: "noisy",
    comGuarda,
    frase: { ...frase(1000, 3000, 24000), ruido },
    r: { respostaMs: null, semResposta: false, antecipou: false, guardaFechou: false, guardaPediuRepetir: false, foraDoRitmo: false, ...r },
  });

  it("calculates response median and p90 only when the guard did not ask for repetition and reports total and sample counts", () => {
    const linhas = [
      resposta({ respostaMs: 300 }),
      resposta({ respostaMs: 100 }),
      resposta({ respostaMs: 900 }),
      // A guarda fechou o turno e o motor respondeu: entra.
      resposta({ respostaMs: 2800, guardaFechou: true }),
      // Exclude this case from the median because the first audio is the guard asking the caller to
      // repeat.
      resposta({ respostaMs: 9000, guardaFechou: true, guardaPediuRepetir: true }),
      resposta({ semResposta: true }),
    ];
    const tabela = tabelaDaResposta(linhas);
    expect(tabela).toContain("| Environment | Guard | Noise | dB | Utterances | Timing sample | Median | p90 | No response | Early response | Guard closed turn | Guard asked to repeat | Off schedule |");
    // 6 frases, 4 na conta: [100, 300, 900, 2800] → mediana 300, p90 2800.
    expect(tabela).toContain("| noisy | on | obra | 5 | 6 | 4 | 300 | 2800 | 1 | 0 | 2 | 1 | 0 |");
  });

  it("groups responses by environment, guard state, noise type, and level", () => {
    const tabela = tabelaDaResposta([resposta({ respostaMs: 500 }, false), resposta({ respostaMs: 700 }, true)]);
    expect(tabela).toContain("| noisy | off | obra | 5 | 1 | 1 | 500 | 500 | 0 | 0 | 0 | 0 | 0 |");
    expect(tabela).toContain("| noisy | on | obra | 5 | 1 | 1 | 700 | 700 | 0 | 0 | 0 | 0 | 0 |");
  });

  it("reports the `interrupted` count per case and a dash when the agent does not speak", () => {
    const porBaixo: AudioPorBaixo = { caso: "musica", snrDb: 5, pcm8k: Buffer.alloc(0) };
    const base = { agenteNaoFalou: false, interrupcoes: 3, falaDoAgenteMs: 4500, guardaAgiu: false, foraDoRitmo: false };
    const tabela = tabelaDaInterrupcao([
      { parte: "interrupcao", ambiente: "normal", comGuarda: false, porBaixo, r: base },
      { parte: "interrupcao", ambiente: "noisy", comGuarda: true, porBaixo: { ...porBaixo, caso: "uhum", snrDb: null }, r: { ...base, agenteNaoFalou: true, interrupcoes: 0, falaDoAgenteMs: 0 } },
    ]);
    expect(tabela).toContain("| normal | off | musica | 5 | 3 | 4.5 | no | no | no |");
    expect(tabela).toContain("| noisy | on | uhum | speech level | — | 0.0 | yes | no | no |");
  });
});

describe("medirInterrupcao", () => {
  const porBaixo: AudioPorBaixo = { caso: "musica", snrDb: 5, pcm8k: Buffer.alloc(JANELA_S * 1000 * BYTES_POR_MS) };

  it("counts engine `interrupted` events while agent audio would play and ignores them during silence", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, false);
    sessao.aoFalar = () => {
      // The agent emits 10 s of speech at once, at 500 ms.
      relogio.agendar(() => sessao.emitir("audio", audioDoAgente(10000)), 500);
      // Noise interrupts at 2 s and counts. The bridge drops the remaining playback.
      relogio.agendar(() => sessao.emitir("interrupted"), 2000);
      // The agent speaks again at 3 s. Another interruption at 4 s counts.
      relogio.agendar(() => sessao.emitir("audio", audioDoAgente(3000)), 3000);
      relogio.agendar(() => sessao.emitir("interrupted"), 4000);
      // At 8 s the agent is already silent. OpenAI sends `interrupted` on every speech onset, but
      // this event does not count.
      relogio.agendar(() => sessao.emitir("interrupted"), 8000);
    };
    const r = await medirInterrupcao(sessao, escuta, relogio, porBaixo);

    expect(sessao.falas).toEqual([FALA_DO_AGENTE]);
    expect(r.interrupcoes).toBe(2);
    expect(escuta.interrupcoesForaDaFala).toBe(1);
    expect(r.agenteNaoFalou).toBe(false);
    // Measure from first speech at 500 ms to the last interruption at 4 s.
    expect(r.falaDoAgenteMs).toBe(3500);
  });

  it("does not count naturally completed playback as an interruption", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, false);
    sessao.aoFalar = () => relogio.agendar(() => sessao.emitir("audio", audioDoAgente(3000)), 500);
    const r = await medirInterrupcao(sessao, escuta, relogio, porBaixo);
    expect(r.interrupcoes).toBe(0);
    expect(r.falaDoAgenteMs).toBe(3000);
  });

  it("plays noise at call pace for the whole window after agent speech starts", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, false);
    sessao.aoFalar = () => relogio.agendar(() => sessao.emitir("audio", audioDoAgente(3000)), 500);
    await medirInterrupcao(sessao, escuta, relogio, porBaixo);
    // Send 500 ms of silence until the agent speaks, followed by the full noise window.
    expect(sessao.bytesRecebidos).toBe((500 + JANELA_S * 1000) * BYTES_POR_MS);
  });

  it("counts nothing if the agent never speaks", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, false);
    const r = await medirInterrupcao(sessao, escuta, relogio, porBaixo);
    expect(r).toMatchObject({ agenteNaoFalou: true, interrupcoes: 0 });
  });
});

describe("medirFraseLonga", () => {
  // Speech from 1 s to 13 s (12 s total), followed by noise through 33 s.
  const longa = frase(1000, 13000, 33000);

  it("flags premature guard action when a provider like OpenAI signals speech onset without text", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, true);
    relogio.agendar(() => sessao.emitir("callerActivity", { words: false }), 1200);
    // If the provider misses speech end, the guard waits for its hard limit (DESA-586). The phrase
    // extends past that time.
    const r = await medirFraseLonga(sessao, escuta, relogio, frase(1000, 23000, 43000));

    expect(r.guardaAntesDoFim).toBe(true);
    expect(r.guardaEmMs).toBe(200 + WHILE_SPEAKING_MS);
    expect(r.duracaoDaFalaMs).toBe(22000);
  });

  it("passes guard behavior when new text arrives once a second and the guard waits for the end", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, true);
    for (let t = 1500; t <= 13000; t += 1000) relogio.agendar(() => sessao.emitir("callerActivity", { words: true }), t);
    sessao.aoFecharOTurno = () => relogio.agendar(() => sessao.emitir("audio", audioDoAgente(800)), 400);
    const r = await medirFraseLonga(sessao, escuta, relogio, longa);

    expect(r.guardaAntesDoFim).toBe(false);
    // The last text arrives at 12.5 s. The guard closes the turn 2.5 s later and the agent replies
    // 400 ms after that.
    expect(r.guardaEmMs).toBe(12500 + AFTER_WORDS_MS - 1000);
    expect(r.respostaMs).toBe(12500 + AFTER_WORDS_MS + 400 - 13000);
  });

  it("plays the full phrase even if the agent speaks in the middle", async () => {
    const relogio = relogioFalso();
    const sessao = new SessaoFalsa();
    const escuta = escutar(sessao, motorFalso, relogio, true);
    relogio.agendar(() => sessao.emitir("audio", audioDoAgente(500)), 5000);
    relogio.agendar(() => sessao.emitir("audio", audioDoAgente(500)), 14000);
    const r = await medirFraseLonga(sessao, escuta, relogio, longa);
    expect(r.antecipou).toBe(true);
    expect(r.respostaMs).toBe(1000);
    expect(sessao.bytesRecebidos).toBe(14000 * BYTES_POR_MS);
  });
});

/**
 * Stub the current engine to reply just after the first audio of each item and send 1 s of `usage`.
 */
function motorDeHojeFalso(id: string, variavel: string, opcoes: { noisyNaoAbre?: boolean; calado?: boolean } = {}) {
  const sessoes: SessaoFalsa[] = [];
  const configs: VoiceSessionConfig[] = [];
  let carregou = 0;
  const motor: MotorDeHoje = {
    id,
    rotulo: `Engine ${id}`,
    modelo: `modelo-${id}`,
    variavelDaChave: variavel,
    piorCasoUsdPorMinuto: 0.6,
    fontePreco: "test",
    conferidoEm: "2026-11-15",
    carregar: async () => {
      carregou++;
      return {
        ...motorFalso,
        connect: async (config: VoiceSessionConfig) => {
          configs.push(config);
          if (opcoes.noisyNaoAbre && config.listeningEnvironment === "noisy") throw new Error("setup refused");
          const sessao = new SessaoFalsa();
          let respondeu = false;
          const responder = (): void => {
            if (respondeu) return;
            respondeu = true;
            sessao.emitir("audio", audioDoAgente(500));
            sessao.emitir("usage", { seconds: 1 });
          };
          if (opcoes.calado) {
            // Never reply. Like OpenAI, the provider signals speech onset without text at 200 ms.
            sessao.aoReceber = (bytes) => bytes === 200 * BYTES_POR_MS && sessao.emitir("callerActivity", { words: false });
          } else {
            sessao.aoReceber = (bytes) => bytes === 320 && responder();
            sessao.aoFalar = responder;
          }
          sessoes.push(sessao);
          return sessao;
        },
      } as unknown as VoiceEngine;
    },
  };
  return { motor, sessoes, configs, carregou: () => carregou };
}

const planoPequeno: Plano = {
  nFrases: 1,
  frases: [frase(200, 800, 1000)],
  porBaixo: [{ caso: "uhum", snrDb: null, pcm8k: Buffer.alloc(JANELA_S * 1000 * BYTES_POR_MS) }],
  longas: [frase(200, 22200, 23000)],
};

function rodadaFalsa(motores: MotorDeHoje[], ambiente: NodeJS.ProcessEnv) {
  const saida: string[] = [];
  let planos = 0;
  return {
    saida,
    planos: () => planos,
    pecas: {
      motores,
      montarPlano: async () => {
        planos++;
        return planoPequeno;
      },
      relogio: relogioFalso(),
      hoje: () => "2026-11-15",
      saida: (l: string) => saida.push(l),
      progresso: () => undefined,
      ambiente,
    },
  };
}

describe("bancadaContraOProvedor", () => {
  it("without keys, reports both engines skipped, with no audio, no session, and no spend", async () => {
    const openai = motorDeHojeFalso("openai-hoje", "BANCADA_OPENAI_API_KEY");
    const gemini = motorDeHojeFalso("gemini-hoje", "BANCADA_GEMINI_API_KEY");
    const r = rodadaFalsa([openai.motor, gemini.motor], {});
    await bancadaContraOProvedor(["--teto-usd", "5"], r.pecas);
    const texto = r.saida.join("\n");

    expect(texto).toContain("Engine openai-hoje** (modelo-openai-hoje; worst case US$ 0.6/min, test, checked on 2026-11-15): API key missing (`BANCADA_OPENAI_API_KEY`)");
    expect(texto).toContain("API key missing (`BANCADA_GEMINI_API_KEY`)");
    expect(texto).toContain("Total: US$ 0.0000 of US$ 5");
    expect(texto).toContain("Provider benchmark (2026-11-15)");
    expect(r.planos()).toBe(0);
    expect(openai.carregou() + gemini.carregou()).toBe(0);
  });

  it("requires --teto-usd before benchmarking", async () => {
    const r = rodadaFalsa([motorDeHojeFalso("openai-hoje", "BANCADA_OPENAI_API_KEY").motor], {});
    await expect(bancadaContraOProvedor([], r.pecas)).rejects.toThrow(/--teto-usd is required/);
  });

  it("with a key, measures normal and noisy with and without the guard and reports actual `usage` cost, date, and model", async () => {
    const openai = motorDeHojeFalso("openai-hoje", "BANCADA_OPENAI_API_KEY");
    const r = rodadaFalsa([openai.motor], { BANCADA_OPENAI_API_KEY: "openai-chave-falsa-5555eeee" });
    await bancadaContraOProvedor(["--teto-usd", "5"], r.pecas);
    const texto = r.saida.join("\n");

    // 2 environments × (2 guard states × (1 response phrase + 1 interruption case) + 1 long guarded
    // phrase) = 10 sessions.
    expect(openai.sessoes).toHaveLength(10);
    expect(openai.sessoes.every((s) => s.fechada)).toBe(true);
    expect(openai.configs.map((c) => c.listeningEnvironment)).toEqual([...Array(5).fill("normal"), ...Array(5).fill("noisy")]);
    // Each session reports 1 s of `usage` at 1 cent per second.
    expect(texto).toContain("Actual cost (`usage` from provider): openai-hoje US$ 0.1000. Total: US$ 0.1000 of US$ 5.");
    expect(texto).toContain("### Engine openai-hoje, 2026-11-15");
    expect(texto).toContain("modelo-openai-hoje");
    expect(texto).not.toContain("openai-chave-falsa-5555eeee");
  });

  it("stops before the cap and skips opening a session whose reservation would exceed it", async () => {
    const openai = motorDeHojeFalso("openai-hoje", "BANCADA_OPENAI_API_KEY");
    const r = rodadaFalsa([openai.motor], { BANCADA_OPENAI_API_KEY: "openai-chave-falsa-5555eeee" });
    // The first phrase’s reservation and actual charge fit, but the next reservation does not.
    const teto = piorCasoDoItem(openai.motor, "resposta", planoPequeno.frases[0]?.pcm8k) + 0.01;
    await bancadaContraOProvedor(["--teto-usd", String(teto)], r.pecas);
    const texto = r.saida.join("\n");

    expect(openai.sessoes).toHaveLength(1);
    expect(texto).toContain("Run stopped early:** openai-hoje, interrupcao, normal, guard off: stopped at the budget cap");
  });

  it("runs the long phrase with the guard and reports early guard action when the engine stays silent", async () => {
    const openai = motorDeHojeFalso("openai-hoje", "BANCADA_OPENAI_API_KEY", { calado: true });
    const r = rodadaFalsa([openai.motor], { BANCADA_OPENAI_API_KEY: "openai-chave-falsa-5555eeee" });
    await bancadaContraOProvedor(["--teto-usd", "5", "--partes", "longa"], r.pecas);
    const texto = r.saida.join("\n");

    expect(openai.sessoes).toHaveLength(2);
    // At speech onset (200 ms), send an onset event with no text and never signal speech end. The
    // guard closes the turn at its 20 s limit, before the phrase ends at 22.2 s.
    expect(texto).toContain(`| normal | obra | 5 | 22.0 | **yes** | ${WHILE_SPEAKING_MS} |`);
    expect(texto).toContain(`| noisy | obra | 5 | 22.0 | **yes** | ${WHILE_SPEAKING_MS} |`);
  });

  it("reports failure to open the noisy session and still measures normal", async () => {
    const gemini = motorDeHojeFalso("gemini-hoje", "BANCADA_GEMINI_API_KEY", { noisyNaoAbre: true });
    const r = rodadaFalsa([gemini.motor], { BANCADA_GEMINI_API_KEY: "gemini-chave-falsa-6666ffff" });
    await bancadaContraOProvedor(["--teto-usd", "5"], r.pecas);
    const texto = r.saida.join("\n");

    expect(gemini.sessoes).toHaveLength(5);
    // Try each environment once and do not retry an open failure.
    expect(gemini.configs.filter((c) => c.listeningEnvironment === "noisy")).toHaveLength(1);
    expect(texto).toContain("gemini-hoje: the `noisy` session failed to open (setup refused). Environment skipped.");
  });
});
