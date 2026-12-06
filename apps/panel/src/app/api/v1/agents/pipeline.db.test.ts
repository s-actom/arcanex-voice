// The server writes `agents.pipeline` (pipeline design, slice 5a, section 9.1). A valid selection saves and
// appears in GET, and `null` clears it. Refusals return 422, identify the component, and save nothing. A
// voice that sends text off-server needs slice 1b confirmation. Simulation works only in tests. Agents
// without `pipeline` behave as before. Call startup refusal for malformed stored data (L2 of DESA-421) is
// covered in `apps/voice/src/call-session-pipeline.db.test.ts`.
import type * as brainsModule from "../../../../server/brains";
import type * as synthesizersModule from "../../../../server/synthesizers";
import type * as transcribersModule from "../../../../server/transcribers";
import { encryptSecret, withOrg, type OrgQuery } from "@deskvoice/core";
import { loadTranscribers } from "@deskvoice/voice-engine";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { NOW, SECRET_KEY, call, createOrganization, createUser, startPanel } from "../../../../../test/kit";
import { listTranscribers } from "../../../../server/transcribers";
import { DELETE as removeVoiceKey } from "../synthesizers/[synthesizer]/key/route";
import { GET as readAgent, PATCH as patchAgent } from "./[id]/route";
import { GET as listEngines } from "../engines/route";
import { PUT as putSetting } from "../settings/[key]/route";
import { GET as listAgents, POST as createAgent } from "./route";

// All real components have `chat` and pricing, and none of these transcription components sends data
// off-server. Refusals 2 and 3 and off-server transcription consent need fake components, which appear only
// when the test enables `fakes.on`.
const fakes = vi.hoisted(() => ({ on: false }));
vi.mock("../../../../server/brains", async (importOriginal) => {
  const original = await importOriginal<typeof brainsModule>();
  return {
    ...original,
    listBrains: async () => {
      const all = await original.listBrains();
      const openai = all.find((brain) => brain.id === "openai");
      return fakes.on && openai ? [...all, { ...openai, id: "mudo", label: "Cérebro que não conversa", chat: undefined }] : all;
    },
  };
});
vi.mock("../../../../server/synthesizers", async (importOriginal) => {
  const original = await importOriginal<typeof synthesizersModule>();
  return {
    ...original,
    listAllSynthesizers: async () => {
      const all = await original.listAllSynthesizers();
      const simulated = all.find((piece) => piece.id === "simulated");
      return fakes.on && simulated ? [...all, { ...simulated, id: "sem-preco", label: "Voz sem preço", pricingOf: () => undefined }] : all;
    },
  };
});
vi.mock("../../../../server/transcribers", async (importOriginal) => {
  const original = await importOriginal<typeof transcribersModule>();
  return {
    ...original,
    listTranscribers: async () => {
      const all = await original.listTranscribers();
      const simulated = all.find((piece) => piece.id === "simulated");
      return fakes.on && simulated
        ? [...all, { ...simulated, id: "de-fora", label: "Transcrição de fora", processingLocation: { kind: "undeclared" as const } }, { ...simulated, id: "local", label: "Transcrição local" }]
        : all;
    },
  };
});

const panel = startPanel();
afterAll(() => panel.close());
afterEach(() => {
  fakes.on = false;
  panel.deps.simulatedPieces = undefined;
});

const PRICE = { centsPerMillionInputTokens: 5, centsPerMillionOutputTokens: 40, source: "https://exemplo.invalid/precos", checkedOn: "2026-03-01" };
/** Valid choice: test-only simulated transcription, priced brain, and confirmed ElevenLabs. */
const CHOICE = { transcriber: "simulated", brain: "openai", model: "com-preco", synthesizer: "elevenlabs", voiceId: "v-ze" };

const put = (q: OrgQuery, org: string, key: string, value: unknown, secret = false) =>
  q.exec("insert into settings (organization_id, key, value, secret) values ($1, $2, $3, $4)", [org, key, JSON.stringify(value), secret]);

/**
 * An organization ready for the pipeline as configured through the panel: brain key and list with a priced
 * and unpriced model, and a ElevenLabs key with provider-specific consent (slice 1b).
 */
async function setup(label: string, options: { consent?: boolean } = {}) {
  const org = await createOrganization(panel.app, label);
  const owner = await createUser(panel.app, org, "owner");
  await withOrg(panel.app, org, async (q) => {
    await put(q, org, "brain.openai.api_key", encryptSecret("chave-inventada-do-cerebro", SECRET_KEY), true);
    await put(q, org, "brain.openai.models", { fetchedAt: "2026-03-01T15:00:00.000Z", models: [{ id: "com-preco", label: "Com preço", price: PRICE }, { id: "sem-preco", label: "Sem preço" }] });
    await put(q, org, "brain.mudo.models", { fetchedAt: "2026-03-01T15:00:00.000Z", models: [{ id: "com-preco", label: "Com preço", price: PRICE }] });
    await put(q, org, "synthesizer.elevenlabs.api_key", encryptSecret("chave-inventada-da-voz", SECRET_KEY), true);
    if (options.consent !== false) await put(q, org, "synthesizer.elevenlabs.consent", { userId: owner.id, confirmedAt: NOW.toISOString() });
  });
  return { org, cookie: owner.cookie };
}

type Agent = { id: string; name: string; pipeline: unknown } & Record<string, unknown>;
const create = (cookie: string, body: object) => call(createAgent, { method: "POST", cookie, body: { name: "Recepção", engine: "simulated", ...body } });
const patch = (cookie: string, id: string, body: object) => call(patchAgent, { method: "PATCH", cookie, params: { id }, body });
const read = async (cookie: string, id: string) => (await call(readAgent, { cookie, params: { id } })).data as Agent;
/** Stored column value and whether it is a SQL null as opposed to `null` in JSON. */
const stored = (org: string, id: string) =>
  withOrg(panel.app, org, async (q) => q.one<{ pipeline: unknown; sql_null: boolean }>("select pipeline, pipeline is null as sql_null from agents where id = $1", [id]));
const detail = (result: { text: string }) => (JSON.parse(result.text) as { error?: { detail?: Record<string, string> } }).error?.detail;

describe("agents.pipeline: component selection through API (slice 5a)", () => {
  it("The panel's transcriber directory discovers the same components as the session", async () => {
    expect((await listTranscribers()).map((piece) => piece.id).sort()).toEqual([...(await loadTranscribers()).keys()].sort());
  });

  it("A valid choice persists and round-trips through GET using POST and PATCH. `null` clears it, with null from SQL", async () => {
    panel.deps.simulatedPieces = true;
    const { org, cookie } = await setup("pipeline valido");
    const created = await create(cookie, { pipeline: CHOICE });
    expect(created.status).toBe(200);
    const agent = created.data as Agent;
    expect(agent.pipeline).toEqual(CHOICE);
    expect((await read(cookie, agent.id)).pipeline).toEqual(CHOICE);
    expect((await stored(org, agent.id))?.pipeline).toEqual(CHOICE);

    const other = { ...CHOICE, voiceId: "v-bia" };
    expect((await patch(cookie, agent.id, { pipeline: other })).status).toBe(200);
    expect((await read(cookie, agent.id)).pipeline).toEqual(other);
    expect(((await call(listAgents, { cookie })).data as Agent[]).find((each) => each.id === agent.id)?.pipeline).toEqual(other);

    expect((await patch(cookie, agent.id, { pipeline: null })).status).toBe(200);
    expect((await read(cookie, agent.id)).pipeline).toBeNull();
    expect(await stored(org, agent.id)).toEqual({ pipeline: null, sql_null: true });

    // Writing `pipeline` keeps `engine`. Both coexist and the session decides which to use during a call.
    expect((await patch(cookie, agent.id, { pipeline: CHOICE })).status).toBe(200);
    expect((await read(cookie, agent.id)).engine).toBe("simulated");
  });

  it("POST and PATCH sanitize text before storage by removing null characters and replacing a lone surrogate with U+FFFD", async () => {
    panel.deps.simulatedPieces = true;
    const { org, cookie } = await setup("pipeline texto limpo");
    const created = await create(cookie, { pipeline: { ...CHOICE, voiceId: "v-\u0000ze\uD800" } });
    expect(created.status).toBe(200);
    const agent = created.data as Agent;
    expect((await stored(org, agent.id))?.pipeline).toEqual({ ...CHOICE, voiceId: "v-ze\uFFFD" });

    expect((await patch(cookie, agent.id, { pipeline: { ...CHOICE, voiceId: "v-\uDC00bia\u0000" } })).status).toBe(200);
    expect((await stored(org, agent.id))?.pipeline).toEqual({ ...CHOICE, voiceId: "v-\uFFFDbia" });
  });

  it("Saving another field leaves the choice intact, including a malformed choice saved manually", async () => {
    panel.deps.simulatedPieces = true;
    const { org, cookie } = await setup("pipeline outro campo");
    const agent = (await create(cookie, { pipeline: CHOICE })).data as Agent;
    expect((await patch(cookie, agent.id, { name: "Vendas" })).status).toBe(200);
    expect((await stored(org, agent.id))?.pipeline).toEqual(CHOICE);

    const handWritten = { transcriber: "simulated", brain: "openai" };
    await withOrg(panel.app, org, (q) => q.exec("update agents set pipeline = $2 where id = $1", [agent.id, JSON.stringify(handWritten)]));
    expect((await patch(cookie, agent.id, { name: "Suporte" })).status).toBe(200);
    expect((await stored(org, agent.id))?.pipeline).toEqual(handWritten);
  });

  it("Validation rejects a malformed choice and saves nothing", async () => {
    panel.deps.simulatedPieces = true;
    const { org, cookie } = await setup("pipeline forma");
    const agent = (await create(cookie, { pipeline: CHOICE })).data as Agent;
    for (const wrong of [{ ...CHOICE, voiceId: undefined }, { ...CHOICE, model: "" }, "simulated", [CHOICE]]) {
      const result = await patch(cookie, agent.id, { pipeline: wrong });
      expect([result.status, result.code]).toEqual([400, "validation_error"]);
    }
    expect((await stored(org, agent.id))?.pipeline).toEqual(CHOICE);
  });
});

describe("agents.pipeline: rejections return 422 with the component and save nothing", () => {
  /** Check every refusal through PATCH (the previous valid choice remains) and POST (no new agent). */
  async function refused(label: string, choice: object, expected: { code: string; piece: string; pieceId: string; model?: string; says: string[] }, options: { consent?: boolean } = {}) {
    const { org, cookie } = await setup(label, options);
    panel.deps.simulatedPieces = true;
    const valid = { ...CHOICE, synthesizer: options.consent === false ? "simulated" : CHOICE.synthesizer };
    const agent = (await create(cookie, { pipeline: valid })).data as Agent;
    const simulatedPieces = choice === CHOICE_SIMULATED ? undefined : true;
    panel.deps.simulatedPieces = simulatedPieces;
    const before = await withOrg(panel.app, org, (q) => q.many("select id from agents"));
    for (const result of [await patch(cookie, agent.id, { pipeline: choice }), await create(cookie, { name: "Outro", pipeline: choice })]) {
      expect([result.status, result.code]).toEqual([422, expected.code]);
      expect(detail(result)).toEqual({ piece: expected.piece, pieceId: expected.pieceId, ...(expected.model !== undefined && { model: expected.model }) });
      for (const part of expected.says) expect(result.message).toContain(part);
    }
    expect((await stored(org, agent.id))?.pipeline).toEqual(valid);
    expect(await withOrg(panel.app, org, (q) => q.many("select id from agents"))).toEqual(before);
  }
  const CHOICE_SIMULATED = { ...CHOICE };

  it("1: rejects an undiscovered component for each of the three types", async () => {
    await refused("pipeline sem transcricao", { ...CHOICE, transcriber: "deepgram" }, { code: "pipeline_piece_unknown", piece: "transcriber", pieceId: "deepgram", says: ['"deepgram"', "transcriber"] });
    await refused("pipeline sem cerebro", { ...CHOICE, brain: "cerebro-novo" }, { code: "pipeline_piece_unknown", piece: "brain", pieceId: "cerebro-novo", says: ['"cerebro-novo"', "brain"] });
    await refused("pipeline sem voz", { ...CHOICE, synthesizer: "voz-nova" }, { code: "pipeline_piece_unknown", piece: "synthesizer", pieceId: "voz-nova", says: ['"voz-nova"', "voice"] });
  });

  it("2: rejects a brain without `chat` and a model outside the list or with no price (rule 3b-2)", async () => {
    fakes.on = true;
    await refused("pipeline cerebro mudo", { ...CHOICE, brain: "mudo" }, { code: "pipeline_brain_cannot_chat", piece: "brain", pieceId: "mudo", says: ['"mudo"', "conversation"] });
    await refused("pipeline modelo sem preco", { ...CHOICE, model: "sem-preco" }, { code: "pipeline_piece_unpriced", piece: "brain", pieceId: "openai", model: "sem-preco", says: ['"sem-preco"', '"openai"', "no known price"] });
    await refused("pipeline modelo fora", { ...CHOICE, model: "fora-da-lista" }, { code: "pipeline_piece_unpriced", piece: "brain", pieceId: "openai", model: "fora-da-lista", says: ['"fora-da-lista"', "no known price"] });
  });

  it("3: rejects a voice whose default model has no price", async () => {
    fakes.on = true;
    await refused("pipeline voz sem preco", { ...CHOICE, synthesizer: "sem-preco" }, { code: "pipeline_piece_unpriced", piece: "synthesizer", pieceId: "sem-preco", model: "simulated", says: ['"sem-preco"', "no known price"] });
  });

  it("4 (9.1): a component that sends caller data outside without saved confirmation reports which component and where to confirm", async () => {
    await refused(
      "pipeline voz sem confirmacao",
      CHOICE,
      { code: "pipeline_piece_unconfirmed", piece: "synthesizer", pieceId: "elevenlabs", says: ["ElevenLabs", "outside this server", "Settings → Voice"] },
      { consent: false },
    );
    fakes.on = true;
    await refused("pipeline transcricao de fora", { ...CHOICE, transcriber: "de-fora" }, { code: "pipeline_piece_unconfirmed", piece: "transcriber", pieceId: "de-fora", says: ["Transcrição de fora", "caller's audio", "outside this server", "Pipeline block"] });
  });

  it("4b (9.1, slice 6): OpenAI transcription is accepted with saved confirmation. Without it, the refusal identifies the component", async () => {
    const { org, cookie } = await setup("pipeline transcricao openai");
    const choice = { ...CHOICE, transcriber: "openai" };
    const refusedResult = await create(cookie, { pipeline: choice });
    expect([refusedResult.status, refusedResult.code, detail(refusedResult)]).toEqual([422, "pipeline_piece_unconfirmed", { piece: "transcriber", pieceId: "openai" }]);
    await withOrg(panel.app, org, async (q) => {
      const owner = await q.one<{ id: string }>("select id from users limit 1");
      await put(q, org, "transcriber.openai.consent", { userId: owner?.id ?? "", confirmedAt: NOW.toISOString() });
    });
    const created = await create(cookie, { pipeline: choice });
    expect(created.status).toBe(200);
    expect((created.data as Agent).pipeline).toEqual(choice);
  });

  it("5: rejects the simulated transcriber outside the test environment, where installations never enable it", async () => {
    await refused("pipeline simulado", CHOICE_SIMULATED, { code: "pipeline_piece_test_only", piece: "transcriber", pieceId: "simulated", says: ["simulated transcriber", "tests"] });
  });

  it("5b: rejects a simulated voice outside the test environment even when transcription is not simulated (S3b of DESA-435)", async () => {
    fakes.on = true;
    const { org, cookie } = await setup("pipeline voz simulada");
    const choice = { ...CHOICE, transcriber: "local", synthesizer: "simulated", voiceId: "simulated" };
    const before = await withOrg(panel.app, org, (q) => q.many("select id from agents"));
    for (const result of [await create(cookie, { pipeline: choice }), await create(cookie, { name: "Outro", pipeline: choice })]) {
      expect([result.status, result.code, detail(result)]).toEqual([422, "pipeline_piece_test_only", { piece: "synthesizer", pieceId: "simulated" }]);
      expect(result.message).toContain("simulated voice");
    }
    expect(await withOrg(panel.app, org, (q) => q.many("select id from agents"))).toEqual(before);
    // With test components enabled, the same choice passes. The refused component is the simulated voice
    // rather than local transcription.
    panel.deps.simulatedPieces = true;
    expect((await create(cookie, { pipeline: choice })).status).toBe(200);
  });

  it("Uses the selected brain's price list (S14 of DESA-435)", async () => {
    panel.deps.simulatedPieces = true;
    const { org, cookie } = await setup("pipeline segundo cerebro");
    // The model is priced only on Anthropic's list and does not appear on OpenAI's list.
    await withOrg(panel.app, org, (q) => put(q, org, "brain.anthropic.models", { fetchedAt: "2026-03-01T15:00:00.000Z", models: [{ id: "so-na-anthropic", label: "Só na Anthropic", price: PRICE }] }));
    const anthropic = { ...CHOICE, brain: "anthropic", model: "so-na-anthropic" };
    const created = await create(cookie, { pipeline: anthropic });
    expect(created.status).toBe(200);
    expect((await stored(org, (created.data as Agent).id))?.pipeline).toEqual(anthropic);
    // The converse case: the model priced on OpenAI's list has no Anthropic price.
    const crossed = await create(cookie, { pipeline: { ...CHOICE, brain: "anthropic", model: "com-preco" } });
    expect([crossed.status, crossed.code, detail(crossed)]).toEqual([422, "pipeline_piece_unpriced", { piece: "brain", pieceId: "anthropic", model: "com-preco" }]);
    const wrongWay = await create(cookie, { pipeline: { ...CHOICE, model: "so-na-anthropic" } });
    expect([wrongWay.status, wrongWay.code, detail(wrongWay)]).toEqual([422, "pipeline_piece_unpriced", { piece: "brain", pieceId: "openai", model: "so-na-anthropic" }]);
  });

  it("Deleting confirmation after a save causes the next save to fail and leaves the saved agent intact", async () => {
    panel.deps.simulatedPieces = true;
    const { org, cookie } = await setup("pipeline confirmacao apagada");
    const agent = (await create(cookie, { pipeline: CHOICE })).data as Agent;
    // Removing the voice key clears confirmation (slice 1b), which is the panel's only way to clear it.
    expect((await call(removeVoiceKey, { method: "DELETE", cookie, params: { synthesizer: "elevenlabs" } })).status).toBe(200);
    const again = await patch(cookie, agent.id, { pipeline: CHOICE });
    expect([again.status, again.code, detail(again)]).toEqual([422, "pipeline_piece_unconfirmed", { piece: "synthesizer", pieceId: "elevenlabs" }]);
    // The saved agent stays unchanged. Call startup gives the existing missing-key refusal.
    expect((await stored(org, agent.id))?.pipeline).toEqual(CHOICE);
    expect((await patch(cookie, agent.id, { name: "Vendas" })).status).toBe(200);
    expect((await stored(org, agent.id))?.pipeline).toEqual(CHOICE);
  });
});

describe("An agent without Pipeline behaves as before", () => {
  it("Creating and editing without `pipeline` keeps the column at the SQL null value and adds only `pipeline: null` to the response", async () => {
    const { org, cookie } = await setup("pipeline ausente");
    const created = await create(cookie, { instructions: "Atenda bem." });
    expect(created.status).toBe(200);
    const agent = created.data as Agent;
    expect(agent.pipeline).toBeNull();
    expect(await stored(org, agent.id)).toEqual({ pipeline: null, sql_null: true });
    expect((await patch(cookie, agent.id, { name: "Vendas", engine: "simulated", maxCallSeconds: 300 })).status).toBe(200);
    const after = await read(cookie, agent.id);
    expect(await stored(org, agent.id)).toEqual({ pipeline: null, sql_null: true });
    // All pre-5a fields appear, with only `pipeline` added.
    expect(Object.keys(after).sort()).toEqual(
      [
        "id",
        "name",
        "roleLabel",
        "instructions",
        "greeting",
        "engine",
        "voiceId",
        "language",
        "tools",
        "enabled",
        "maxCallSeconds",
        "costCeilingCents",
        "transferTo",
        "transferReturnsToAgent",
        "callerIdleGuard",
        "followUpOwnerUserId",
        "vocabulary",
        "listeningEnvironment",
        "agentHandoffTargets",
        "dropFollowUp",
        "dropFollowUpMessage",
        "analystId",
        "analysisBrain",
        "pipeline",
        "createdAt",
        "updatedAt",
      ].sort(),
    );
    expect(after).toMatchObject({ name: "Vendas", engine: "simulated", maxCallSeconds: 300, instructions: "Atenda bem.", pipeline: null });
  });
});

describe("The discovered Pipeline engine is listed as disabled and assigned to no agent (slice 5b-1)", () => {
  /** Each non-pipeline engine has exactly its pre-5b-1 fields. */
  const ENGINE_FIELDS = [
    "id",
    "label",
    "provider",
    "processingLocation",
    "requiresKey",
    "classifyTarget",
    "baseUrl",
    "classifyModel",
    "classifyModelUnmeasured",
    "classifyKeyConfigured",
    "voices",
    "defaultVoice",
    "keyConfigured",
    "keyCheck",
    "priceCheckedOn",
    "priceSource",
  ].sort();
  type EngineView = Record<string, unknown> & { id: string };

  it("`/api/v1/engines` lists Pipeline with its unavailable marker and reason, while the other engines keep their existing fields", async () => {
    const { cookie } = await setup("pipeline na lista");
    const engines = (await call(listEngines, { cookie })).data as EngineView[];
    expect(engines.map((engine) => engine.id).sort()).toEqual(["gemini-live", "openai-realtime", "pipeline", "simulated"]);
    const pipeline = engines.find((engine) => engine.id === "pipeline");
    expect(pipeline).toMatchObject({ assembled: true, unavailable: { reason: "no_transcriber_key" }, requiresKey: false, keyConfigured: false });
    expect(Object.keys(pipeline ?? {}).sort()).toEqual([...ENGINE_FIELDS, "assembled", "unavailable"].sort());
    for (const engine of engines.filter((each) => each.id !== "pipeline")) expect(Object.keys(engine).sort(), engine.id).toEqual(ENGINE_FIELDS);
  });

  it("With the OpenAI transcriber installed, clears the unavailable marker only for the organization with an OpenAI Realtime key (slice 6)", async () => {
    const { org, cookie } = await setup("pipeline com transcricao real");
    const other = await setup("pipeline sem a chave");
    const before = ((await call(listEngines, { cookie })).data as EngineView[]).find((engine) => engine.id === "pipeline");
    expect(before?.unavailable).toEqual({ reason: "no_transcriber_key" });
    // A key under a different name has no effect. Use the key declared by the component.
    await withOrg(panel.app, org, (q) => put(q, org, "transcriber.openai.api_key", encryptSecret("chave-inventada", SECRET_KEY), true));
    expect(((await call(listEngines, { cookie })).data as EngineView[]).find((engine) => engine.id === "pipeline")?.unavailable).toEqual({ reason: "no_transcriber_key" });
    await withOrg(panel.app, org, (q) => put(q, org, "engine.openai-realtime.api_key", encryptSecret("chave-inventada-do-motor", SECRET_KEY), true));
    expect(((await call(listEngines, { cookie })).data as EngineView[]).find((engine) => engine.id === "pipeline")?.unavailable).toBeNull();
    // Keys belong to one organization. The other organization stays disabled.
    expect(((await call(listEngines, { cookie: other.cookie })).data as EngineView[]).find((engine) => engine.id === "pipeline")?.unavailable).toEqual({ reason: "no_transcriber_key" });
  });

  it("Cannot save Pipeline as an engine through POST or PATCH or as the default. No settings change", async () => {
    const { org, cookie } = await setup("pipeline como motor");
    const refused = await create(cookie, { engine: "pipeline" });
    expect([refused.status, refused.code]).toEqual([400, "validation_error"]);
    expect(refused.text).toContain("the pipeline is not chosen as the agent's engine");
    expect(await withOrg(panel.app, org, (q) => q.many("select id from agents"))).toEqual([]);

    const agent = (await create(cookie, { engine: "gemini-live", voiceId: "Kore" })).data as Agent;
    const patched = await patch(cookie, agent.id, { engine: "pipeline" });
    expect([patched.status, patched.code]).toEqual([400, "validation_error"]);
    expect(await read(cookie, agent.id)).toMatchObject({ engine: "gemini-live", voiceId: "Kore", pipeline: null });

    const put = (value: unknown) => call(putSetting, { method: "PUT", cookie, params: { key: "engine.default" }, body: { value } });
    expect((await put("pipeline")).code).toBe("validation_error");
    expect(await withOrg(panel.app, org, (q) => q.one("select value from settings where key = 'engine.default'"))).toBeNull();
    expect((await put("openai-realtime")).status).toBe(200);
  });

  it("Agents with Gemini or OpenAI still save exactly as before, including their voice", async () => {
    const { org, cookie } = await setup("pipeline antes e depois");
    for (const [engine, voiceId] of [["gemini-live", "Kore"], ["openai-realtime", "marin"]] as const) {
      const agent = (await create(cookie, { engine, voiceId, instructions: "Atenda bem." })).data as Agent;
      const before = await withOrg(panel.app, org, (q) => q.one("select * from agents where id = $1", [agent.id]));
      expect((await patch(cookie, agent.id, { name: "Recepção", engine, voiceId })).status).toBe(200);
      const after = await withOrg(panel.app, org, (q) => q.one<Record<string, unknown>>("select * from agents where id = $1", [agent.id]));
      expect({ ...after, updated_at: undefined }).toEqual({ ...(before as Record<string, unknown>), updated_at: undefined });
      expect(after).toMatchObject({ engine, voice_id: voiceId, pipeline: null });
    }
  });
});
