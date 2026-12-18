<a name="análise-da-ligação-no-fim-nota-com-régua-temperatura-e-objeções"></a>

# Post-call analysis with a scoring rubric, caller temperature, and objections

- **Status.** The three parts shipped on `main` in #149, #181, and #194. PR #354 (R4, part 4a)
  later added support for running analysis on the selected reasoning model. This design predates
  that implementation.
- **Date.** 2026-11-13.
- **Request.** In roadmap item R1, the owner wanted an AI analyst to "traga uma análise completa"
  after each call. Live analysis is R6 and delivery to ARCANEX CRM is R7.
- **Measured revision.** `origin/main` at `92d76be`. The author checked all existing function,
  table, key, and event names at that revision. Proposed additions carry a **new** label.

<a name="1-problema"></a>

## 1. Problem

At the measured revision, two jobs can process a completed call.

- `summarize_call` writes an extractive summary to `calls.summary` without using a paid provider.
- `classify_call_outcome` records the sales outcome in `calls.outcome` with confidence and a
  supporting quote. `calls.outcome_enabled` defaults to off. Cost is recorded in `usage_ledger`
  and `calls.cost_cents` and counts toward the agent's cap.

Operators also need to know how the conversation went. They need enough detail to judge the agent's
handling of the call, identify when the caller lost interest, and see objections and next steps.

<a name="2-a-decisão-de-forma-uma-chamada-paga-só"></a>

## 2. One paid request per call

Extend the existing paid provider request.

- The transcript, provider, key, cap, and cost accounting stay on the existing path. A separate
  routine would submit the same transcript twice and pay for both inputs. The design calls that
  failure "duas chamadas pagas quando uma bastava".
- Keep `classify_call_outcome` in the same file with the same `kind`. A rename would orphan
  queued tasks on installations that upgrade.
- The new `calls.analysis_enabled` setting defaults to off and is controlled in the dashboard.
  When on, the provider request asks for both outcome and analysis. Save the outcome even if
  `calls.outcome_enabled` is off, because it comes from the same paid response. The setting
  explains this behavior.
- When only `calls.outcome_enabled` is on, keep the same short request and existing cost.

There are two request formats: outcome only and outcome with analysis.

<a name="3-contrato"></a>

## 3. Contract

<a name="31-banco-fatia-1"></a>

### 3.1 Database (part 1)

Use a new forward-only migration, `db/migrations/<carimbo>_a_analise_da_ligacao.sql`. Leave the
new columns without defaults and preserve all existing rows. `null` means unanalysed.

```sql
alter table calls
  add column analysis jsonb,
  add column analysis_score smallint check (analysis_score is null or (analysis_score between 0 and 10)),
  add column analyzed_at timestamptz;
```

- Store `analysis_score` outside the `jsonb` because call lists display and sort by it.
- Store the shape from section 3.2 in `analysis`, using zod validation on reads and writes.
- Leave `null` when analysis is disabled, there is no speech or key, the cap was reached, or the
  provider failed. Record the reason in the timeline under section 3.5.

<a name="32-a-forma-guardada-fatia-1-packagescoresrcanalysists-novo"></a>

### 3.2 Stored form (part 1, new `packages/core/src/analysis.ts`)

Keep the type in `packages/core` so `purgeTranscripts` in `core`, the dashboard, and eventually
R7 can read it without importing the voice engine.

```ts
type Temperature = "cold" | "warm" | "hot" | "unknown";   // frio, morno, quente, sem fala do cliente nesse trecho
type CriterionStatus = "met" | "partial" | "missed";

interface CallAnalysis {
  rubricVersion: 1;
  model: string;                          // o modelo de texto que leu, como em `ClassifyResult.model`
  criteria: { id: RubricCriterionId; status: CriterionStatus; evidence: string }[];  // um por critério da régua, na ordem dela
  temperature: { start: Temperature; middle: Temperature; end: Temperature };
  objections: { objection: string; quote: string; response: string; handled: "addressed" | "partial" | "ignored" }[];
  strengths: string[];                    // até 3, até 200 caracteres cada
  weaknesses: string[];                   // até 3, até 200 caracteres cada
  nextStep: string;                       // até 280 caracteres; vazio quando a conversa não pede nada
  droppedObjections: number;              // objeções que o provedor deu e a checagem da seção 3.4 recusou
}

interface PurgedCallAnalysis {            // o que sobra depois do prazo de guarda (seção 3.6)
  rubricVersion: 1;
  model: string;
  criteria: { id: RubricCriterionId; status: CriterionStatus }[];
  temperature: { start: Temperature; middle: Temperature; end: Temperature };
  objectionCount: number;
  purged: true;
}
```

The zod schema accepts both forms as a discriminated union on `purged`. Export the schema and type
so they are available to the end-of-call notice and R7 webhook. This part adds no delivery.

<a name="33-a-régua-fatia-1-no-mesmo-arquivo"></a>

### 3.3 Scoring rubric (part 1, same file)

For each criterion, the model decides whether the agent met, partially met, or missed it, and
provides a quote for the decision. The code awards 2 points for `met`, 1 for `partial`, and 0 for
`missed`. The five criteria add up to a score from 0 to 10. The dashboard shows the full rubric.

| `id` | What earns 2 points | What loses points |
|---|---|---|
| `opening` | Introduced itself and understood the reason for the call | Did not say who it was or continued without understanding what the caller wanted |
| `discovery` | Asked questions before offering or answering and confirmed what it understood | Answered without enough information or pushed an offer without asking |
| `objections` | Addressed each objection with information, without pressure. No objections counts as met. | Ignored the objection, pressed on without answering, or pressured the caller |
| `accuracy` | Stated what it knew, used available tools, and acknowledged what it could not verify | Invented information, made an unsupported promise, or skipped an available tool |
| `closing` | Agreed on a clear next step with the caller | Ended without agreement or left the caller unsure what would happen next |

- Export `RUBRIC` as a constant with `id` and `points` (2). The earning and deduction copy
  for each `id` lives in the three UI dictionaries.
- `scoreOf(criteria)` is pure, unit-tested, and the only source of `analysis_score`.
- `rubricVersion` identifies the rubric used and lets the UI show it. Scores from different
  versions cannot be compared directly.
- This is a general customer service rubric. Operator-configurable rubrics are out of scope under
  section 6. The rubric above is the default in the decision request in section 7.

<a name="34-o-pedido-ao-provedor-e-a-checagem-da-resposta-fatia-2"></a>

### 3.4 Provider request and response validation (part 2)

In `packages/voice-engine`:

- Add `analyze?: boolean` to `ClassifyInput`. Keep `classifyOutcome` so the change does not
  require edits to all three engine method names and the routine. When `analyze` is true, Gemini
  and OpenAI request the full form. Otherwise the request matches the existing one byte for byte,
  with a test to prove it.
- The new `analysisPrompt(input)` in `src/analysis.ts` adds the rubric and model instructions to the
  outcome prompt. Use only what was said. Copy caller words verbatim into `quote`. Use `unknown`
  temperature when the segment has no caller speech and an empty list when there are no objections.
- The response schema has two variants. OpenAI uses `strict` with `additionalProperties: false`
  at every level and every field in `required`. Google omits `additionalProperties`. Parse with
  zod in `readAnalysisGuess`. An invalid shape yields `unexpected_response`, as before. A failed
  response does not write an outcome because both values come from the same response.
- Add `analysis?: AnalysisGuess` to successful `ClassifyResult` (`ok: true`). It has passed shape
  validation but still needs to be checked against the transcript.
- The simulated engine returns no analysis because it does not read the conversation. Its outcome
  is `unknown` for the same reason.
- Increase `timeoutMs` for the full request from 10 to 30 seconds to allow for the larger response.
  Actual response times from the two providers were unmeasured.
- The full request sends up to 24,000 transcript characters, versus the last 6,000 for outcome
  only. Above 24,000, it sends the first 8,000 and last 16,000, separated by `[… falas omitidas …]`.
  Temperature in the middle tends to come back as `unknown`. A `ponytail:` comment records this
  cost limit.

**Transcript evidence.** The failure case is "objeção que não está na transcrição".
Before storing analysis, check each `objections[].quote` for a substring match in the transmitted
caller speech. Compare after lowercasing, stripping accents and punctuation, and collapsing spaces.
Discard objections without a matching quote and count them in `droppedObjections`. Apply the same
check to `criteria[].evidence`. Clear unsupported evidence to `""` and keep the criterion status.
`verifyAgainstTranscript` in `packages/core/src/analysis.ts` is pure and has tests for a literal
match, a match with different accents or punctuation, and an invented quote.

<a name="35-a-rotina-e-a-linha-do-tempo-fatia-2"></a>

### 3.5 Routine and timeline (part 2)

`classify_call_outcome`:

1. Reads both settings and exits without cost if both are off.
2. Exits without cost when the requested outcome and analysis have both been written. This
   preserves the existing protection against repeat charges on reprocessing.
3. When analysis is requested but cannot run, records the new `analysis_not_done` event and exits.
   The `reason` is `no_speech` for no speech, `no_key` for no agent engine key,
   `engine_cannot_analyze` for an unsupported engine such as the simulated one, or `cost_ceiling`
   with `costCents` and `ceilingCents` under the existing calculation. Outcome-only behavior
   stays the same in these cases.
4. Makes one provider request, and records cost once in `usage_ledger` and `calls.cost_cents`.
5. On provider failure, records `analysis_not_done` if analysis was requested, with a `reason`
   from `ClassifyFailure` and `engine`, `model`, `status`, and `costCents`. It omits the key
   and response body. If the outcome was requested, it also records the existing
   `outcome_not_classified`. Each event corresponds to a setting the operator can enable independently.
6. On success, settles the outcome with `settleOutcome` only if still `null`, checks the analysis
   as in section 3.4, and computes the score with `scoreOf`. It writes `analysis`,
   `analysis_score`, and `analyzed_at` with `where analysis is null` and records the new
   `call_analyzed` event with `score`, `rubricVersion`, `model`, `costCents`, and
   `droppedObjections`.

`summarize_call` queues the routine if either setting is on.

Add both new types to `CALL_EVENT_KINDS` and add timeline messages in all three dictionaries.
The original pt-BR examples are "Ligação analisada: nota 7 de 10" and "Ligação não analisada:
<motivo legível>". The `cost_ceiling` explanation is "o teto de custo do agente já tinha sido atingido".

R7 can use `call_analyzed` as the point at which a valid analysis is available for delivery to
ARCANEX CRM. This work queues no delivery. The WhatsApp end-of-call notice (`notifyOwner` in
`summarize_call`) still uses the fixed transcript-free `OWNER_NOTICE_BODY` and goes out before
analysis exists. R7 decides if and how to send analysis in that notice.

<a name="36-prazo-de-guarda-e-apagamento-fatia-1"></a>

### 3.6 Retention and deletion (part 1)

Analysis follows transcript retention. Quotes are the caller's words, and objections, strengths,
weaknesses, and next steps derive from those words.

- In `packages/core/src/events.ts`, `purgeTranscripts` already deletes `outcome_evidence`.
  In the same step, replace `calls.analysis` for calls started before the cutoff with
  `PurgedCallAnalysis`. Keep the rubric, criterion status, temperature enum, and objection count.
  Remove every text field. Retain `analysis_score` because it is the sum of the retained statuses.
- Skip entries already purged (`not (analysis ? 'purged')`). A second run leaves them unchanged.
- The dashboard deletion request in Settings → Privacy saves a retention period.
  `privacy/retention` queues `purge_transcripts` immediately and `purgeTranscripts` also handles
  analysis. The dashboard has no single-call deletion and this feature adds none.
- `privacy/export` exports `analysis` and `analysisScore` with each call for the supplied phone
  number so the person receives the complete stored record.
- A database test shows that calls older than the cutoff retain the purged form with no text,
  newer calls stay intact, and adjacent organizations are unaffected.

<a name="37-tela-fatia-3"></a>

### 3.7 Dashboard (part 3)

- **Settings.** Put the "Analisar cada ligação no fim" toggle beside outcome, following
  `OutcomeSetting`. Register it in `apps/panel/src/server/settings.ts` with `fallback: false`.
  Explain that each analysis sends the transcript in one paid request using the agent's provider,
  returns the outcome, and counts toward the agent's spending cap.
- **Call details.** Below the outcome, the "Análise" section shows the score and full rubric.
  Each criterion shows points out of 2, the matching earning or deduction text, and quoted
  evidence. The section includes temperature on a three-step scale, objections and responses with
  quotes, strengths, weaknesses, and the next step. Purged analysis retains the rubric and
  temperature and displays "o texto saiu com o prazo de guarda". A call with analysis enabled
  but absent shows the last `analysis_not_done` reason.
- **Timeline.** Use the messages from section 3.5.
- **Call list.** Display `7/10` in the "Nota" column, or a dash when analysis is absent.
  Add `analysis_score as "analysisScore"` to `CALL_COLUMNS` and `analysis` to the detail API.
- Put copy in the `pt-BR`, `en`, and `es` dictionaries and colors in existing tokens.

<a name="4-fatias"></a>

## 4. Implementation parts

Each part is a draft PR against `main`, with a fragment in `.changes/` and a diff small enough
to review in one sitting. They merge in order.

| Part | Changes | Evidence |
|---|---|---|
| **1. Contract and retention** | Migration, `packages/core/src/analysis.ts` (stored form, `RUBRIC`, `scoreOf`, `verifyAgainstTranscript`), `call_analyzed` and `analysis_not_done` in `CALL_EVENT_KINDS`, extended `purgeTranscripts`, export by phone, updated contracts in the foundation plan | Scoring and transcript-check unit tests, purge and isolation database tests, `pnpm verify`, `pnpm test:db` |
| **2. Provider request and routine** | `analyze` in `ClassifyInput`, analysis prompt and schemas, Gemini and OpenAI, routine and `summarize_call`, routine reads `calls.analysis_enabled` | Mocked `fetch` for both engines (unchanged outcome-only request, full request, and invalid response shape). Database tests for disabled analysis, no speech, no key, cap reached, provider failure, success, reprocessing without extra charge, and an invented objection discarded. |
| **3. Dashboard** | Toggle, call detail section, timeline, list column, and dictionaries | Dashboard test in the existing suite and section 5 manual evidence recorded in the PR |

Part 1 lands without a producer so retention takes effect before the first analysis text is written.

<a name="5-critério-de-aceite"></a>

## 5. Acceptance

**Operator workflow**

- On the dashboard, enable "Analisar cada ligação no fim" for a Gemini or OpenAI agent with a
  saved key. Place a simulated call from the dashboard. The details show the score, full rubric,
  temperature, objections with quotes, strengths, weaknesses, and the next step. The timeline
  says "Ligação analisada: nota N de 10", and the list shows the score. The call uses the
  simulated voice engine. Analysis uses the agent's engine and key, as outcome does.
- If the provider rejects the key or is unavailable, the timeline announces "Ligação não analisada"
  with the reason.
- When the agent reaches its cost cap, the timeline and details report that analysis was skipped
  because of the cap. No additional cost is incurred.
- Disabled analysis is the default on upgrade. It sends no requests, adds no cost, and leaves
  the new columns empty.
- After the retention cutoff, analysis keeps the score, rubric, and temperature and removes all text.
- `pnpm verify` and `pnpm test:db` pass in every part.

**Failure conditions**

- The score differs from the sum shown in the rubric, or the dashboard omits the rubric.
- An objection appears with a quote absent from the transcript.
- A call triggers two paid requests, or the outcome-only request becomes more expensive.
- Analysis text remains after retention expires or appears in the WhatsApp notice.
- Provider failures or spending caps go unreported in the timeline.

The `AGENTS.md` "O que o CI não vê" list applies. The routine receives work from `summarize_call`
and supplies the dashboard, export, and R7 integration point. Meter costs and enforce the cap, report
errors, and let operators enable the feature in the dashboard. Existing operators take no action
because the columns start at `null` and the setting defaults to off.

<a name="6-fora-do-escopo"></a>

## 6. Out of scope

- Live call analysis (R6).
- Selecting another model for analysis (R4). The design uses each engine's `OUTCOME_MODEL`.
- Delivery to ARCANEX CRM or a webhook (R7). This design stores and validates the analysis and
  records `call_analyzed`.
- Operator-configurable rubrics, criteria by industry, and individual criterion weights.
- Analyzing older calls or reanalyzing a call.
- Deleting a single analysis from the dashboard.
- An output-token cap before the request. The outcome routine's `ponytail:` cost limitation
  still applies and is greater for the full request.

<a name="7-pedido-de-decisão"></a>

## 7. Decision request

DESA-9 records the decision for the Lead's daily batch. Part 1 proceeds with the default while
the decision is pending.

- **Scoring rubric (section 3.3).** Five general customer service criteria worth 2 points each.
  Follow section 3.3 version 1 if there is no response.

<a name="8-não-medido"></a>

## 8. Unverified items

> These items were unmeasured when the design was written. Individual PRs list gaps from their
> own implementation parts.

- Compatibility of Gemini's `responseSchema` with nested object arrays and of OpenAI's `strict`
  mode with the full schema. Part 2 should check both providers' documentation and cite the dated
  source in the engine comment, as the outcome implementation does.
- The actual cost and duration of analyzing a typical call with `gemini-3.5-flash-lite` or
  `gpt-5-nano`. The outcome author checked the prices in code on 2026-11-13. This design did not
  verify them again.
- Whether `gpt-5-nano` reasoning tokens consume enough output budget to cut off the longer response.
- Whether the low-cost model applies the rubric well. The design did not analyze a real call.
- How many legitimate objections are dropped when the model paraphrases. `droppedObjections` in
  `call_analyzed` measures this in future runs.
- The designer did not read all of `2026-11-13-equipe-de-agentes-e-memoria.md`. It proposes a
  supervisor that requires a next step. Here, `nextStep` could feed that supervisor if the design
  goes ahead. Both features should share the same stored value.
