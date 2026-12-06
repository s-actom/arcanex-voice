import { callAnalysisSchema, encryptSecret, recordEvent, scoreOf, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createCall, createOrganization, depsFor, eventsOf, fakeLookup, openTestDbs, t0, task } from "../../test/helpers";
import { ANALYSIS_CRITERIA, ANALYSIS_SETTING, OMITTED_TURNS_MARK, OUTCOME_SETTING, type Brain, type BrainModel, type VoiceEngine } from "@deskvoice/voice-engine";
import type * as VoiceEngineModule from "@deskvoice/voice-engine";
import classifyCallOutcome from "./classify_call_outcome";

/**
 * Adds an engine to `loadEngines` to cover a path no real engine reaches. The analysis passes the
 * response schema and fails the storage schema. The actual engines remain unchanged.
 */
const FALSO = vi.hoisted(() => ({ id: "falso-que-analisa", analyzes: true, classifyOutcome: vi.fn() }));
/** Adds a brain to `loadBrains` with an intercepted request and test-supplied usage. */
const CEREBRO = vi.hoisted(() => ({ id: "cerebro-falso", label: "Cérebro falso", keyUrl: "https://exemplo.invalid/chaves", listModels: vi.fn(), completeJson: vi.fn() }));
vi.mock("@deskvoice/voice-engine", async (importOriginal) => {
  const real = await importOriginal<typeof VoiceEngineModule>();
  return {
    ...real,
    loadEngines: async (...args: Parameters<typeof real.loadEngines>) => (await real.loadEngines(...args)).set(FALSO.id, FALSO as unknown as VoiceEngine),
    loadBrains: async (...args: Parameters<typeof real.loadBrains>) => (await real.loadBrains(...args)).set(CEREBRO.id, CEREBRO as unknown as Brain),
  };
});

const { app, owner } = openTestDbs();
const secretKey = depsFor(app).secretKey;

/** The actual engine with its provider request intercepted, so the test exercises the routine. */
const MOTOR = "openai-realtime";

afterAll(async () => {
  await app.close();
  await owner.close();
});

const comAgente = async (label: string, motor = MOTOR): Promise<{ org: string; callId: string }> => {
  const org = await createOrganization(app, label);
  const agentId = await withSystem(app, async (q) => {
    const row = await q.one<{ id: string }>("insert into agents (organization_id, name, engine) values ($1, $2, $3) returning id", [org, "Recepção", motor]);
    return row?.id as string;
  });
  const callId = await createCall(app, org, t0);
  await withSystem(app, (q) => q.exec("update calls set agent_id = $2 where id = $1", [callId, agentId]));
  return { org, callId };
};

/**
 * Saves the engine key and enables outcome classification, as when an owner turns it on in
 * Settings.
 */
const comChave = (org: string, motor = MOTOR): Promise<number> =>
  withSystem(app, async (q) => {
    await q.exec("insert into settings (organization_id, key, value) values ($1, $2, 'true'::jsonb)", [org, OUTCOME_SETTING]);
    return q.exec("insert into settings (organization_id, key, value) values ($1, $2, to_jsonb($3::text))", [org, `engine.${motor}.api_key`, encryptSecret("sk-de-teste", secretKey)]);
  });

const fala = (org: string, callId: string, texto: string): Promise<void> =>
  withOrg(app, org, (q) => recordEvent(q, callId, "transcript_user", { text: texto }, t0));

const desfechoDe = (callId: string) =>
  withSystem(app, (q) =>
    q.one<{ outcome: string | null; outcome_confidence: string | null; outcome_evidence: string | null }>(
      "select outcome, outcome_confidence, outcome_evidence from calls where id = $1",
      [callId],
    ),
  );

/**
 * Example OpenAI usage large enough to expose rounding. At rates per million tokens, 800 thousand
 * input tokens at US$ 0,05, 200 thousand cached at US$ 0,005, and 100 thousand output tokens at US$
 * 0,40 cost 8,1 cents. The ledger stores all 8,1 cents in microcents. Views showing whole cents
 * display 8 cents. The calculation matches the provider's bill for that usage.
 */
const USO = { prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 200_000 } };
/** Os 8,1 centavos, em centavo inteiro: o que a coluna da linha e o evento dizem. */
const CUSTO = 8;
/** The same value in the ledger's unit without rounding. 8,1 cents equals 8 100 000 µ¢. */
const CUSTO_MICRO = 8_100_000;
const MICRO = 1_000_000;

/**
 * Usage for a realistic analysis request with a truncated transcript and short response. At the
 * `gpt-5-nano` list price it costs 0,034 cents. Whole-cent rounding used to record 1 cent per
 * classification, thirty times the actual charge.
 */
const USO_CURTO = { prompt_tokens: 6_000, completion_tokens: 100 };
const CUSTO_CURTO = 34_000;

/** The body OpenAI would return, with JSON in `content` ready for the engine. */
const openai = (palpite: unknown, status = 200, uso: object = USO): typeof fetch =>
  vi.fn(async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(palpite) } }], usage: uso }), { status }),
  ) as unknown as typeof fetch;

interface Pedido {
  url: string;
  model: string;
  authorization: string | null;
}

/**
 * Like `openai` , but captures each outgoing request's address, model, and key header. The test
 * verifies what the routine passes to the engine and which key it uses. `responde` changes the
 * response at an address, for example to a redirect.
 */
const pedidoCom = (palpite: unknown, responde: (url: string) => Response | undefined = () => undefined): { fetch: typeof fetch; pedidos: Pedido[] } => {
  const pedidos: Pedido[] = [];
  const fetchFalso = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    pedidos.push({ url: String(url), model: (JSON.parse(String(init?.body)) as { model: string }).model, authorization: new Headers(init?.headers).get("authorization") });
    return responde(String(url)) ?? new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(palpite) } }], usage: USO }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch: fetchFalso as unknown as typeof globalThis.fetch, pedidos };
};

/** The engine key saved by `comChave` and the endpoint key saved by `comDestino`. */
const CHAVE_DO_MOTOR = "Bearer sk-de-teste";
const CHAVE_DO_ENDPOINT = "sk-do-endpoint";

/**
 * Saves the classification target as the dashboard would, with endpoint, model, and encrypted
 * endpoint key.
 */
const comDestino = (org: string, valores: { baseUrl?: string; modelo?: string; chave?: string }): Promise<number> =>
  withSystem(app, (q) =>
    q.exec("insert into settings (organization_id, key, value, secret) values ($1, 'engine.openai-realtime.classify_target', $2, true)", [
      org,
      JSON.stringify({
        ...(valores.baseUrl !== undefined && { baseUrl: valores.baseUrl }),
        ...(valores.modelo !== undefined && { model: valores.modelo }),
        ...(valores.chave !== undefined && { apiKey: encryptSecret(valores.chave, secretKey) }),
      }),
    ]),
  );

/** The provider returns an error with this status and body. */
const erro = (status: number, corpo: unknown = { error: { message: "não importa" } }): typeof fetch =>
  vi.fn(async () => new Response(JSON.stringify(corpo), { status })) as unknown as typeof fetch;

const custoDe = (callId: string) =>
  withSystem(app, async (q) => ({
    call: (await q.one<{ cost_cents: number }>("select cost_cents from calls where id = $1", [callId]))?.cost_cents,
    // `cost_microcents` is a bigint. The driver returns a string and the test compares a number.
    extrato: (
      await q.many<{ engine: string; input_tokens: number; output_tokens: number; cost_cents: number; cost_microcents: string }>(
        "select engine, input_tokens, output_tokens, cost_cents, cost_microcents from usage_ledger where call_id = $1 order by at",
        [callId],
      )
    ).map((linha) => ({ ...linha, cost_microcents: Number(linha.cost_microcents) })),
  }));

/** The total from the ledger in microcents, which represent fractional cents. */
const microsDe = async (callId: string): Promise<number> =>
  withSystem(app, async (q) => Number((await q.one<{ micros: string }>("select coalesce(sum(cost_microcents), 0) as micros from usage_ledger where call_id = $1", [callId]))?.micros));

const falhasDe = async (callId: string) => (await eventsOf(app, callId)).filter((event) => event.kind === "outcome_not_classified").map((event) => event.payload);

// Stub DNS resolves every name to a public address. The test makes no actual DNS queries.
const roda = (org: string, callId: string, fetch: typeof globalThis.fetch) =>
  classifyCallOutcome.run(task(org, "classify_call_outcome", {}, callId), depsFor(app, { fetch, lookup: fakeLookup() }));

describe("classify_call_outcome", () => {
  it("stores the outcome with a supporting quote from the transcript", async () => {
    const { org, callId } = await comAgente("desfecho booked");
    await comChave(org);
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");

    await roda(org, callId, openai({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." }));

    const desfecho = await desfechoDe(callId);
    expect(desfecho?.outcome).toBe("booked");
    expect(Number(desfecho?.outcome_confidence)).toBeCloseTo(0.9);
    expect(desfecho?.outcome_evidence).toContain("quinta às dez");
    expect(await falhasDe(callId)).toEqual([]);
  });

  it("strips U+0000 from stored outcome evidence, charges once, and finishes without retrying", async () => {
    const { org, callId } = await comAgente("desfecho com nulo");
    await comChave(org);
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");
    const provedor = openai({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar\u0000 quinta às dez, por favor." });

    await expect(roda(org, callId, provedor)).resolves.toBeUndefined();

    expect(provedor).toHaveBeenCalledTimes(1);
    expect(await desfechoDe(callId)).toMatchObject({ outcome: "booked", outcome_evidence: "Pode marcar quinta às dez, por favor." });
    expect((await custoDe(callId)).extrato).toEqual([{ engine: MOTOR, input_tokens: 1_000_000, output_tokens: 100_000, cost_cents: CUSTO, cost_microcents: CUSTO_MICRO }]);
    expect(await falhasDe(callId)).toEqual([]);
  });

  it("sends the compatible endpoint, model, and endpoint key without sending the engine key", async () => {
    const { org, callId } = await comAgente("desfecho provedor compatível");
    await comChave(org);
    await comDestino(org, { baseUrl: "https://api.deepseek.com/v1", modelo: "deepseek-chat", chave: CHAVE_DO_ENDPOINT });
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");

    const { fetch, pedidos } = pedidoCom({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." });
    await roda(org, callId, fetch);

    expect(pedidos).toEqual([{ url: "https://api.deepseek.com/v1/chat/completions", model: "deepseek-chat", authorization: `Bearer ${CHAVE_DO_ENDPOINT}` }]);
    expect((await desfechoDe(callId))?.outcome).toBe("booked");
    expect(await falhasDe(callId)).toEqual([]);
  });

  it("skips an endpoint with no key of its own even if the engine has a key, and explains why in the timeline", async () => {
    const { org, callId } = await comAgente("desfecho endpoint sem chave");
    await comChave(org);
    await liga(org, ANALYSIS_SETTING);
    await comDestino(org, { baseUrl: "https://api.deepseek.com/v1", modelo: "deepseek-chat" });
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");

    const { fetch, pedidos } = pedidoCom({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." });
    await roda(org, callId, fetch);

    // Send neither to the custom endpoint nor to OpenAI. The OpenAI engine key was supplied for
    // voice, and a fallback here would send it to an address the owner did not select for it.
    expect(pedidos).toEqual([]);
    expect(pedidos.filter((pedido) => pedido.authorization === CHAVE_DO_MOTOR)).toEqual([]);
    expect(await falhasDe(callId)).toEqual([{ reason: "endpoint_key_missing", engine: MOTOR }]);
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([{ reason: "endpoint_key_missing", engine: MOTOR }]);
    expect((await desfechoDe(callId))?.outcome).toBeNull();
  });

  it("classifies with the endpoint and its key even without the engine key", async () => {
    const { org, callId } = await comAgente("desfecho só com a chave do endpoint");
    await liga(org, OUTCOME_SETTING);
    await comDestino(org, { baseUrl: "https://api.deepseek.com/v1", chave: CHAVE_DO_ENDPOINT });
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");

    const { fetch, pedidos } = pedidoCom({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." });
    await roda(org, callId, fetch);

    expect(pedidos).toEqual([{ url: "https://api.deepseek.com/v1/chat/completions", model: "gpt-5-nano", authorization: `Bearer ${CHAVE_DO_ENDPOINT}` }]);
    expect((await desfechoDe(callId))?.outcome).toBe("booked");
  });

  it("identifies the endpoint key in the timeline when that key is rejected", async () => {
    const { org, callId } = await comAgente("desfecho chave do endpoint recusada");
    await comChave(org);
    await liga(org, ANALYSIS_SETTING);
    await comDestino(org, { baseUrl: "https://api.deepseek.com/v1", chave: CHAVE_DO_ENDPOINT });
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");

    await roda(org, callId, erro(401));

    expect(await falhasDe(callId)).toEqual([{ reason: "rejected", engine: MOTOR, model: "gpt-5-nano", status: 401, costCents: 0, endpoint: true }]);
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([{ reason: "rejected", engine: MOTOR, model: "gpt-5-nano", status: 401, costCents: 0, endpoint: true }]);
  });

  it("uses OpenAI with the default model and engine key when no classify target is configured", async () => {
    const { org, callId } = await comAgente("desfecho sem destino");
    await comChave(org);
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");

    const { fetch, pedidos } = pedidoCom({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." });
    await roda(org, callId, fetch);

    expect(pedidos).toEqual([{ url: "https://api.openai.com/v1/chat/completions", model: "gpt-5-nano", authorization: CHAVE_DO_MOTOR }]);
  });

  it("falls back to the engine model and key if the standalone model is absent from the price table", async () => {
    const { org, callId } = await comAgente("desfecho só modelo");
    await comChave(org);
    // Inserted directly because the dashboard rejects an unpriced model without an endpoint.
    await comDestino(org, { modelo: "gpt-5-mini" });
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");

    const { fetch, pedidos } = pedidoCom({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." });
    await roda(org, callId, fetch);

    expect(pedidos).toEqual([{ url: "https://api.openai.com/v1/chat/completions", model: "gpt-5-nano", authorization: CHAVE_DO_MOTOR }]);
  });

  it.each([
    ["http em rede interna", "http://10.0.0.5:8080/v1"],
    ["IPv6 de uso local", "https://[fd00::1]/v1"],
    ["IPv6 link-local", "https://[fe80::1]/v1"],
    ["IPv4 embutido em IPv6", "https://[::ffff:7f00:1]/v1"],
    ["CGNAT", "https://100.64.0.1/v1"],
  ])("a dashboard-bypassing endpoint setting (%s) receives no request, OpenAI gets none either, and the timeline records why", async (_caso, baseUrl) => {
    const { org, callId } = await comAgente(`desfecho destino recusado ${baseUrl}`);
    await comChave(org);
    await comDestino(org, { baseUrl, modelo: "deepseek-chat", chave: CHAVE_DO_ENDPOINT });
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");

    const { fetch, pedidos } = pedidoCom({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." });
    await roda(org, callId, fetch);

    expect(pedidos).toEqual([]);
    expect(await falhasDe(callId)).toEqual([{ reason: "endpoint_refused", engine: MOTOR }]);
  });

  it.each([
    ["um IP interno", "https://10.0.0.1/v1/chat/completions"],
    ["um nome que resolve para dentro", "https://intranet.example.com/v1/chat/completions"],
  ])("a public endpoint redirects to %s, and the guard blocks the redirect after the initial request", async (_caso, destino) => {
    const { org, callId } = await comAgente(`desfecho redirecionado ${destino}`);
    await comChave(org);
    await comDestino(org, { baseUrl: "https://api.deepseek.com/v1", chave: CHAVE_DO_ENDPOINT });
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");

    const { fetch, pedidos } = pedidoCom({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." }, (url) =>
      url.startsWith("https://api.deepseek.com/") ? new Response(null, { status: 307, headers: { location: destino } }) : undefined,
    );
    await classifyCallOutcome.run(
      task(org, "classify_call_outcome", {}, callId),
      depsFor(app, { fetch, lookup: fakeLookup({ "intranet.example.com": ["10.0.0.7"] }) }),
    );

    expect(pedidos.map((pedido) => pedido.url)).toEqual(["https://api.deepseek.com/v1/chat/completions"]);
    // No status means the request reached only the configured endpoint. None of its contents go
    // into the timeline.
    expect(await falhasDe(callId)).toEqual([{ reason: "endpoint_refused", engine: MOTOR, model: "gpt-5-nano", status: null, costCents: 0, endpoint: true }]);
  });

  it("adds the provider charge to the call and ledger at the text model rate", async () => {
    const { org, callId } = await comAgente("desfecho custo");
    await comChave(org);
    // A voz da chamada: 40 centavos, no extrato como na coluna.
    await withSystem(app, (q) =>
      q.exec("insert into usage_ledger (organization_id, call_id, engine, seconds, cost_cents, cost_microcents, at) values ($1, $2, $3, 60, 40, 40000000, $4)", [org, callId, MOTOR, new Date(t0.getTime() - 60_000)]),
    );
    await withSystem(app, (q) => q.exec("update calls set cost_cents = 40 where id = $1", [callId]));
    await fala(org, callId, "Me liga amanhã, por favor.");

    await roda(org, callId, openai({ outcome: "callback_requested", confidence: 0.8, evidence: "Me liga amanhã, por favor." }));

    expect(await custoDe(callId)).toEqual({
      call: 40 + CUSTO,
      extrato: [
        { engine: MOTOR, input_tokens: 0, output_tokens: 0, cost_cents: 40, cost_microcents: 40 * MICRO },
        { engine: MOTOR, input_tokens: 1_000_000, output_tokens: 100_000, cost_cents: CUSTO, cost_microcents: CUSTO_MICRO },
      ],
    });
  });

  it("charges the list price of 0,034 cents for one classification instead of rounding the call up to a cent", async () => {
    const { org, callId } = await comAgente("desfecho custo de tabela");
    await comChave(org);
    // The voice segment of the same call has charged 40 cents, both in the ledger and in the call
    // row.
    await withSystem(app, (q) =>
      q.exec("insert into usage_ledger (organization_id, call_id, engine, seconds, cost_cents, cost_microcents, at) values ($1, $2, $3, 60, 40, 40000000, $4)", [org, callId, MOTOR, new Date(t0.getTime() - 60_000)]),
    );
    await withSystem(app, (q) => q.exec("update calls set cost_cents = 40 where id = $1", [callId]));
    await fala(org, callId, "Me liga amanhã, por favor.");

    await roda(org, callId, openai({ outcome: "callback_requested", confidence: 0.8, evidence: "Me liga amanhã, por favor." }, 200, USO_CURTO));

    // Before the fix the call showed 41 cents (40 for voice plus 1 for classification), and the
    // ledger charged 9 cents for a read that cost 0,034. The ledger now retains the fraction and
    // only the call total is rounded, from 40,034 cents.
    expect(await custoDe(callId)).toEqual({
      call: 40,
      extrato: [
        { engine: MOTOR, input_tokens: 0, output_tokens: 0, cost_cents: 40, cost_microcents: 40 * MICRO },
        { engine: MOTOR, input_tokens: 6_000, output_tokens: 100, cost_cents: 0, cost_microcents: CUSTO_CURTO },
      ],
    });
    expect(await microsDe(callId)).toBe(40 * MICRO + CUSTO_CURTO);
  });

  it("adds the fractional cost of both classifications in the ledger before rounding", async () => {
    const { org, callId } = await comAgente("desfecho custo de duas leituras");
    await comChave(org);
    await conversa(org, callId);
    // The first request runs with outcome classification alone.
    await roda(org, callId, openai({ outcome: "booked", confidence: 0.9, evidence: "Então pode marcar para terça." }, 200, USO_CURTO));
    // Turning on analysis after storing the outcome triggers a second paid request.
    await liga(org, ANALYSIS_SETTING);
    await roda(org, callId, openai(completa(), 200, USO_CURTO));

    // 0,034 + 0,034 = 0,068 cents. The two requests used to cost two whole cents in the call
    // record. The exact fraction now stays in the ledger, where the spending cap and Costs screen
    // read it.
    const custo = await custoDe(callId);
    expect(custo.call).toBe(0);
    expect(custo.extrato.map((linha) => linha.cost_microcents)).toEqual([CUSTO_CURTO, CUSTO_CURTO]);
    expect(await microsDe(callId)).toBe(2 * CUSTO_CURTO);
  });

  it("skips the provider at the agent's cost ceiling and records the reason", async () => {
    const { org, callId } = await comAgente("desfecho teto");
    await comChave(org);
    await withSystem(app, (q) => q.exec("update calls set cost_cents = 500 where id = $1", [callId]));
    await fala(org, callId, "Pode marcar quinta às dez.");
    const fetch = openai({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez." });

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect((await desfechoDe(callId))?.outcome).toBeNull();
    expect(await falhasDe(callId)).toEqual([{ reason: "cost_ceiling", engine: MOTOR, costCents: 500, ceilingCents: 500 }]);
    expect((await custoDe(callId)).call).toBe(500);
  });

  it("stores a low-confidence outcome as unknown and keeps the evidence for audit", async () => {
    const { org, callId } = await comAgente("desfecho fraco");
    await comChave(org);
    await fala(org, callId, "Ah, tudo bem, obrigado.");

    await roda(org, callId, openai({ outcome: "not_interested", confidence: 0.2, evidence: "tudo bem, obrigado" }));

    const desfecho = await desfechoDe(callId);
    expect(desfecho?.outcome).toBe("unknown");
    expect(Number(desfecho?.outcome_confidence)).toBeCloseTo(0.2);
    expect(desfecho?.outcome_evidence).toContain("obrigado");
  });

  it("skips the provider when classification is off by default, even with a key", async () => {
    const { org, callId } = await comAgente("desfecho desligado");
    await withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value) values ($1, $2, to_jsonb($3::text))", [org, `engine.${MOTOR}.api_key`, encryptSecret("sk-de-teste", secretKey)]));
    await fala(org, callId, "Pode marcar quinta às dez.");
    const fetch = openai({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez." });

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect((await desfechoDe(callId))?.outcome).toBeNull();
  });

  it("skips the provider and writes nothing without a saved key", async () => {
    const { org, callId } = await comAgente("desfecho sem chave");
    await withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value) values ($1, $2, 'true'::jsonb)", [org, OUTCOME_SETTING]));
    await fala(org, callId, "Queria um orçamento.");
    const fetch = openai({ outcome: "info_only", confidence: 0.9, evidence: "Queria um orçamento." });

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect((await desfechoDe(callId))?.outcome).toBeNull();
  });

  it("classifies a call only once", async () => {
    const { org, callId } = await comAgente("desfecho repetido");
    await comChave(org);
    await fala(org, callId, "Quero falar com o financeiro.");
    await withSystem(app, (q) => q.exec("update calls set outcome = 'callback_requested' where id = $1", [callId]));
    const fetch = openai({ outcome: "booked", confidence: 0.9, evidence: "x" });

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect((await desfechoDe(callId))?.outcome).toBe("callback_requested");
  });

  it("records the provider failure and its reason so the call is not treated as having no outcome", async () => {
    const casos: Array<[string, typeof globalThis.fetch, Record<string, unknown>]> = [
      ["401", erro(401), { reason: "rejected", status: 401, costCents: 0 }],
      ["modelo inexistente", erro(404, { error: { code: "model_not_found" } }), { reason: "model_unavailable", status: 404, costCents: 0 }],
      ["sem crédito", erro(429, { error: { code: "insufficient_quota" } }), { reason: "no_credit", status: 429, costCents: 0 }],
      ["fora do ar", erro(500), { reason: "provider_error", status: 500, costCents: 0 }],
      ["rede", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))) as unknown as typeof globalThis.fetch, { reason: "unreachable", status: null, costCents: 0 }],
      // A malformed 200 still incurred a charge. Record the cost and leave the outcome for later.
      ["fora do schema", openai({ outcome: "comprou", confidence: 2, evidence: "" }), { reason: "unexpected_response", status: 200, costCents: CUSTO }],
    ];
    for (const [nome, fetch, esperado] of casos) {
      const { org, callId } = await comAgente(`desfecho falha ${nome}`);
      await comChave(org);
      await fala(org, callId, "Alô?");

      await roda(org, callId, fetch);

      expect(fetch, nome).toHaveBeenCalledTimes(1);
      expect((await desfechoDe(callId))?.outcome, nome).toBeNull();
      expect(await falhasDe(callId), nome).toEqual([{ engine: MOTOR, model: "gpt-5-nano", ...esperado }]);
      expect((await custoDe(callId)).call, nome).toBe(esperado.costCents);
      // The timeline gets neither the key nor the provider response body.
      expect(JSON.stringify(await eventsOf(app, callId)), nome).not.toContain("sk-de-teste");
    }
  });

  it("skips the provider request when there is no transcribed speech", async () => {
    const { org, callId } = await comAgente("desfecho sem fala");
    await comChave(org);
    const fetch = openai({ outcome: "booked", confidence: 0.9, evidence: "x" });

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect((await desfechoDe(callId))?.outcome).toBeNull();
  });

  it("retains the outcome and cost, and discards the quote when a data subject requests erasure during the provider response", async () => {
    const { org, callId } = await comAgente("desfecho apagado no meio");
    await comChave(org);
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");
    const responde = openai({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." });
    // The erasure transaction commits after the routine reads the transcript and before it stores
    // the outcome.
    const apagaNoMeio = (async (...args: Parameters<typeof fetch>) => {
      await withSystem(app, (q) => q.exec("update calls set erased_at = $2 where id = $1", [callId, t0]));
      return responde(...args);
    }) as typeof fetch;

    await roda(org, callId, apagaNoMeio);

    const desfecho = await desfechoDe(callId);
    expect(desfecho?.outcome).toBe("booked");
    expect(desfecho?.outcome_evidence).toBeNull();
    expect((await custoDe(callId)).call).toBe(CUSTO);
  });
});

/** Enables a boolean organization setting. */
const liga = (org: string, key: string): Promise<number> =>
  withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value) values ($1, $2, 'true'::jsonb)", [org, key]));

/** Stores only the engine key, with both features still off. */
const soChave = (org: string, motor = MOTOR): Promise<number> =>
  withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value) values ($1, $2, to_jsonb($3::text))", [org, `engine.${motor}.api_key`, encryptSecret("sk-de-teste", secretKey)]));

const falaDoAgente = (org: string, callId: string, texto: string): Promise<void> =>
  withOrg(app, org, (q) => recordEvent(q, callId, "transcript_agent", { text: texto }, t0));

const OBJECAO = { objection: "Preço", quote: "achei o preço caro demais", response: "Ofereceu parcelamento em três vezes.", handled: "addressed" };

/** The full response a model would return, with criteria in an object keyed by ID. */
const completa = (overrides: Record<string, unknown> = {}) => ({
  outcome: "booked",
  confidence: 0.9,
  evidence: "Então pode marcar para terça.",
  criteria: {
    opening: { status: "met", evidence: "Boa tarde, aqui é a Clínica Exemplo." },
    discovery: { status: "partial", evidence: "" },
    objections: { status: "met", evidence: "Temos parcelamento em três vezes." },
    accuracy: { status: "met", evidence: "frase que ninguém disse" },
    closing: { status: "missed", evidence: "" },
  },
  temperature: { start: "warm", middle: "cold", end: "hot" },
  objections: [OBJECAO],
  strengths: ["Ofereceu alternativa de pagamento."],
  weaknesses: ["Não confirmou o horário."],
  nextStep: "Confirmar a consulta de terça.",
  ...overrides,
});
/** met, partial, met, met, missed: 2 + 1 + 2 + 2 + 0. */
const NOTA = 7;

const conversa = async (org: string, callId: string): Promise<void> => {
  await falaDoAgente(org, callId, "Boa tarde, aqui é a Clínica Exemplo. Em que posso ajudar?");
  await fala(org, callId, "Queria marcar uma consulta, mas achei o preço caro demais.");
  await falaDoAgente(org, callId, "Entendo. Temos parcelamento em três vezes.");
  await fala(org, callId, "Então pode marcar para terça.");
};

const analiseDe = (callId: string) =>
  withSystem(app, (q) =>
    q.one<{ analysis: Record<string, unknown> | null; analysis_score: number | null; analyzed_at: Date | null; outcome: string | null; outcome_evidence: string | null }>(
      "select analysis, analysis_score, analyzed_at, outcome, outcome_evidence from calls where id = $1",
      [callId],
    ),
  );

const eventosDe = async (callId: string, kind: string) => (await eventsOf(app, callId)).filter((event) => event.kind === kind).map((event) => event.payload);

/** The parsed request body received by the `fetch` stub. */
const pedidoDe = (fetch: typeof globalThis.fetch, index = 0) => JSON.parse(String((vi.mocked(fetch).mock.calls[index]?.[1] as RequestInit).body));

describe("classify_call_outcome: call analysis", () => {
  it("skips the provider and writes nothing when both toggles are off, even with a key", async () => {
    const { org, callId } = await comAgente("analise desligada");
    await soChave(org);
    await conversa(org, callId);
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect(await analiseDe(callId)).toMatchObject({ analysis: null, analysis_score: null, analyzed_at: null, outcome: null });
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([]);
  });

  it("requests only the outcome and emits no analysis event when only outcome is enabled", async () => {
    const { org, callId } = await comAgente("analise so desfecho");
    await comChave(org);
    await conversa(org, callId);
    const fetch = openai({ outcome: "booked", confidence: 0.9, evidence: "Então pode marcar para terça." });

    await roda(org, callId, fetch);

    expect(pedidoDe(fetch).response_format.json_schema.name).toBe("desfecho");
    expect(await analiseDe(callId)).toMatchObject({ analysis: null, analysis_score: null, outcome: "booked" });
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([]);
    expect(await eventosDe(callId, "call_analyzed")).toEqual([]);
  });

  it("makes one paid request, validates the rubric score and analysis, and adds call_analyzed to the timeline", async () => {
    const { org, callId } = await comAgente("analise sucesso");
    await soChave(org);
    // With only analysis enabled, the response includes the outcome in the same paid request.
    await liga(org, ANALYSIS_SETTING);
    await conversa(org, callId);
    // The model returns a score, which the routine ignores.
    const fetch = openai({ ...completa(), score: 10 });

    await roda(org, callId, fetch);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(pedidoDe(fetch).response_format.json_schema.name).toBe("analise");
    const linha = await analiseDe(callId);
    expect(linha?.outcome).toBe("booked");
    expect(linha?.analysis_score).toBe(NOTA);
    expect(linha?.analyzed_at).toEqual(t0);
    const analysis = callAnalysisSchema.parse(linha?.analysis);
    expect(scoreOf(analysis.criteria)).toBe(NOTA);
    expect(analysis).toMatchObject({ rubricVersion: 1, model: "gpt-5-nano", droppedObjections: 0, objections: [OBJECAO], nextStep: "Confirmar a consulta de terça." });
    expect(analysis.criteria.map((criterion) => criterion.id)).toEqual([...ANALYSIS_CRITERIA]);
    // Discards evidence absent from the transcript and keeps the status.
    expect(analysis.criteria.find((criterion) => criterion.id === "accuracy")).toEqual({ id: "accuracy", status: "met", evidence: "" });
    expect(analysis.criteria.find((criterion) => criterion.id === "opening")?.evidence).toBe("Boa tarde, aqui é a Clínica Exemplo.");
    expect(linha?.analysis).not.toHaveProperty("score");
    expect(await eventosDe(callId, "call_analyzed")).toEqual([{ score: NOTA, rubricVersion: 1, model: "gpt-5-nano", costCents: CUSTO, droppedObjections: 0 }]);
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([]);
    expect(await custoDe(callId)).toEqual({
      call: CUSTO,
      extrato: [{ engine: MOTOR, input_tokens: 1_000_000, output_tokens: 100_000, cost_cents: CUSTO, cost_microcents: CUSTO_MICRO }],
    });
  });

  // Response `JSON.parse` decodes the escape as a literal character. Quote checking removes it
  // during normalization and lets the quote through, so it reaches `jsonb` , which accepts neither
  // representation.
  it.each([
    ["U+0000", "\u0000", ""],
    ["surrogate sozinho", "\uD83D", "\uFFFD"],
  ])("cleans %s from analysis quotes before storing them, charges once, and finishes without retrying", async (rotulo, sujo, limpo) => {
    const { org, callId } = await comAgente(`analise com ${rotulo}`);
    await soChave(org);
    await liga(org, ANALYSIS_SETTING);
    await conversa(org, callId);
    const objecao = { ...OBJECAO, quote: `achei o preço${sujo} caro demais` };
    const abertura = { status: "met", evidence: `Boa tarde, aqui é a Clínica${sujo} Exemplo.` };
    const fetch = openai(completa({ objections: [objecao], criteria: { ...completa().criteria, opening: abertura }, nextStep: `Confirmar${sujo} terça.` }));

    await expect(roda(org, callId, fetch)).resolves.toBeUndefined();

    expect(fetch).toHaveBeenCalledTimes(1);
    const linha = await analiseDe(callId);
    expect(linha).toMatchObject({ outcome: "booked", analysis_score: NOTA, analyzed_at: t0 });
    const analysis = callAnalysisSchema.parse(linha?.analysis);
    expect(analysis.objections).toEqual([{ ...OBJECAO, quote: `achei o preço${limpo} caro demais` }]);
    expect(analysis.criteria.find((criterion) => criterion.id === "opening")?.evidence).toBe(`Boa tarde, aqui é a Clínica${limpo} Exemplo.`);
    expect(analysis.nextStep).toBe(`Confirmar${limpo} terça.`);
    expect(await eventosDe(callId, "call_analyzed")).toHaveLength(1);
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([]);
    expect((await custoDe(callId)).extrato).toEqual([{ engine: MOTOR, input_tokens: 1_000_000, output_tokens: 100_000, cost_cents: CUSTO, cost_microcents: CUSTO_MICRO }]);
  });

  it("reprocessing never charges again with either or both toggles enabled", async () => {
    const { org, callId } = await comAgente("analise reprocesso");
    await comChave(org);
    await liga(org, ANALYSIS_SETTING);
    await conversa(org, callId);
    const fetch = openai(completa());

    await roda(org, callId, fetch);
    await roda(org, callId, fetch);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await custoDe(callId)).extrato).toHaveLength(1);
    expect(await eventosDe(callId, "call_analyzed")).toHaveLength(1);
  });

  it("requests newly enabled analysis once and leaves the stored outcome intact", async () => {
    const { org, callId } = await comAgente("analise depois do desfecho");
    await comChave(org);
    await liga(org, ANALYSIS_SETTING);
    await conversa(org, callId);
    await withSystem(app, (q) => q.exec("update calls set outcome = 'callback_requested' where id = $1", [callId]));
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await analiseDe(callId)).toMatchObject({ outcome: "callback_requested", analysis_score: NOTA });
  });

  it("discards both the fabricated objection and the one-word objection and counts them", async () => {
    const { org, callId } = await comAgente("analise objecao inventada");
    await soChave(org);
    await liga(org, ANALYSIS_SETTING);
    await conversa(org, callId);
    const inventada = { ...OBJECAO, objection: "Confiança", quote: "não confio nessa clínica" };
    // The caller does say "terça", but one word does not establish an objection.
    const curta = { ...OBJECAO, objection: "Data", quote: "terça" };

    await roda(org, callId, openai(completa({ objections: [OBJECAO, inventada, curta] })));

    const analysis = callAnalysisSchema.parse((await analiseDe(callId))?.analysis);
    expect(analysis.objections).toEqual([OBJECAO]);
    expect(analysis.droppedObjections).toBe(2);
    expect((await eventosDe(callId, "call_analyzed"))[0]).toMatchObject({ droppedObjections: 2 });
  });

  it("skips the provider without transcribed speech and records the reason", async () => {
    const { org, callId } = await comAgente("analise sem fala");
    await comChave(org);
    await liga(org, ANALYSIS_SETTING);
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([{ reason: "no_speech", engine: MOTOR }]);
    expect(await falhasDe(callId)).toEqual([]);
  });

  it("skips the provider without a key and records the reason", async () => {
    const { org, callId } = await comAgente("analise sem chave");
    await liga(org, ANALYSIS_SETTING);
    await conversa(org, callId);
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([{ reason: "no_key", engine: MOTOR }]);
    expect((await analiseDe(callId))?.analysis).toBeNull();
  });

  it("skips analysis for the simulated engine, records the reason, and still processes the outcome", async () => {
    const { org, callId } = await comAgente("analise simulado", "simulated");
    await liga(org, OUTCOME_SETTING);
    await liga(org, ANALYSIS_SETTING);
    await conversa(org, callId);
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([{ reason: "engine_cannot_analyze", engine: "simulated" }]);
    expect(await analiseDe(callId)).toMatchObject({ analysis: null, analysis_score: null, outcome: null });
    expect(await falhasDe(callId)).toEqual([]);
  });

  it("charges nothing at the agent's ceiling and records the reason in both events", async () => {
    const { org, callId } = await comAgente("analise teto");
    await comChave(org);
    await liga(org, ANALYSIS_SETTING);
    await withSystem(app, (q) => q.exec("update calls set cost_cents = 500 where id = $1", [callId]));
    await conversa(org, callId);
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    const teto = { reason: "cost_ceiling", engine: MOTOR, costCents: 500, ceilingCents: 500 };
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([teto]);
    expect(await falhasDe(callId)).toEqual([teto]);
    expect(await custoDe(callId)).toEqual({ call: 500, extrato: [] });
  });

  it("on provider failure, emits both events when both features are on or only the analysis event when analysis alone is on", async () => {
    const casos: Array<[string, typeof globalThis.fetch, Record<string, unknown>]> = [
      ["401", erro(401), { reason: "rejected", status: 401, costCents: 0 }],
      ["fora do ar", erro(500), { reason: "provider_error", status: 500, costCents: 0 }],
      // The malformed response still incurred a charge. Record the cost once and store neither
      // analysis nor outcome.
      ["seis objeções", openai(completa({ objections: Array.from({ length: 6 }, () => OBJECAO) })), { reason: "unexpected_response", status: 200, costCents: CUSTO }],
      ["só o desfecho", openai({ outcome: "booked", confidence: 0.9, evidence: "Então pode marcar para terça." }), { reason: "unexpected_response", status: 200, costCents: CUSTO }],
    ];
    for (const duas of [true, false]) {
      for (const [nome, fetch, esperado] of casos) {
        const rotulo = `${nome} (${duas ? "duas chaves" : "só análise"})`;
        const { org, callId } = await comAgente(`analise falha ${rotulo}`);
        await soChave(org);
        if (duas) await liga(org, OUTCOME_SETTING);
        await liga(org, ANALYSIS_SETTING);
        await conversa(org, callId);
        vi.mocked(fetch).mockClear();

        await roda(org, callId, fetch);

        expect(fetch, rotulo).toHaveBeenCalledTimes(1);
        const evento = { engine: MOTOR, model: "gpt-5-nano", ...esperado };
        expect(await eventosDe(callId, "analysis_not_done"), rotulo).toEqual([evento]);
        expect(await falhasDe(callId), rotulo).toEqual(duas ? [evento] : []);
        expect(await analiseDe(callId), rotulo).toMatchObject({ analysis: null, analysis_score: null, analyzed_at: null, outcome: null });
        expect(await custoDe(callId), rotulo).toMatchObject({ call: esperado.costCents, extrato: esperado.costCents ? [{ cost_cents: CUSTO }] : [] });
        expect(JSON.stringify(await eventsOf(app, callId)), rotulo).not.toContain("sk-de-teste");
      }
    }
  });

  it("retains outcome, score, and cost, and discards the analysis text when a data subject requests erasure during the provider response", async () => {
    const { org, callId } = await comAgente("analise apagada no meio");
    await comChave(org);
    await liga(org, ANALYSIS_SETTING);
    await conversa(org, callId);
    const responde = openai(completa());
    // The erasure transaction commits after the routine reads the transcript and before it stores
    // its result.
    const apagaNoMeio = vi.fn(async (...args: Parameters<typeof fetch>) => {
      await withSystem(app, (q) => q.exec("update calls set erased_at = $2 where id = $1", [callId, t0]));
      return responde(...args);
    }) as unknown as typeof fetch;

    await roda(org, callId, apagaNoMeio);

    expect(await analiseDe(callId)).toMatchObject({ analysis: null, analysis_score: NOTA, analyzed_at: t0, outcome: "booked", outcome_evidence: null });
    expect((await custoDe(callId)).call).toBe(CUSTO);
    // Reprocessing the same erased call does not charge again.
    await roda(org, callId, apagaNoMeio);
    expect(apagaNoMeio).toHaveBeenCalledTimes(1);
  });

  it("for a conversation over 6 000 characters, sends the opening with the full request and only the end with an outcome-only request", async () => {
    // Roughly 12 000 characters, above the 6 000-character outcome limit and below the engine's 24
    // 000-character limit.
    const longa = async (org: string, callId: string): Promise<void> => {
      await fala(org, callId, "Primeira fala: achei o preço caro demais.");
      for (let i = 0; i < 100; i++) await falaDoAgente(org, callId, `Fala do meio número ${String(i).padStart(3, "0")}, ${"com bastante conteúdo ".repeat(4)}`);
      await fala(org, callId, "Última fala: então pode marcar para terça.");
    };
    const completo = await comAgente("analise conversa longa");
    await soChave(completo.org);
    await liga(completo.org, ANALYSIS_SETTING);
    await longa(completo.org, completo.callId);
    const soDesfecho = await comAgente("desfecho conversa longa");
    await comChave(soDesfecho.org);
    await longa(soDesfecho.org, soDesfecho.callId);
    const fetchCompleto = openai(completa());
    const fetchDesfecho = openai({ outcome: "booked", confidence: 0.9, evidence: "então pode marcar para terça." });

    await roda(completo.org, completo.callId, fetchCompleto);
    await roda(soDesfecho.org, soDesfecho.callId, fetchDesfecho);

    const textoCompleto: string = pedidoDe(fetchCompleto).messages[0].content;
    expect(textoCompleto.length).toBeGreaterThan(10_000);
    expect(textoCompleto).toContain("Cliente: Primeira fala: achei o preço caro demais.");
    expect(textoCompleto).toContain("Fala do meio número 000");
    expect(textoCompleto).toContain("Cliente: Última fala: então pode marcar para terça.");
    expect(textoCompleto).not.toContain(OMITTED_TURNS_MARK);
    const textoDesfecho: string = pedidoDe(fetchDesfecho).messages[0].content;
    expect(textoDesfecho).not.toContain("Primeira fala");
    expect(textoDesfecho).toContain("Cliente: Última fala: então pode marcar para terça.");
    expect((await analiseDe(completo.callId))?.analysis_score).toBe(NOTA);
  });

  it("records unexpected_response when analysis passes response validation but fails the storage schema, charges once, and stores no analysis", async () => {
    const { org, callId } = await comAgente("analise fora do schema de gravacao", FALSO.id);
    await comChave(org, FALSO.id);
    await liga(org, ANALYSIS_SETTING);
    await conversa(org, callId);
    // Four strengths exceed the storage schema's limit of three. The rest of the response is valid.
    const { outcome, confidence, evidence, criteria, ...resto } = completa({ strengths: ["um", "dois", "três", "quatro"] });
    FALSO.classifyOutcome.mockResolvedValueOnce({
      ok: true,
      guess: { outcome, confidence, evidence },
      analysis: { ...resto, criteria: ANALYSIS_CRITERIA.map((id) => ({ id, ...(criteria as Record<string, { status: string; evidence: string }>)[id] })) },
      model: "modelo-falso",
      usage: { inputTokens: 10, outputTokens: 5 },
      costCents: 3,
      costMicrocents: 3_000_000,
    });

    await roda(org, callId, openai(completa()));

    expect(FALSO.classifyOutcome).toHaveBeenCalledTimes(1);
    expect(FALSO.classifyOutcome.mock.calls[0]?.[1]).toMatchObject({ analyze: true });
    const evento = { reason: "unexpected_response", engine: FALSO.id, model: "modelo-falso", status: 200, costCents: 3 };
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([evento]);
    expect(await falhasDe(callId)).toEqual([evento]);
    expect(await eventosDe(callId, "call_analyzed")).toEqual([]);
    expect(await analiseDe(callId)).toMatchObject({ analysis: null, analysis_score: null, analyzed_at: null, outcome: null });
    expect(await custoDe(callId)).toMatchObject({ call: 3, extrato: [{ engine: FALSO.id, input_tokens: 10, output_tokens: 5, cost_cents: 3 }] });
  });
});

describe("classify_call_outcome: selected brain for call analysis", () => {
  /**
   * Prices per million tokens are US$ 0,05 for input and US$ 0,40 for output. Include source and
   * date as the catalog does.
   */
  const PRECO = { centsPerMillionInputTokens: 5, centsPerMillionOutputTokens: 40, source: "https://exemplo.invalid/precos", checkedOn: "2031-03-01" };
  const COM_PRECO: BrainModel = { id: "modelo-com-preco", label: "Com preço", price: PRECO };
  const SEM_PRECO: BrainModel = { id: "modelo-sem-preco", label: "Sem preço" };
  const CHAVE_DO_CEREBRO = "sk-do-cerebro";

  /** The encrypted brain key and its saved catalog, as set from the Brains screen. */
  const comCerebro = (org: string, cerebro: string, modelos: BrainModel[], chave = true): Promise<void> =>
    withSystem(app, async (q) => {
      if (chave) await q.exec("insert into settings (organization_id, key, value, secret) values ($1, $2, to_jsonb($3::text), true)", [org, `brain.${cerebro}.api_key`, encryptSecret(CHAVE_DO_CEREBRO, secretKey)]);
      await q.exec("insert into settings (organization_id, key, value) values ($1, $2, $3)", [org, `brain.${cerebro}.models`, JSON.stringify({ fetchedAt: t0.toISOString(), models: modelos })]);
    });

  const escolhe = (org: string, cerebro: string, modelo: string): Promise<number> =>
    withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value) values ($1, 'calls.analysis_brain', $2)", [org, JSON.stringify({ brain: cerebro, model: modelo })]));

  const semTeto = (org: string): Promise<number> => withSystem(app, (q) => q.exec("update agents set cost_ceiling_cents = 0 where organization_id = $1", [org]));

  /** Enables outcome and analysis, saves the engine key, and supplies the usual transcript. */
  const pronta = async (label: string): Promise<{ org: string; callId: string }> => {
    const ligacao = await comAgente(label);
    await comChave(ligacao.org);
    await liga(ligacao.org, ANALYSIS_SETTING);
    await conversa(ligacao.org, ligacao.callId);
    return ligacao;
  };

  const extratoDe = (callId: string) =>
    withSystem(app, async (q) =>
      (
        await q.many<{ engine: string; model: string | null; cost_measured: boolean; input_tokens: number; output_tokens: number; cost_microcents: string }>(
          "select engine, model, cost_measured, input_tokens, output_tokens, cost_microcents from usage_ledger where call_id = $1 order by at, id",
          [callId],
        )
      ).map((linha) => ({ ...linha, cost_microcents: Number(linha.cost_microcents) })),
    );

  /** The brain stub returns a full analysis with the given usage. */
  const cerebroResponde = (usage: object, model = COM_PRECO.id): void => {
    CEREBRO.completeJson.mockResolvedValueOnce({ ok: true, text: JSON.stringify(completa()), model, usage });
  };

  it("without a selected brain, keeps the engine ledger entry with no model and a measured cost", async () => {
    const { org, callId } = await pronta("cerebro sem escolha");
    await comCerebro(org, CEREBRO.id, [COM_PRECO]);
    const calls = CEREBRO.completeJson.mock.calls.length;
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
    expect(await extratoDe(callId)).toEqual([{ engine: MOTOR, model: null, cost_measured: true, input_tokens: 1_000_000, output_tokens: 100_000, cost_microcents: CUSTO_MICRO }]);
    expect(await eventosDe(callId, "call_analyzed")).toEqual([{ score: NOTA, rubricVersion: 1, model: "gpt-5-nano", costCents: CUSTO, droppedObjections: 0 }]);
  });

  it("the selected brain reads the call with its own key and uses the price in the saved catalog", async () => {
    const { org, callId } = await pronta("cerebro openai");
    // The saved catalog price applies. This test deliberately uses a price that differs from the
    // source table.
    await comCerebro(org, "openai", [{ id: "gpt-5-mini", label: "GPT-5 mini", price: PRECO }]);
    await escolhe(org, "openai", "gpt-5-mini");
    const { fetch, pedidos } = pedidoCom(completa());

    await roda(org, callId, fetch);

    // Sends one request to the brain with its own key and keeps the engine key local.
    expect(pedidos).toEqual([{ url: "https://api.openai.com/v1/chat/completions", model: "gpt-5-mini", authorization: `Bearer ${CHAVE_DO_CEREBRO}` }]);
    expect(pedidoDe(fetch).response_format.json_schema.name).toBe("analise");
    // 800 thousand regular input tokens plus 200 thousand cached tokens at 5 cents per million (no
    // separate cache price), plus 100 thousand output tokens at 40 cents per million. 5 + 4 = 9
    // cents.
    expect(await extratoDe(callId)).toEqual([{ engine: "brain:openai", model: "gpt-5-mini", cost_measured: true, input_tokens: 1_000_000, output_tokens: 100_000, cost_microcents: 9_000_000 }]);
    expect((await custoDe(callId)).call).toBe(9);
    expect(await eventosDe(callId, "call_analyzed")).toEqual([{ score: NOTA, rubricVersion: 1, model: "gpt-5-mini", costCents: 9, droppedObjections: 0, brain: "openai", costMeasured: true, choiceFrom: "organization" }]);
    expect((await analiseDe(callId))?.outcome).toBe("booked");
    // The key never appears in an event.
    expect(JSON.stringify(await eventsOf(app, callId))).not.toContain(CHAVE_DO_CEREBRO);
  });

  it("the brain selection takes priority over classify_target so the configured endpoint receives no request", async () => {
    const { org, callId } = await pronta("cerebro na frente do destino");
    await comDestino(org, { baseUrl: "https://api.deepseek.com/v1", modelo: "deepseek-chat", chave: CHAVE_DO_ENDPOINT });
    await comCerebro(org, CEREBRO.id, [COM_PRECO]);
    await escolhe(org, CEREBRO.id, COM_PRECO.id);
    cerebroResponde({ inputTokens: 1000, outputTokens: 100 });
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect(CEREBRO.completeJson.mock.calls.at(-1)?.[0]).toBe(CHAVE_DO_CEREBRO);
    expect(CEREBRO.completeJson.mock.calls.at(-1)?.[1]).toMatchObject({ model: COM_PRECO.id, schema: { name: "analise" }, timeoutMs: 30_000 });
    expect((await eventosDe(callId, "call_analyzed"))[0]).toMatchObject({ brain: CEREBRO.id, costMeasured: true });
  });

  it("sends the brain an outcome-only request when only outcome is enabled", async () => {
    const { org, callId } = await comAgente("cerebro so desfecho");
    await comChave(org);
    await fala(org, callId, "Pode marcar quinta às dez, por favor.");
    await comCerebro(org, CEREBRO.id, [COM_PRECO]);
    await escolhe(org, CEREBRO.id, COM_PRECO.id);
    CEREBRO.completeJson.mockResolvedValueOnce({ ok: true, text: JSON.stringify({ outcome: "booked", confidence: 0.9, evidence: "Pode marcar quinta às dez, por favor." }), model: COM_PRECO.id, usage: { inputTokens: 10, outputTokens: 5 } });

    await roda(org, callId, openai({}));

    expect(CEREBRO.completeJson.mock.calls.at(-1)?.[1]).toMatchObject({ schema: { name: "desfecho" }, timeoutMs: 10_000 });
    expect((await desfechoDe(callId))?.outcome).toBe("booked");
    expect(await eventosDe(callId, "call_analyzed")).toEqual([]);
  });

  it.each([
    ["o cérebro sumiu da pasta", "cerebro-que-sumiu", COM_PRECO.id],
    ["o modelo saiu da lista guardada", CEREBRO.id, "modelo-que-saiu"],
  ])("reports brain_unavailable when %s and sends no request to the engine or brain", async (_caso, cerebro, modelo) => {
    const { org, callId } = await pronta(`cerebro indisponivel ${cerebro} ${modelo}`);
    await comCerebro(org, cerebro, [COM_PRECO]);
    await escolhe(org, cerebro, modelo);
    const calls = CEREBRO.completeJson.mock.calls.length;
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
    const evento = { reason: "brain_unavailable", brain: cerebro, model: modelo, choiceFrom: "organization" };
    expect(await falhasDe(callId)).toEqual([evento]);
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([evento]);
    expect(await extratoDe(callId)).toEqual([]);
  });

  it.each([
    ["sem o modelo", { brain: "openai" }],
    ["com o cérebro em número", { brain: 1, model: "modelo-com-preco" }],
    ["com o modelo vazio", { brain: "openai", model: "" }],
    ["um texto solto", "openai"],
    ["uma lista", ["openai", "modelo-com-preco"]],
  ])("treats a malformed selection (%s, entered directly in the database) as brain_unavailable without falling back to the engine", async (_caso, valor) => {
    const { org, callId } = await pronta(`cerebro fora da forma ${JSON.stringify(valor)}`);
    await comCerebro(org, "openai", [COM_PRECO]);
    await withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value) values ($1, 'calls.analysis_brain', $2)", [org, JSON.stringify(valor)]));
    const calls = CEREBRO.completeJson.mock.calls.length;
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
    const evento = { reason: "brain_unavailable", brain: null, model: null, choiceFrom: "organization" };
    expect(await falhasDe(callId)).toEqual([evento]);
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([evento]);
    expect(await extratoDe(callId)).toEqual([]);
  });

  it("brain_no_key when the selected brain has no key, without falling back to the engine key", async () => {
    const { org, callId } = await pronta("cerebro sem chave");
    await comCerebro(org, CEREBRO.id, [COM_PRECO], false);
    await escolhe(org, CEREBRO.id, COM_PRECO.id);
    const calls = CEREBRO.completeJson.mock.calls.length;
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
    const evento = { reason: "brain_no_key", brain: CEREBRO.id, model: COM_PRECO.id, choiceFrom: "organization" };
    expect(await falhasDe(callId)).toEqual([evento]);
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([evento]);
  });

  it("brain_unmeasured_without_ceiling when the model has no price and the agent has no ceiling, without a provider request", async () => {
    const { org, callId } = await pronta("cerebro sem preco sem teto");
    await semTeto(org);
    await comCerebro(org, CEREBRO.id, [SEM_PRECO]);
    await escolhe(org, CEREBRO.id, SEM_PRECO.id);
    const calls = CEREBRO.completeJson.mock.calls.length;
    const fetch = openai(completa());

    await roda(org, callId, fetch);

    expect(fetch).not.toHaveBeenCalled();
    expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
    const evento = { reason: "brain_unmeasured_without_ceiling", brain: CEREBRO.id, model: SEM_PRECO.id, choiceFrom: "organization" };
    expect(await falhasDe(callId)).toEqual([evento]);
    expect(await eventosDe(callId, "analysis_not_done")).toEqual([evento]);
  });

  it("when the model has no price but the agent has a ceiling, reads the call and records tokens with an unmeasured cost", async () => {
    const { org, callId } = await pronta("cerebro sem preco com teto");
    await comCerebro(org, CEREBRO.id, [SEM_PRECO]);
    await escolhe(org, CEREBRO.id, SEM_PRECO.id);
    cerebroResponde({ inputTokens: 1000, outputTokens: 100 }, SEM_PRECO.id);

    await roda(org, callId, openai(completa()));

    expect(await extratoDe(callId)).toEqual([{ engine: `brain:${CEREBRO.id}`, model: SEM_PRECO.id, cost_measured: false, input_tokens: 1000, output_tokens: 100, cost_microcents: 0 }]);
    expect(await eventosDe(callId, "call_analyzed")).toEqual([{ score: NOTA, rubricVersion: 1, model: SEM_PRECO.id, costCents: 0, droppedObjections: 0, brain: CEREBRO.id, costMeasured: false, choiceFrom: "organization" }]);
  });

  it("when the model has a price and the agent has no ceiling, reads the call and measures cost", async () => {
    const { org, callId } = await pronta("cerebro com preco sem teto");
    await semTeto(org);
    await comCerebro(org, CEREBRO.id, [COM_PRECO]);
    await escolhe(org, CEREBRO.id, COM_PRECO.id);
    cerebroResponde({ inputTokens: 1_000_000, outputTokens: 0 });

    await roda(org, callId, openai(completa()));

    expect(await extratoDe(callId)).toEqual([{ engine: `brain:${CEREBRO.id}`, model: COM_PRECO.id, cost_measured: true, input_tokens: 1_000_000, output_tokens: 0, cost_microcents: 5_000_000 }]);
  });

  it("skips the brain at the agent's cost ceiling", async () => {
    const { org, callId } = await pronta("cerebro no teto");
    await withSystem(app, (q) => q.exec("update calls set cost_cents = 500 where id = $1", [callId]));
    await comCerebro(org, CEREBRO.id, [COM_PRECO]);
    await escolhe(org, CEREBRO.id, COM_PRECO.id);
    const calls = CEREBRO.completeJson.mock.calls.length;

    await roda(org, callId, openai(completa()));

    expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
    expect(await falhasDe(callId)).toEqual([{ reason: "cost_ceiling", brain: CEREBRO.id, model: COM_PRECO.id, choiceFrom: "organization", costCents: 500, ceilingCents: 500 }]);
  });

  describe("unknown cost never appears as measured zero", () => {
    it("records unmeasured cost if the response omits usage, even with a known price", async () => {
      const { org, callId } = await pronta("cerebro resultado sem usage");
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      cerebroResponde({});

      await roda(org, callId, openai(completa()));

      expect(await extratoDe(callId)).toEqual([{ engine: `brain:${CEREBRO.id}`, model: COM_PRECO.id, cost_measured: false, input_tokens: 0, output_tokens: 0, cost_microcents: 0 }]);
      expect((await eventosDe(callId, "call_analyzed"))[0]).toMatchObject({ costCents: 0, costMeasured: false });
    });

    it("records unmeasured cost on a timeout with null status because the provider may have charged", async () => {
      const { org, callId } = await pronta("cerebro prazo vencido");
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      CEREBRO.completeJson.mockResolvedValueOnce({ ok: false, failure: "unreachable", status: null, model: COM_PRECO.id, usage: {} });

      await roda(org, callId, openai(completa()));

      const evento = { reason: "unreachable", brain: CEREBRO.id, model: COM_PRECO.id, status: null, costCents: 0, costMeasured: false, choiceFrom: "organization" };
      expect(await falhasDe(callId)).toEqual([evento]);
      expect(await eventosDe(callId, "analysis_not_done")).toEqual([evento]);
      expect(await extratoDe(callId)).toEqual([{ engine: `brain:${CEREBRO.id}`, model: COM_PRECO.id, cost_measured: false, input_tokens: 0, output_tokens: 0, cost_microcents: 0 }]);
    });

    it("a rejected key (401) means measured zero cost and no ledger entry", async () => {
      const { org, callId } = await pronta("cerebro chave recusada");
      await comCerebro(org, CEREBRO.id, [SEM_PRECO]);
      await escolhe(org, CEREBRO.id, SEM_PRECO.id);
      CEREBRO.completeJson.mockResolvedValueOnce({ ok: false, failure: "rejected", status: 401, model: SEM_PRECO.id, usage: {} });

      await roda(org, callId, openai(completa()));

      expect(await falhasDe(callId)).toEqual([{ reason: "rejected", brain: CEREBRO.id, model: SEM_PRECO.id, status: 401, costCents: 0, costMeasured: true, choiceFrom: "organization" }]);
      expect(await extratoDe(callId)).toEqual([]);
    });

    /** A `/v1/messages` response body with the analysis JSON in its text and the given usage. */
    const anthropic = (usage: object | undefined): typeof fetch =>
      vi.fn(async () =>
        new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(completa()) }], stop_reason: "end_turn", ...(usage && { usage }) }), { status: 200 }),
      ) as unknown as typeof fetch;

    it("records unmeasured cost when DeepSeek has no listed price and usage omits inputTokens", async () => {
      const { org, callId } = await pronta("cerebro deepseek");
      await comCerebro(org, "deepseek", [{ id: "deepseek-chat", label: "deepseek-chat" }]);
      await escolhe(org, "deepseek", "deepseek-chat");
      const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(completa()) } }] }), { status: 200 })) as unknown as typeof globalThis.fetch;

      await roda(org, callId, fetch);

      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("https://api.deepseek.com/chat/completions");
      expect(await extratoDe(callId)).toEqual([{ engine: "brain:deepseek", model: "deepseek-chat", cost_measured: false, input_tokens: 0, output_tokens: 0, cost_microcents: 0 }]);
      expect((await eventosDe(callId, "call_analyzed"))[0]).toMatchObject({ brain: "deepseek", costMeasured: false });
    });

    it("records unmeasured cost when Haiku 5.5 has tiered pricing, no listed price, and usage omits inputTokens", async () => {
      const { org, callId } = await pronta("cerebro haiku 5.5");
      await comCerebro(org, "anthropic", [{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" }]);
      await escolhe(org, "anthropic", "claude-haiku-5-5");
      const fetch = anthropic(undefined);

      await roda(org, callId, fetch);

      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages");
      expect(await extratoDe(callId)).toEqual([{ engine: "brain:anthropic", model: "claude-haiku-5-5", cost_measured: false, input_tokens: 0, output_tokens: 0, cost_microcents: 0 }]);
      expect((await eventosDe(callId, "call_analyzed"))[0]).toMatchObject({ brain: "anthropic", costMeasured: false });
    });

    it("records unmeasured cost when Anthropic returns empty usage for a cache write on a priced model", async () => {
      const { org, callId } = await pronta("cerebro anthropic cache");
      await comCerebro(org, "anthropic", [{ id: "claude-sonnet-com-preco", label: "Sonnet", price: PRECO }]);
      await escolhe(org, "anthropic", "claude-sonnet-com-preco");
      const fetch = anthropic({ input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 5000 });

      await roda(org, callId, fetch);

      expect(await extratoDe(callId)).toEqual([{ engine: "brain:anthropic", model: "claude-sonnet-com-preco", cost_measured: false, input_tokens: 0, output_tokens: 0, cost_microcents: 0 }]);
      expect((await eventosDe(callId, "call_analyzed"))[0]).toMatchObject({ brain: "anthropic", costMeasured: false, costCents: 0 });
    });
  });

  it("clearing the selection sends the next call back to the engine", async () => {
    const { org, callId } = await pronta("cerebro removido");
    await comCerebro(org, CEREBRO.id, [COM_PRECO]);
    await escolhe(org, CEREBRO.id, COM_PRECO.id);
    cerebroResponde({ inputTokens: 10, outputTokens: 5 });
    await roda(org, callId, openai(completa()));
    expect((await extratoDe(callId))[0]?.engine).toBe(`brain:${CEREBRO.id}`);

    await withSystem(app, (q) => q.exec("delete from settings where organization_id = $1 and key = 'calls.analysis_brain'", [org]));
    const outra = await createCall(app, org, t0);
    await withSystem(app, (q) => q.exec("update calls set agent_id = (select agent_id from calls where id = $2) where id = $1", [outra, callId]));
    await conversa(org, outra);
    const calls = CEREBRO.completeJson.mock.calls.length;
    const fetch = openai(completa());

    await roda(org, outra, fetch);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
    expect(await extratoDe(outra)).toEqual([{ engine: MOTOR, model: null, cost_measured: true, input_tokens: 1_000_000, output_tokens: 100_000, cost_microcents: CUSTO_MICRO }]);
  });

  it("clearing the brain selection restores the saved classify_target endpoint", async () => {
    const { org, callId } = await pronta("cerebro removido volta ao endpoint");
    await comDestino(org, { baseUrl: "https://api.deepseek.com/v1", modelo: "deepseek-chat", chave: CHAVE_DO_ENDPOINT });
    await comCerebro(org, CEREBRO.id, [COM_PRECO]);
    await escolhe(org, CEREBRO.id, COM_PRECO.id);
    cerebroResponde({ inputTokens: 10, outputTokens: 5 });
    const antes = pedidoCom(completa());

    // With a brain selected, it handles the request and the endpoint receives nothing.
    await roda(org, callId, antes.fetch);
    expect(antes.pedidos).toEqual([]);
    expect((await extratoDe(callId))[0]?.engine).toBe(`brain:${CEREBRO.id}`);

    await withSystem(app, (q) => q.exec("delete from settings where organization_id = $1 and key = 'calls.analysis_brain'", [org]));
    const outra = await createCall(app, org, t0);
    await withSystem(app, (q) => q.exec("update calls set agent_id = (select agent_id from calls where id = $2) where id = $1", [outra, callId]));
    await conversa(org, outra);
    const calls = CEREBRO.completeJson.mock.calls.length;
    const { fetch, pedidos } = pedidoCom(completa());

    await roda(org, outra, fetch);

    // Clearing the brain selection restores use of the target that stayed configured.
    expect(pedidos).toEqual([{ url: "https://api.deepseek.com/v1/chat/completions", model: "deepseek-chat", authorization: `Bearer ${CHAVE_DO_ENDPOINT}` }]);
    expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
  });

  describe("a escolha de cada agente (agents.analysis_brain)", () => {
    const OUTRO_COM_PRECO: BrainModel = { id: "outro-modelo-com-preco", label: "Outro com preço", price: { ...PRECO, centsPerMillionInputTokens: 10 } };

    /**
     * Saves the call agent's selection as the dashboard would. An arbitrary value simulates a
     * manual database edit.
     */
    const escolheNoAgente = (callId: string, valor: unknown): Promise<number> =>
      withSystem(app, (q) => q.exec("update agents set analysis_brain = $2::jsonb where id = (select agent_id from calls where id = $1)", [callId, JSON.stringify(valor)]));

    /** A second agent in the same organization with its own call and the standard transcript. */
    const outroAgente = async (org: string, nome: string): Promise<string> => {
      const agentId = await withSystem(app, async (q) => (await q.one<{ id: string }>("insert into agents (organization_id, name, engine) values ($1, $2, $3) returning id", [org, nome, MOTOR]))?.id as string);
      const callId = await createCall(app, org, t0);
      await withSystem(app, (q) => q.exec("update calls set agent_id = $2 where id = $1", [callId, agentId]));
      await conversa(org, callId);
      return callId;
    };

    /**
     * The brain stub returns a full analysis using the requested model. The ledger identifies which
     * model handled the request.
     */
    const cerebroEcoa = (usage: object = { inputTokens: 1000, outputTokens: 100 }): void => {
      CEREBRO.completeJson.mockImplementationOnce(async (_chave: string, pedido: { model: string }) => ({ ok: true, text: JSON.stringify(completa()), model: pedido.model, usage }));
    };

    it("T1: uses each agent's own model for its calls and ignores the organization's selection", async () => {
      const { org, callId: deVendas } = await pronta("agente t1");
      const deSuporte = await outroAgente(org, "Suporte");
      await comCerebro(org, CEREBRO.id, [COM_PRECO, OUTRO_COM_PRECO]);
      // The organization selected a different brain. Because both agents have selections, it
      // receives no request.
      await comCerebro(org, "openai", [{ id: "gpt-5-mini", label: "GPT-5 mini", price: PRECO }]);
      await escolhe(org, "openai", "gpt-5-mini");
      await escolheNoAgente(deVendas, { kind: "brain", brain: CEREBRO.id, model: COM_PRECO.id });
      await escolheNoAgente(deSuporte, { kind: "brain", brain: CEREBRO.id, model: OUTRO_COM_PRECO.id });
      const fetch = openai(completa());

      cerebroEcoa();
      await roda(org, deVendas, fetch);
      expect(CEREBRO.completeJson.mock.calls.at(-1)?.[1]).toMatchObject({ model: COM_PRECO.id });
      cerebroEcoa();
      await roda(org, deSuporte, fetch);
      expect(CEREBRO.completeJson.mock.calls.at(-1)?.[1]).toMatchObject({ model: OUTRO_COM_PRECO.id });

      expect(fetch).not.toHaveBeenCalled();
      // For 1 000 input and 100 output tokens, rates of 5 and 40 cents per million cost 9 000 µ¢.
      // Rates of 10 and 40 cost 14 000 µ¢.
      expect(await extratoDe(deVendas)).toEqual([{ engine: `brain:${CEREBRO.id}`, model: COM_PRECO.id, cost_measured: true, input_tokens: 1000, output_tokens: 100, cost_microcents: 9_000 }]);
      expect(await extratoDe(deSuporte)).toEqual([{ engine: `brain:${CEREBRO.id}`, model: OUTRO_COM_PRECO.id, cost_measured: true, input_tokens: 1000, output_tokens: 100, cost_microcents: 14_000 }]);
      expect((await eventosDe(deVendas, "call_analyzed"))[0]).toMatchObject({ brain: CEREBRO.id, model: COM_PRECO.id, choiceFrom: "agent" });
      expect((await eventosDe(deSuporte, "call_analyzed"))[0]).toMatchObject({ brain: CEREBRO.id, model: OUTRO_COM_PRECO.id, choiceFrom: "agent" });
    });

    it("T2 and T8: uses the organization's selection when the agent's column is null, including pre-existing rows", async () => {
      const { org, callId } = await pronta("agente t2");
      expect(await withSystem(app, async (q) => (await q.one<{ n: string }>("select count(*) as n from agents where organization_id = $1 and analysis_brain is not null", [org]))?.n)).toBe("0");
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      cerebroEcoa();
      const fetch = openai(completa());

      await roda(org, callId, fetch);

      expect(fetch).not.toHaveBeenCalled();
      expect(CEREBRO.completeJson.mock.calls.at(-1)?.[1]).toMatchObject({ model: COM_PRECO.id });
      expect((await eventosDe(callId, "call_analyzed"))[0]).toMatchObject({ brain: CEREBRO.id, model: COM_PRECO.id, choiceFrom: "organization" });
    });

    it("T3: the agent setting to use its engine takes precedence over the organization's selected brain", async () => {
      const { org, callId } = await pronta("agente t3");
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      await escolheNoAgente(callId, { kind: "engine" });
      const calls = CEREBRO.completeJson.mock.calls.length;
      const fetch = openai(completa());

      await roda(org, callId, fetch);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
      expect(await extratoDe(callId)).toEqual([{ engine: MOTOR, model: null, cost_measured: true, input_tokens: 1_000_000, output_tokens: 100_000, cost_microcents: CUSTO_MICRO }]);
      // The engine path still emits the original event, without a brain or selection source.
      expect(await eventosDe(callId, "call_analyzed")).toEqual([{ score: NOTA, rubricVersion: 1, model: "gpt-5-nano", costCents: CUSTO, droppedObjections: 0 }]);
    });

    it("T3: the agent engine follows the organization's classify_target as before", async () => {
      const { org, callId } = await pronta("agente t3 destino");
      await comDestino(org, { baseUrl: "https://api.deepseek.com/v1", modelo: "deepseek-chat", chave: CHAVE_DO_ENDPOINT });
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      await escolheNoAgente(callId, { kind: "engine" });
      const { fetch, pedidos } = pedidoCom(completa());

      await roda(org, callId, fetch);

      expect(pedidos).toEqual([{ url: "https://api.deepseek.com/v1/chat/completions", model: "deepseek-chat", authorization: `Bearer ${CHAVE_DO_ENDPOINT}` }]);
    });

    it("T4: removing the agent brain key produces brain_no_key without falling back to organization or engine", async () => {
      const { org, callId } = await pronta("agente t4");
      // The organization has another brain with a key, which this call never uses.
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      await comCerebro(org, "anthropic", [{ id: "claude-sonnet-com-preco", label: "Sonnet", price: PRECO }], false);
      await escolheNoAgente(callId, { kind: "brain", brain: "anthropic", model: "claude-sonnet-com-preco" });
      const calls = CEREBRO.completeJson.mock.calls.length;
      const fetch = openai(completa());

      await roda(org, callId, fetch);

      expect(fetch).not.toHaveBeenCalled();
      expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
      const evento = { reason: "brain_no_key", brain: "anthropic", model: "claude-sonnet-com-preco", choiceFrom: "agent" };
      expect(await falhasDe(callId)).toEqual([evento]);
      expect(await eventosDe(callId, "analysis_not_done")).toEqual([evento]);
      expect(await extratoDe(callId)).toEqual([]);
    });

    it("removing the agent model from the saved catalog produces brain_unavailable without falling back to the organization", async () => {
      const { org, callId } = await pronta("agente modelo saiu");
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      await escolheNoAgente(callId, { kind: "brain", brain: CEREBRO.id, model: "modelo-que-saiu" });
      const calls = CEREBRO.completeJson.mock.calls.length;
      const fetch = openai(completa());

      await roda(org, callId, fetch);

      expect(fetch).not.toHaveBeenCalled();
      expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
      expect(await falhasDe(callId)).toEqual([{ reason: "brain_unavailable", brain: CEREBRO.id, model: "modelo-que-saiu", choiceFrom: "agent" }]);
    });

    it("F3: a missing agent brain plugin produces brain_unavailable without falling back to organization or engine", async () => {
      const { org, callId } = await pronta("agente cerebro sumiu");
      // The organization has a discovered brain with a key and model. Falling back to it would send
      // it the call.
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      // The missing brain still has its saved key and catalog. Only its plugin directory
      // disappeared.
      await comCerebro(org, "cerebro-que-sumiu", [COM_PRECO]);
      await escolheNoAgente(callId, { kind: "brain", brain: "cerebro-que-sumiu", model: COM_PRECO.id });
      const calls = CEREBRO.completeJson.mock.calls.length;
      const fetch = openai(completa());

      await roda(org, callId, fetch);

      // Neither the engine (`fetch` on the engine path) nor the organization's brain receives a
      // request.
      expect(fetch).not.toHaveBeenCalled();
      expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
      const evento = { reason: "brain_unavailable", brain: "cerebro-que-sumiu", model: COM_PRECO.id, choiceFrom: "agent" };
      expect(await falhasDe(callId)).toEqual([evento]);
      expect(await eventosDe(callId, "analysis_not_done")).toEqual([evento]);
      expect(await extratoDe(callId)).toEqual([]);
      expect(await eventosDe(callId, "call_analyzed")).toEqual([]);
    });

    it.each([
      ["sem o kind", { brain: "cerebro-falso", model: "modelo-com-preco" }],
      ["um kind desconhecido", { kind: "organization" }],
      ["cérebro sem o modelo", { kind: "brain", brain: "cerebro-falso" }],
      ["o motor com um campo a mais", { kind: "engine", brain: "cerebro-falso" }],
      ["um texto solto", "engine"],
      ["uma lista", [null]],
      ["o null do JSON (não o nulo da coluna)", null],
    ])("T5: treats a malformed column value (%s, entered directly in the database) as brain_unavailable without using the organization or engine", async (_caso, valor) => {
      const { org, callId } = await pronta(`agente t5 ${JSON.stringify(valor)}`);
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      await escolheNoAgente(callId, valor);
      const calls = CEREBRO.completeJson.mock.calls.length;
      const fetch = openai(completa());

      await roda(org, callId, fetch);

      expect(fetch).not.toHaveBeenCalled();
      expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
      const evento = { reason: "brain_unavailable", brain: null, model: null, choiceFrom: "agent" };
      expect(await falhasDe(callId)).toEqual([evento]);
      expect(await eventosDe(callId, "analysis_not_done")).toEqual([evento]);
      expect(await extratoDe(callId)).toEqual([]);
    });

    it("T6: rejects an unpriced model without an agent ceiling and reads at unmeasured cost when the agent has a ceiling", async () => {
      const semTetoLigacao = await pronta("agente t6 sem teto");
      await semTeto(semTetoLigacao.org);
      await comCerebro(semTetoLigacao.org, CEREBRO.id, [SEM_PRECO]);
      await escolheNoAgente(semTetoLigacao.callId, { kind: "brain", brain: CEREBRO.id, model: SEM_PRECO.id });
      const calls = CEREBRO.completeJson.mock.calls.length;

      await roda(semTetoLigacao.org, semTetoLigacao.callId, openai(completa()));

      expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
      expect(await falhasDe(semTetoLigacao.callId)).toEqual([{ reason: "brain_unmeasured_without_ceiling", brain: CEREBRO.id, model: SEM_PRECO.id, choiceFrom: "agent" }]);

      const comTeto = await pronta("agente t6 com teto");
      await comCerebro(comTeto.org, CEREBRO.id, [SEM_PRECO]);
      await escolheNoAgente(comTeto.callId, { kind: "brain", brain: CEREBRO.id, model: SEM_PRECO.id });
      cerebroEcoa();

      await roda(comTeto.org, comTeto.callId, openai(completa()));

      expect(await extratoDe(comTeto.callId)).toEqual([{ engine: `brain:${CEREBRO.id}`, model: SEM_PRECO.id, cost_measured: false, input_tokens: 1000, output_tokens: 100, cost_microcents: 0 }]);
      expect((await eventosDe(comTeto.callId, "call_analyzed"))[0]).toMatchObject({ costCents: 0, costMeasured: false, choiceFrom: "agent" });
    });

    it("skips the agent's selected model at the agent's cost ceiling", async () => {
      const { org, callId } = await pronta("agente no teto");
      await withSystem(app, (q) => q.exec("update calls set cost_cents = 500 where id = $1", [callId]));
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolheNoAgente(callId, { kind: "brain", brain: CEREBRO.id, model: COM_PRECO.id });
      const calls = CEREBRO.completeJson.mock.calls.length;

      await roda(org, callId, openai(completa()));

      expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
      expect(await falhasDe(callId)).toEqual([{ reason: "cost_ceiling", brain: CEREBRO.id, model: COM_PRECO.id, choiceFrom: "agent", costCents: 500, ceilingCents: 500 }]);
    });

    it("records in the event that the agent's selection produced the provider failure", async () => {
      const { org, callId } = await pronta("agente falha provedor");
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolheNoAgente(callId, { kind: "brain", brain: CEREBRO.id, model: COM_PRECO.id });
      CEREBRO.completeJson.mockResolvedValueOnce({ ok: false, failure: "rejected", status: 401, model: COM_PRECO.id, usage: {} });

      await roda(org, callId, openai(completa()));

      expect(await falhasDe(callId)).toEqual([{ reason: "rejected", brain: CEREBRO.id, model: COM_PRECO.id, status: 401, costCents: 0, costMeasured: true, choiceFrom: "agent" }]);
    });
  });

  describe("the organization's monthly spending cap (independent review of 0.50.0, section 3.3)", () => {
    /** The cap in cents, stored as it is by an installation admin. */
    const teto = (org: string, centavos: number): Promise<number> =>
      withSystem(app, (q) => q.exec("insert into organization_limits (organization_id, monthly_spend_cap_cents) values ($1, $2) on conflict (organization_id) do update set monthly_spend_cap_cents = excluded.monthly_spend_cap_cents", [org, centavos]));
    /**
     * Monthly spend from another call in the same organization, stored in the ledger counted by the
     * cap.
     */
    const gastou = async (org: string, microcentavos: number): Promise<number> => {
      const outra = await createCall(app, org, t0);
      return withSystem(app, (q) =>
        q.exec("insert into usage_ledger (organization_id, call_id, engine, cost_cents, cost_microcents, at) values ($1, $2, $3, 0, $4, $5)", [org, outra, MOTOR, microcentavos, t0]),
      );
    };
    const recusa = { reason: "spend_cap_reached", engine: MOTOR, capCents: 0 };

    it("with a zero cap, sends no request to the engine, records the reason in both events, and writes no ledger entry", async () => {
      const { org, callId } = await pronta("teto do mes zero");
      await teto(org, 0);
      const fetch = openai(completa());

      await roda(org, callId, fetch);

      expect(fetch).not.toHaveBeenCalled();
      expect(await falhasDe(callId)).toEqual([recusa]);
      expect(await eventosDe(callId, "analysis_not_done")).toEqual([recusa]);
      expect(await extratoDe(callId)).toEqual([]);
    });

    it("skips the selected brain at the monthly cap", async () => {
      const { org, callId } = await pronta("teto do mes cerebro");
      await comCerebro(org, CEREBRO.id, [COM_PRECO]);
      await escolhe(org, CEREBRO.id, COM_PRECO.id);
      await teto(org, 0);
      const calls = CEREBRO.completeJson.mock.calls.length;
      const fetch = openai(completa());

      await roda(org, callId, fetch);

      expect(CEREBRO.completeJson.mock.calls.length).toBe(calls);
      expect(fetch).not.toHaveBeenCalled();
      expect(await falhasDe(callId)).toEqual([recusa]);
    });

    it("counts other calls toward monthly spend, refuses at the cap, and reads below it", async () => {
      const cheio = await pronta("teto do mes cheio");
      await teto(cheio.org, 1);
      await gastou(cheio.org, MICRO);
      const fetchCheio = openai(completa());
      await roda(cheio.org, cheio.callId, fetchCheio);
      expect(fetchCheio).not.toHaveBeenCalled();
      expect(await falhasDe(cheio.callId)).toEqual([{ ...recusa, capCents: 1 }]);

      const folga = await pronta("teto do mes com folga");
      await teto(folga.org, 2);
      await gastou(folga.org, MICRO);
      const fetchFolga = openai(completa());
      await roda(folga.org, folga.callId, fetchFolga);
      expect(fetchFolga).toHaveBeenCalledTimes(1);
      expect(await falhasDe(folga.callId)).toEqual([]);
      expect(await eventosDe(folga.callId, "call_analyzed")).toHaveLength(1);
    });
  });
});
