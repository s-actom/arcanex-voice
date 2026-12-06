import { RUBRIC_VERSION, agentAnalysisBrain, callAnalysisSchema, decryptSecret, recordEvent, scoreOf, SPEND_CAP_REACHED, spendCapReached, storableJsonText, verifyAgainstTranscript, withOrg, type OrgQuery, type TranscriptTurn } from "@deskvoice/core";
import {
  ANALYSIS_SCHEMA,
  ANALYSIS_SCHEMA_GOOGLE,
  ANALYSIS_SETTING,
  MICROCENTS_PER_CENT,
  OUTCOME_GUESS_SCHEMA,
  OUTCOME_GUESS_SCHEMA_GOOGLE,
  OUTCOME_SETTING,
  ANALYSIS_TIMEOUT_MS,
  analysisEnabledOf,
  analysisPrompt,
  classifyDestinationOf,
  engineClassifyTargetSetting,
  estimateCostMicrocents,
  loadBrains,
  loadEngines,
  outcomeEnabledOf,
  outcomePrompt,
  readAnalysisGuess,
  readOutcomeGuess,
  settleOutcome,
  type AnalysisGuess,
  type Brain,
  type BrainPrice,
  type CallOutcome,
  type ClassifyDestinationRefusal,
  type ClassifyFailure,
  type ClassifyResult,
  type ClassifyTarget,
  type OutcomeGuess,
  type Usage,
} from "@deskvoice/voice-engine";
import { safeFetch, UnsafeDestinationError } from "@deskvoice/tools";
import { z } from "zod";
import type { Routine, RoutineDeps } from "../types";
import { enqueueCallReports } from "./deliver_webhook";

/** The encrypted engine key, under the same name the dashboard uses. */
const engineKeySetting = (engineId: string): string => `engine.${engineId}.api_key`;

/** For a long call, the outcome usually appears near the end. Use that part of the transcript. */
const TRANSCRIPT_LIMIT = 6000;

/**
 * Result codes for the brain selected to analyze a call (`calls.analysis_brain`). All three
 * languages have timeline text in both `outcome_not_classified` and `analysis_not_done` .
 * `brain_unavailable` means the brain was not discovered or its model left the saved catalog.
 * `brain_no_key` means the selected brain has no key. `no_key` refers to the voice engine.
 * `brain_unmeasured_without_ceiling` means the model has no known price and the agent has no
 * spending ceiling.
 */
type BrainRefusal = "brain_unavailable" | "brain_no_key" | "brain_unmeasured_without_ceiling";

/** Why analysis was skipped or its result was not stored. */
type AnalysisNotDoneReason = "no_speech" | "no_key" | "engine_cannot_analyze" | "cost_ceiling" | typeof SPEND_CAP_REACHED | ClassifyFailure | ClassifyDestinationRefusal | BrainRefusal;

/** Uses the same names as the dashboard (`apps/panel/src/server/settings.ts` and `brains.ts`). */
const ANALYSIS_BRAIN_SETTING = "calls.analysis_brain";
const brainKeySetting = (brainId: string): string => `brain.${brainId}.api_key`;
const brainModelsSetting = (brainId: string): string => `brain.${brainId}.models`;

/**
 * The selection saved from the dashboard. Malformed data (such as a manual database edit) is
 * treated as an unavailable brain without falling back to the engine.
 */
const analysisBrainChoice = z.object({ brain: z.string().min(1), model: z.string().min(1) });

// Read the saved brain catalog again so the request uses the price at analysis time. This code
// reads only the fields needed by the routine. The dashboard validates the whole catalog on save.
const cents = z.number().finite().nonnegative();
const storedBrainModels = z.object({
  models: z.array(
    z.object({
      id: z.string(),
      price: z
        .object({
          centsPerMillionInputTokens: cents,
          centsPerMillionOutputTokens: cents,
          centsPerMillionCachedInputTokens: cents.optional(),
          source: z.string(),
          checkedOn: z.string(),
        })
        .optional(),
    }),
  ),
});

// The outcome-only request timeout. The full request with analysis uses `ANALYSIS_TIMEOUT_MS` .
const OUTCOME_TIMEOUT_MS = 10_000;
// An analysis response can exceed the network guard's default 16 KB limit for a connector.
const CLASSIFY_MAX_BYTES = 1024 * 1024;
// HTTP statuses for which the specification forbids a body on a `Response` .
const NULL_BODY_STATUS = new Set([204, 205, 304]);

/**
 * `fetch` for the configured endpoint goes through the connectors' network guard (`safeFetch`),
 * which resolves DNS and verifies every redirect. `refused` distinguishes a request rejected by the
 * guard from a provider that did not respond, so the timeline shows the actual reason.
 */
function guardedFetch(deps: RoutineDeps, timeoutMs: number): { fetch: typeof fetch; refused: () => boolean } {
  let refused = false;
  const guarded: typeof fetch = async (input, init) => {
    try {
      const response = await safeFetch(
        String(input),
        { method: init?.method ?? "GET", headers: Object.fromEntries(new Headers(init?.headers).entries()), body: typeof init?.body === "string" ? init.body : undefined },
        { fetch: deps.fetch, lookup: deps.lookup, timeoutMs, maxBytes: CLASSIFY_MAX_BYTES },
      );
      return new Response(NULL_BODY_STATUS.has(response.status) ? null : response.body, { status: response.status });
    } catch (error) {
      if (error instanceof UnsafeDestinationError) refused = true;
      throw error;
    }
  };
  return { fetch: guarded, refused: () => refused };
}

/** The brain selected to read this call, after checking discovery, model catalog, and key. */
interface PorCerebro {
  brain: Brain;
  model: string;
  /**
   * Who selected it, the agent (`agents.analysis_brain`) or the organization
   * (`calls.analysis_brain`).
   */
  choiceFrom: "agent" | "organization";
  /** Price in the saved catalog at analysis time. An absent price is unknown. */
  price?: BrainPrice;
}

interface Pendente {
  engineId: string;
  /** With `calls.analysis_brain` saved, the brain handles analysis without using the engine. */
  cerebro?: PorCerebro;
  /**
   * The encrypted key for the request, belonging to the configured endpoint or, without an
   * endpoint, to the engine.
   */
  stored: string;
  /**
   * The classification endpoint and model saved by the owner. An empty setting uses the engine
   * defaults.
   */
  target: ClassifyTarget;
  /**
   * The owner enabled outcome classification (`calls.outcome_enabled`) and no outcome has been
   * stored yet.
   */
  outcome: boolean;
  /** Analysis was requested (`calls.analysis_enabled`), can run, and has not been stored yet. */
  analysis: boolean;
  /** Full transcript for checking the quotes returned with analysis. */
  turns: TranscriptTurn[];
  transcript: string;
  tools: string[];
}

const notAnalyzed = (q: OrgQuery, callId: string, reason: AnalysisNotDoneReason, details: object, at: Date): Promise<void> =>
  recordEvent(q, callId, "analysis_not_done", { reason, ...details }, at);

/** Reads the JSON text returned by the brain, as `readClassifyText` does for engines. */
function readBrainText(text: string, analyze: boolean): { guess: OutcomeGuess; analysis?: AnalysisGuess } | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (analyze) return readAnalysisGuess(raw);
  const guess = readOutcomeGuess(raw);
  return guess ? { guess } : null;
}

/**
 * Cost of a brain request. Measure it only when price and usage are known. With no `usage` or with
 * `usage` missing `inputTokens` , the cost is unknown. Examples are unpriced DeepSeek, tiered Haiku
 * 5.5, and Anthropic cache writes. An HTTP error other than 200 did not incur a charge and has a
 * measured zero cost.
 */
function brainCost(result: { ok: boolean; status?: number | null; usage: Usage }, price: BrainPrice | undefined): { costMicrocents: number; costMeasured: boolean } {
  const charged = result.ok || result.status === 200 || result.status === null;
  const costMeasured = !charged || (price !== undefined && typeof result.usage.inputTokens === "number");
  return { costMicrocents: costMeasured && price !== undefined ? estimateCostMicrocents(price, result.usage) : 0, costMeasured };
}

/**
 * Diz o que aconteceu na ligação — o desfecho comercial, não o relato técnico — e, com a análise
 * ligada, como foi o atendimento: a nota pela régua, a temperatura e as objeções.
 *
 * Desligado de fábrica: só roda com `calls.outcome_enabled` ou `calls.analysis_enabled` ligado pelo
 * dono, porque cada ligação lida é uma chamada paga ao provedor, com a transcrição em texto. Com a
 * análise ligada, o pedido é o completo, e o desfecho é gravado junto: veio na mesma resposta, já
 * pago. Só com o desfecho ligado, o pedido é exatamente o de antes da análise. Nunca são duas
 * chamadas pagas para a mesma ligação (desenho `docs/specs/2026-11-13-analise-da-ligacao.md`).
 *
 * A leitura é do **motor do agente**: quem fala é quem lê, e a chave já está guardada. Sem motor
 * que classifique ou sem chave, o desfecho não é gravado e a próxima execução, quando a chave
 * existir, classifica. A análise que não dá para pedir vira `analysis_not_done` com o motivo.
 *
 * O destino da classificação não é fixo: `engine.<id>.classify_target` leva o pedido a um
 * provedor compatível com OpenAI (DeepSeek, Qwen, OpenRouter, Groq), com a chave própria desse
 * endpoint, nunca a do motor, e pela guarda de rede dos conectores. Endpoint sem a chave dele, ou
 * que não passa na guarda, não recebe nada, e a linha do tempo diz por quê. Sem endpoint, o pedido
 * é o de sempre, no endereço oficial do motor, com a chave do motor.
 *
 * O custo segue o caminho do custo da voz: uma linha no extrato (`usage_ledger`) e a soma em
 * `calls.cost_cents`, uma vez por chamada ao provedor. A linha guarda o micro-centavo
 * (`cost_microcents`), porque ler uma ligação custa cerca de 0,03 centavo e o centavo inteiro por
 * leitura seria trinta vezes o valor de tabela; `calls.cost_cents` é o extrato somado e arredondado
 * uma vez só. Com endpoint e modelo configurados, o preço do modelo não é conhecido pelo projeto: o
 * consumo vai ao extrato e o custo fica zero, em vez de um número errado. Sem endpoint, quem cobra é
 * o provedor do motor e só o modelo de tabela é pedido — modelo fora dela que esteja gravado cai no
 * de tabela, porque cobrar sem medir não é custo, é dívida escondida. Ligação que já atingiu o teto
 * do agente não é lida — o teto continua sendo comparado com o mesmo `calls.cost_cents`, na mesma
 * unidade de antes. Falha do provedor e teto
 * atingido viram `outcome_not_classified` (desfecho pedido) e `analysis_not_done` (análise pedida)
 * na linha do tempo, cada um com o motivo.
 *
 * Cada agente pode ter a escolha dele (`agents.analysis_brain`, desenho da R4 fatia 5): nula segue a
 * da organização; `{ kind: "engine" }` é o motor do agente; `{ kind: "brain" }`, um cérebro e um
 * modelo. A do agente vale sozinha: falhando, não cai na da organização nem no motor.
 *
 * Com `calls.analysis_brain` gravado (`{ brain, model }`), quem lê é o cérebro escolhido, para o
 * desfecho e para a análise, na frente do motor e do `classify_target`, com a chave do cérebro e o
 * preço da lista guardada dele. Sem fallback para o motor: cérebro indisponível ou sem chave não lê,
 * e a linha do tempo diz por quê. Modelo sem preço só lê ligação de agente com teto, e a linha do
 * extrato fica `cost_measured = false` (desenho `docs/specs/2026-11-16-catalogo-de-cerebros.md`, 3.5).
 *
 * Roda depois de `summarize_call`, que é quem enfileira. A chamada ao provedor acontece fora da
 * transação (leva até trinta segundos) e não lança: falha não devolve a tarefa à fila para pagar de novo.
 */
const classify: Routine = {
  kind: "classify_call_outcome",
  async run(task, deps) {
    if (!task.callId) throw new Error("classify_call_outcome needs a task with callId");
    const callId = task.callId;
    const engines = await loadEngines();

    const pendente = await withOrg(deps.db, task.organizationId, async (q): Promise<Pendente | null> => {
      // Both are off by default. Check again because the task may have been queued before a setting
      // was turned off.
      const settings = await q.many<{ key: string; value: unknown }>("select key, value from settings where key = any($1)", [[OUTCOME_SETTING, ANALYSIS_SETTING]]);
      const outcomeOn = outcomeEnabledOf(settings.find((row) => row.key === OUTCOME_SETTING)?.value);
      const analysisOn = analysisEnabledOf(settings.find((row) => row.key === ANALYSIS_SETTING)?.value);
      if (!outcomeOn && !analysisOn) return null;

      const call = await q.one<{ agent_id: string | null; outcome: CallOutcome | null; analyzed: boolean; cost_cents: number }>(
        "select agent_id, outcome, analyzed_at is not null or analysis is not null as analyzed, cost_cents from calls where id = $1",
        [callId],
      );
      if (!call) throw new Error(`Call ${callId} not found in this organization`);
      // The call has already been read. Another provider request would charge for the same result.
      const outcome = outcomeOn && call.outcome === null;
      let analysis = analysisOn && !call.analyzed;
      if ((!outcome && !analysis) || call.agent_id === null) return null;

      // `follows_org` comes from the database. A manually stored JSON `null` arrives as `null` and
      // is a malformed selection. It does not mean inherit from the organization.
      const agent = await q.one<{ engine: string; cost_ceiling_cents: number; analysis_brain: unknown; follows_org: boolean }>(
        "select engine, cost_ceiling_cents, analysis_brain, analysis_brain is null as follows_org from agents where id = $1",
        [call.agent_id],
      );
      if (!agent) return null;
      const now = deps.clock.now();

      const events = await q.many<{ kind: string; text: string | null; name: string | null }>(
        `select kind, payload->>'text' as text, payload->>'name' as name from call_events
          where call_id = $1 and kind in ('transcript_user', 'transcript_agent', 'tool_called') order by id`,
        [callId],
      );
      const turns = events.flatMap((event): TranscriptTurn[] =>
        event.kind !== "tool_called" && event.text ? [{ speaker: event.kind === "transcript_user" ? "user" : "agent", text: event.text }] : [],
      );
      const falas = turns.map((turn) => `${turn.speaker === "user" ? "Cliente" : "Agente"}: ${turn.text}`);
      const toolNames = [...new Set(events.flatMap((event) => (event.kind === "tool_called" && event.name ? [event.name] : [])))];
      // Without any speech there is nothing to analyze. Skip the request that would return unknown.
      if (falas.length === 0) {
        if (analysis) await notAnalyzed(q, callId, "no_speech", { engine: agent.engine }, now);
        return null;
      }

      // Apply the organization's monthly cap through `spendCapReached` , the same check as call
      // entry. At the cap, skip both providers and record the reason in the timeline.
      const cap = await spendCapReached(q, now);
      if (cap.reached) {
        const details = { engine: agent.engine, capCents: cap.capCents };
        if (outcome) await recordEvent(q, callId, "outcome_not_classified", { reason: SPEND_CAP_REACHED, ...details }, now);
        if (analysis) await notAnalyzed(q, callId, SPEND_CAP_REACHED, details, now);
        return null;
      }

      // The selected brain takes priority over the engine and `classify_target` for both features,
      // which share one paid request. Resolve it once using the agent setting
      // (`agents.analysis_brain`) and then, if null, the organization setting
      // (`calls.analysis_brain`). An unavailable brain leaves the call unread and records why.
      // Falling back would charge a provider the owner did not select. An agent with
      // `{ kind: "engine" }` uses the engine even if the organization selected a brain. Without a
      // selection the existing engine behavior applies.
      let escolha: { choiceFrom: "agent" | "organization"; value: unknown } | null = null;
      if (!agent.follows_org) {
        const doAgente = agentAnalysisBrain.safeParse(agent.analysis_brain).data;
        // A malformed selection from a manual edit is treated as an unavailable brain. There is no
        // fallback to organization or engine.
        if (doAgente?.kind !== "engine") escolha = { choiceFrom: "agent", value: doAgente ?? null };
      } else {
        const daOrganizacao = await q.one<{ value: unknown }>("select value from settings where key = $1", [ANALYSIS_BRAIN_SETTING]);
        if (daOrganizacao) escolha = { choiceFrom: "organization", value: daOrganizacao.value };
      }
      if (escolha) {
        const choice = analysisBrainChoice.safeParse(escolha.value).data;
        const details = { brain: choice?.brain ?? null, model: choice?.model ?? null, choiceFrom: escolha.choiceFrom };
        const refuse = async (reason: BrainRefusal | "cost_ceiling", extra: object = {}): Promise<null> => {
          if (outcome) await recordEvent(q, callId, "outcome_not_classified", { reason, ...details, ...extra }, now);
          if (analysis) await notAnalyzed(q, callId, reason, { ...details, ...extra }, now);
          return null;
        };
        if (agent.cost_ceiling_cents > 0 && call.cost_cents >= agent.cost_ceiling_cents) return refuse("cost_ceiling", { costCents: call.cost_cents, ceilingCents: agent.cost_ceiling_cents });
        const brain = choice ? (await loadBrains()).get(choice.brain) : undefined;
        const lista = brain ? await q.one<{ value: unknown }>("select value from settings where key = $1", [brainModelsSetting(brain.id)]) : null;
        const listed = choice ? storedBrainModels.safeParse(lista?.value).data?.models.find((model) => model.id === choice.model) : undefined;
        if (!brain || !choice || !listed) return refuse("brain_unavailable");
        const chave = await q.one<{ value: unknown }>("select value from settings where key = $1", [brainKeySetting(brain.id)]);
        if (typeof chave?.value !== "string") return refuse("brain_no_key");
        // An unknown price leaves spending unmeasured. Use the model only for agents with a ceiling
        // (default A of request 1).
        if (listed.price === undefined && agent.cost_ceiling_cents <= 0) return refuse("brain_unmeasured_without_ceiling");
        return {
          engineId: agent.engine,
          cerebro: { brain, model: choice.model, choiceFrom: escolha.choiceFrom, ...(listed.price !== undefined && { price: listed.price }) },
          stored: chave.value,
          target: {},
          outcome,
          analysis,
          turns,
          transcript: analysis ? falas.join("\n") : falas.join("\n").slice(-TRANSCRIPT_LIMIT),
          tools: toolNames,
        };
      }

      // The simulated engine does not read call transcripts or offer analysis. Its outcome path
      // remains available.
      const engine = engines.get(agent.engine);
      if (analysis && !(engine?.classifyOutcome && engine.analyzes)) {
        await notAnalyzed(q, callId, "engine_cannot_analyze", { engine: agent.engine }, now);
        analysis = false;
        if (!outcome) return null;
      }

      // The owner can configure a classification target only for an engine that declares support.
      // Use the endpoint key if configured, or the engine key otherwise. The dashboard validates on
      // save. Revalidate on read because a manual database edit could target an internal address.
      const alvo = engine?.classifyTarget
        ? await q.one<{ value: unknown }>("select value from settings where key = $1", [engineClassifyTargetSetting(agent.engine)])
        : null;
      const destino = classifyDestinationOf(alvo?.value);
      if (!destino.ok) {
        const details = { engine: agent.engine };
        if (outcome) await recordEvent(q, callId, "outcome_not_classified", { reason: destino.reason, ...details }, now);
        if (analysis) await notAnalyzed(q, callId, destino.reason, details, now);
        return null;
      }
      const chave = destino.endpointKey !== undefined ? { value: destino.endpointKey } : await q.one<{ value: unknown }>("select value from settings where key = $1", [engineKeySetting(agent.engine)]);
      if (typeof chave?.value !== "string") {
        if (analysis) await notAnalyzed(q, callId, "no_key", { engine: agent.engine }, now);
        return null;
      }
      const target = destino.target;

      // Uses the same ceiling as voice. Zero means no ceiling. Once the call reaches the ceiling,
      // stop spending on it. shortcut: checks only spend already incurred, so the request can
      // overshoot by its own cost in cents. To estimate beforehand, cap output tokens.
      if (agent.cost_ceiling_cents > 0 && call.cost_cents >= agent.cost_ceiling_cents) {
        const ceiling = { engine: agent.engine, costCents: call.cost_cents, ceilingCents: agent.cost_ceiling_cents };
        if (outcome) await recordEvent(q, callId, "outcome_not_classified", { reason: "cost_ceiling", ...ceiling }, now);
        if (analysis) await notAnalyzed(q, callId, "cost_ceiling", ceiling, now);
        return null;
      }

      return {
        engineId: agent.engine,
        // Decrypt outside the database so plaintext exists only in process memory.
        stored: chave.value,
        target,
        outcome,
        analysis,
        turns,
        // The full request includes the transcript and the engine applies its own length limit. An
        // outcome-only request includes the end as before.
        transcript: analysis ? falas.join("\n") : falas.join("\n").slice(-TRANSCRIPT_LIMIT),
        tools: toolNames,
      };
    });
    if (!pendente) return;

    let result: ClassifyResult;
    let guarded: ReturnType<typeof guardedFetch> | undefined;
    // Extra ledger and event fields for the brain path only.
    let porCerebro: { brain: string; costMeasured: boolean; choiceFrom: "agent" | "organization" } | undefined;
    if (pendente.cerebro) {
      const { brain, model, price, choiceFrom } = pendente.cerebro;
      const input = { transcript: pendente.transcript, tools: pendente.tools };
      // The request and schemas are the same as for the engine. The brain provides only the
      // transport.
      const answer = await brain.completeJson(
        decryptSecret(pendente.stored, deps.secretKey),
        {
          model,
          prompt: pendente.analysis ? analysisPrompt(input) : outcomePrompt(input),
          schema: pendente.analysis
            ? { name: "analise", strict: ANALYSIS_SCHEMA, google: ANALYSIS_SCHEMA_GOOGLE }
            : { name: "desfecho", strict: OUTCOME_GUESS_SCHEMA, google: OUTCOME_GUESS_SCHEMA_GOOGLE },
          timeoutMs: pendente.analysis ? ANALYSIS_TIMEOUT_MS : OUTCOME_TIMEOUT_MS,
        },
        { fetch: deps.fetch },
      );
      const reading = answer.ok ? readBrainText(answer.text, pendente.analysis) : null;
      const cost = brainCost(answer, price);
      porCerebro = { brain: brain.id, costMeasured: cost.costMeasured, choiceFrom };
      const common = { model: answer.model, usage: answer.usage, costMicrocents: cost.costMicrocents, costCents: Math.round(cost.costMicrocents / MICROCENTS_PER_CENT) };
      result = !answer.ok
        ? { ...common, ok: false, failure: answer.failure, status: answer.status }
        : reading === null
          ? { ...common, ok: false, failure: "unexpected_response", status: 200 }
          : { ...common, ok: true, ...reading };
    } else {
      const engine = engines.get(pendente.engineId);
      if (!engine?.classifyOutcome) return;

      // Send configured endpoint requests through the network guard and keep the standard route for
      // the engine's official endpoint.
      guarded = pendente.target.baseUrl !== undefined ? guardedFetch(deps, pendente.analysis ? ANALYSIS_TIMEOUT_MS : OUTCOME_TIMEOUT_MS) : undefined;
      result = await engine.classifyOutcome(
        decryptSecret(pendente.stored, deps.secretKey),
        { transcript: pendente.transcript, tools: pendente.tools, ...(pendente.analysis ? { analyze: true } : {}) },
        { fetch: guarded?.fetch ?? deps.fetch, ...pendente.target },
      );
    }

    const now = deps.clock.now();
    await withOrg(deps.db, task.organizationId, async (q) => {
      const { usage, costMicrocents } = result;
      // The ledger rounds this read's microcent amount for the whole-cent field. 0,034 cents
      // displays as 0 and 8,1 as 8. The ledger retains the exact amount.
      const costCents = Math.round(costMicrocents / MICROCENTS_PER_CENT);
      const inputTokens = (usage.inputTokens ?? 0) + (usage.textInputTokens ?? 0) + (usage.cachedInputTokens ?? 0);
      const outputTokens = (usage.outputTokens ?? 0) + (usage.textOutputTokens ?? 0);
      // Record the charge in the ledger and call cost as for voice. Charge once because the outcome
      // and analysis share the response. The ledger stores microcents, which can represent an
      // analysis costing 0,03 cents. Its `cost_cents` value is rounded for display. Sum the ledger
      // and round just once for the call total, since charging one cent per read could be thirty
      // times the list price. For a brain, record the model billed and whether the cost was
      // measured. Write an unmeasured ledger entry even without token usage so it does not display
      // as free.
      if (porCerebro && (inputTokens > 0 || outputTokens > 0 || costMicrocents > 0 || !porCerebro.costMeasured)) {
        await q.exec(
          "insert into usage_ledger (organization_id, call_id, engine, model, cost_measured, input_tokens, output_tokens, cost_cents, cost_microcents, at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
          [q.organizationId, callId, `brain:${porCerebro.brain}`, result.model, porCerebro.costMeasured, inputTokens, outputTokens, costCents, costMicrocents, now],
        );
        await q.exec(
          "update calls set cost_cents = round((select coalesce(sum(cost_microcents), 0) from usage_ledger where call_id = $1)::numeric / 1000000) where id = $1",
          [callId],
        );
      } else if (!porCerebro && (inputTokens > 0 || outputTokens > 0 || costMicrocents > 0)) {
        await q.exec(
          "insert into usage_ledger (organization_id, call_id, engine, input_tokens, output_tokens, cost_cents, cost_microcents, at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
          [q.organizationId, callId, pendente.engineId, inputTokens, outputTokens, Math.round(costCents), costMicrocents, now],
        );
        await q.exec(
          "update calls set cost_cents = round((select coalesce(sum(cost_microcents), 0) from usage_ledger where call_id = $1)::numeric / 1000000) where id = $1",
          [callId],
        );
      }

      // Include only the known reason code and status, without the provider key or body. When both
      // features are on, each gets its own event explaining what did not run.
      const failed = async (reason: ClassifyFailure | ClassifyDestinationRefusal, status: number | null): Promise<void> => {
        // `endpoint` tells the dashboard that the failed request used the configured endpoint key.
        const details = porCerebro
          ? { brain: porCerebro.brain, model: result.model, status, costCents, costMeasured: porCerebro.costMeasured, choiceFrom: porCerebro.choiceFrom }
          : { engine: pendente.engineId, model: result.model, status, costCents, ...(pendente.target.baseUrl !== undefined && { endpoint: true }) };
        if (pendente.outcome) await recordEvent(q, callId, "outcome_not_classified", { reason, ...details }, now);
        if (pendente.analysis) await notAnalyzed(q, callId, reason, details, now);
      };
      if (!result.ok) return failed(guarded?.refused() ? "endpoint_refused" : result.failure, result.status);

      // Check the analysis against the speech and the storage schema before writing anything. A
      // malformed analysis could break retention purges for the organization. Because it shares the
      // outcome response, store neither result.
      let analysis = null;
      if (pendente.analysis) {
        if (!result.analysis) return failed("unexpected_response", 200);
        const checked = callAnalysisSchema.safeParse(verifyAgainstTranscript({ rubricVersion: RUBRIC_VERSION, model: result.model, ...result.analysis }, pendente.turns));
        if (!checked.success) return failed("unexpected_response", 200);
        analysis = checked.data;
      }

      const decidido = settleOutcome(result.guess);
      // If the data subject requested erasure while the provider was responding, keep the outcome
      // and discard the quote. The `update` locks the row and reads `erased_at` again after the
      // erasure commits.
      await q.exec(
        "update calls set outcome = $2, outcome_confidence = $3, outcome_evidence = case when erased_at is null then $4 end, outcome_classified_at = $5 where id = $1 and outcome is null",
        [callId, decidido.outcome, decidido.confidence, decidido.evidence, now],
      );
      if (!analysis) return;

      // Compute the score from the rubric. For a call erased at the data subject's request, keep
      // the score (the sum of statuses) and drop the transcript text. There would be no source for
      // a later purged version. Use the same `update` and reread of `erased_at` as for the outcome.
      const score = scoreOf(analysis.criteria);
      const written = await q.exec(
        "update calls set analysis = case when erased_at is null then $2::jsonb end, analysis_score = $3, analyzed_at = $4 where id = $1 and analysis is null and analyzed_at is null",
        [callId, storableJsonText(analysis), score, now],
      );
      if (written === 0) return;
      await recordEvent(
        q,
        callId,
        "call_analyzed",
        {
          score,
          rubricVersion: analysis.rubricVersion,
          model: result.model,
          costCents,
          droppedObjections: analysis.droppedObjections,
          ...(porCerebro && { brain: porCerebro.brain, costMeasured: porCerebro.costMeasured, choiceFrom: porCerebro.choiceFrom }),
        },
        now,
      );
    });
  },
};

/**
 * The report is sent after the analysis stage, whether it ran, was skipped, or hit the cap. This
 * ends work on the call. Queue it only when a webhook requests it.
 */
const routine: Routine = {
  kind: classify.kind,
  async run(task, deps) {
    await classify.run(task, deps);
    const callId = task.callId as string;
    await withOrg(deps.db, task.organizationId, (q) => enqueueCallReports(q, callId, deps.clock.now()));
  },
};

export default routine;
