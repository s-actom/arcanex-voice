<a name="catálogo-de-cérebros-provedores-e-modelos-de-texto-atuais-escolhidos-na-tela"></a>

# Current text models and providers in the panel

- **Status.** The feature shipped on `main`. Part 1 shipped in #336, part 2 in #346, part 3 in #350,
  part 4a in #354, part 4b in #358, and the Costs screen follow-up in #368. This design predates the
  implementation and includes corrections made along the way.
- **Data:** 2026-11-16
- **Request.** In November roadmap item R4, the owner requested a configurable reasoning model for
  agent responses, with access to current models from the providers used by Deskcomm. Original
  wording: "Adicionar modelos de IA pro cérebro de resposta do agente (os mesmos que tem no
  Deskcomm): Gemini, Anthropic, OpenAI, DeepSeek, OpenRouter etc. [...] Seria interessante podermos
  configurar o modelo de IA, com os mais atualizados disponíveis."
- **Reviewed revision.** The function, key, and event names below were checked against `origin/main`
  at `3c520ff`, except those marked **new**.
- **Reference.** DeskcommCRM (`melgarafael/DeskcommCRM`, MIT) at `9dea1ee`, read on 2026-11-16.
  Files reviewed include `app/api/v1/ai/credentials/route.ts`,
  `app/api/v1/ai/providers/[provider]/models/route.ts`,
  `app/api/v1/cron/sync-model-catalog/route.ts`, `ModelPicker.tsx`, `lib/ai/provider-validators.ts`,
  and `lib/ai/catalogo/*`. Credit anything reused from those files in `CREDITS.md` in the same PR.
- **Track B.** The work stays outside `apps/voice/**`, `call-session.ts`, and
  `packages/voice-engine/src/engines/**` (track A). Section 4 lists the files for each part.

<a name="1-problema"></a>

## 1. Problem

At the time of this design, the agent's **voice engine** handles the only text model request after a
DeskVoice call, which classifies the outcome and produces the analysis (`classify_call_outcome`,
R1). The engine files hardcode `gpt-5-nano` for OpenAI Realtime and `gemini-3.5-flash-lite` for
Gemini Live. An operator can select another model through `engine.<id>.classify_target` (an
OpenAI-compatible endpoint). The price is unknown, so the usage ledger records zero.

The owner wants to select from each provider's current models and keep the catalog up to date
without a code release. Otherwise, R1 analysis is limited to cheap, less capable models, and the
pipeline engine (R5) and live analysts (R6) have no text model to use.

<a name="2-as-decisões-de-forma"></a>

## 2. Design decisions

1. **Add a `Brain` component with one file per provider.** Discover it by directory in
   `packages/voice-engine/src/brains/` (**new**), as with the voice engines in `engines/`. This
   avoids a central list (convention 2, antipattern 1). The reference uses a list, a `switch`, and a
   runtime registry, with a test to keep the three in sync.
2. **A brain handles text only.** The voice engine handles real-time voice and uses its own key.
   Each brain has a separate key (section 3.3).
3. **Fetch the organization’s model list from the provider API using its own key.** DeskVoice has no
   cron, and a global catalog can show models that the organization's key cannot access (finding 5
   in the reference review). Cache the list and refetch it when the operator saves the key, selects
   Refresh, or opens the page with a list older than 24 hours.
4. **Prices are per model, with a source and date where known.** When the price is unknown, label
   the model as having unmeasured cost and use the default from decision request 1 (section 7).
5. **Ship the first consumer with the feature (antipattern 14).** Post-call outcome classification
   and analysis can use the selected brain and measure its cost. Existing installations retain the
   same behavior if no brain is selected.

<a name="3-contrato"></a>

## 3. Contract

<a name="31-a-peça-fatia-1-packagesvoice-enginesrcbraints-novo"></a>

### 3.1 Component (part 1, `packages/voice-engine/src/brain.ts`, **new**)

Export the interface through `@deskvoice/voice-engine/brain` with a new `package.json` `exports`
entry. The panel can then import it without loading directory discovery, as it does with `./types`.

```ts
export interface BrainPrice {
  centsPerMillionInputTokens: number;
  centsPerMillionOutputTokens: number;
  centsPerMillionCachedInputTokens?: number;
  /** URL of the pricing page or API response that supplied the price. */
  source: string;
  /** Date verified (YYYY-MM-DD), or the fetch date for an API list. */
  checkedOn: string;
}

export interface BrainModel {
  /** Model ID passed to the provider, exactly as published. */
  id: string;
  /** Display name, or the ID when the provider publishes no name. */
  label: string;
  contextTokens?: number;
  /** Missing means the price is unknown. Use zero only when the provider lists zero. */
  price?: BrainPrice;
}

/** Values from `KEY_CHECK_RESULTS`, excluding `not_needed` and `model_unavailable`. */
export type BrainFailure = "rejected" | "no_credit" | "region_unavailable" | "rate_limited" | "unreachable" | "unexpected_response";

export type BrainModelsResult = { ok: true; models: BrainModel[] } | { ok: false; failure: BrainFailure; status: number | null };

export interface BrainJsonRequest {
  model: string;
  prompt: string;
  /** Expected format in both forms used by analysis.ts and outcome.ts. */
  schema: { name: string; strict: object; google: object };
  timeoutMs: number;
}

export type BrainJsonResult = { model: string; usage: Usage } & (
  | { ok: true; text: string }
  | { ok: false; failure: BrainFailure; status: number | null }
);

export interface Brain {
  id: string;            // "anthropic" | "openai" | "gemini" | "deepseek" | "openrouter" | ...
  label: string;
  /** Link to the provider's credentials page. */
  keyUrl: string;
  /** List text models available to the key. The panel uses this to validate the key. */
  listModels(apiKey: string, options: { fetch?: typeof fetch; timeoutMs?: number; today: string }): Promise<BrainModelsResult>;
  /** Request JSON output. Never throw or log the key or provider response body. */
  completeJson(apiKey: string, request: BrainJsonRequest, options: { fetch?: typeof fetch }): Promise<BrainJsonResult>;
}
```

Rules for each brain file

- **Validate all provider responses with zod** (convention 16), including the model list and the
  completion response body. Skip malformed list items and keep valid entries. The reference aborts
  the whole sync on one bad item (finding 4).
- **List text models only.** Each provider file filters against what the provider declares. Gemini
  declares `generateContent` support, and OpenRouter declares text output. OpenAI does not declare
  modality, so exclude families without text conversation support: `embedding`, `whisper`, `tts`,
  `dall-e`, `moderation`, `-realtime`, `-transcribe`, `-audio`, and `image`. Test each filter with a
  recorded response.
- **Send the key in a request header.** For Gemini, use `x-goog-api-key`, as the engine already
  does. Query strings can appear in proxy logs, as with the reference implementation.
- **Report failures with a fixed set of reason codes.** Some provider error text includes fragments
  of the key. Include the HTTP status, and let the panel translate the reason code (section 3.6).
- **Timeouts.** Allow 10 s to list models. Use the caller’s timeout for completion requests (30 s
  for analysis, as before).
- **Pagination.** For Anthropic, Gemini, and OpenRouter (documented with `limit`/`offset` on 16
  November), follow pages up to a maximum of 20. Stop when a page contains no new model IDs.
- **Status codes.** Map 401 to `rejected`. Map 403 and 404 from **completion requests** to
  `unexpected_response`. OpenRouter uses 403 for moderation failures on those requests. From its key
  check (`/key`), 403 still maps to `rejected`.
- **Treat malformed prices as unknown.** Negative prices and non-numeric text leave the model
  **unpriced**. Use zero only when the provider publishes zero, as for OpenRouter's `:free` models.
- **Pricing beyond tokens (OpenRouter).** Read `prompt`, `completion`, and `input_cache_read` only.
  If any other `pricing` component is nonzero (`request`, `web_search`, `image`,
  `input_cache_write`, or a later addition), leave the model **unpriced**. The calculated cost would
  otherwise understate the actual charge. The #336 review requested this.
- The caller's `Clock` supplies `today` (convention 10). It dates the price fetched from the API.

Reuse `estimateCostMicrocents` from `pricing.ts`. `BrainPrice` fits into `EnginePricing` through the
token fields and `checkedOn`/`source`.

Add `loadBrains(dir?)` to `packages/voice-engine/src/brain-load.ts` (**new**), following
`loadEngines`. Fail explicitly if a file's `default` is invalid for a `Brain` or if an ID repeats.

<a name="32-os-provedores-fatias-1-e-2"></a>

### 3.2 Providers (parts 1 and 2)

> **Unverified at design time.** The endpoints and headers in this table predate the code. Consult
> the source URLs and verification dates at the top of each file in `brains/`.

| File | List models | JSON completion request | Pricing source |
|---|---|---|---|
| `brains/openai.ts` | `GET https://api.openai.com/v1/models`, `Authorization: Bearer` | `POST /v1/chat/completions` with strict `response_format: json_schema`, as in the voice engine | Table in the provider file, with a source and date (decision request 2) |
| `brains/openrouter.ts` | `GET https://openrouter.ai/api/v1/models` with the key. Verify it first with `GET /api/v1/key` because `/models` is public. | `POST /api/v1/chat/completions`, `response_format: json_schema` | **The model list itself.** Convert `pricing.prompt` and `pricing.completion` from dollars per token to cents per million. Use the list URL as the source and the fetch date as the date. |
| `brains/anthropic.ts` | `GET https://api.anthropic.com/v1/models`, `x-api-key` and `anthropic-version`, paginated | `POST /v1/messages`. Use structured output or a single tool with an `input_schema` for JSON. The developer checks which approach the provider documents and records the source and date. | table in the provider file (decision request 2) |
| `brains/gemini.ts` | `GET https://generativelanguage.googleapis.com/v1beta/models`, `x-goog-api-key`, paginated | `POST /v1beta/models/{id}:generateContent` with `responseMimeType` and `responseSchema` (the `google` form) | table in the provider file (decision request 2) |
| `brains/deepseek.ts` | `GET https://api.deepseek.com/models`, `Authorization: Bearer` | `POST /chat/completions` with `response_format: {type: "json_object"}`. State the expected shape in the prompt and validate it with zod in `readClassifyText`. | table in the provider file (decision request 2) |

The endpoints and headers above match the reference at `9dea1ee`. **The provider documentation was
unverified at design time.** Start each provider file with a source block like the one in
`openai-realtime.ts` (lines 1–30). Record each URL and the date checked. If an endpoint changed, use
the documented endpoint and explain the change in the PR.

**Keep prices in the provider file** unless decision request 2 changes this. Follow the voice
engine's `OUTCOME_PRICING_BY_MODEL` rule. Record only prices verified on the provider's page,
including `source` and `checkedOn`. Models returned by the provider API without a matching table
entry appear **unpriced**. The table affects prices only. The API controls catalog membership.

Leave models **unpriced** when `EnginePricing` cannot represent the tariff. Examples include
separately billed cache writes that usage cannot distinguish and prompt-size pricing tiers. In part
1, checked on 16 November, this excluded the newest OpenAI models from published pricing in the
panel: the `gpt-6*` and `gpt-5.6*` families, plus `gpt-5.5` and `gpt-5.4`.

Leave a model **unpriced** when the provider has announced a price change. A hardcoded price with an
expiry date would otherwise become inaccurate silently (decided in #346, part 2). The 16 November
check for part 2 found prices for 17 Anthropic models and 5 Gemini models. All DeepSeek models
remained unpriced because it charges by request time. Haiku 5.5 and Gemini models with a tier above
200,000 tokens remained unpriced under the tier rule.

<a name="33-credenciais-fatia-3"></a>

### 3.3 Credentials (part 3)

Store the following organization-scoped values in `settings`. This requires no migration.

| Key (**new**) | Value | `secret` |
|---|---|---|
| `brain.<id>.api_key` | The key, encrypted with `encryptSecret` | `true` |
| `brain.<id>.key_check` | `{ result, status, checkedAt }` (contains no secret) | `false` |
| `brain.<id>.models` | `{ fetchedAt, models: BrainModel[] }`, validated with zod on read and write | `false` |

- Replacing or removing the key clears `key_check` and `models` in the same transaction. The list
  always reflects the current key. This matches the existing `engine.<id>.key_check` rule.
- Ask for confirmation before removal. Name the provider and state whether its brain is selected for
  analysis (see `destrutivo-pede-confirmacao.md`).
- **The voice engine and brain have separate keys.** If the operator uses the same OpenAI key for
  both, they enter it again for the brain. See the out-of-scope section.

All **new** routes require `configure: true` (owner or administrator). Validate request bodies with
zod.

- `GET /api/v1/brains` returns the discovered brains with `configured`, the latest `key_check`, the
  model count, and `fetchedAt`. It never returns the key.
- `PUT /api/v1/brains/[brain]/key` takes `{ apiKey }`. Encrypt and save the key, then list models
  outside the transaction to test it. Return the test result.
- `DELETE /api/v1/brains/[brain]/key`.
- `POST /api/v1/brains/[brain]/models/refresh` refetches the list. Use the same `createRateLimiter`
  as the voice engine key check, with a limit of 5 per brain and organization per 10 minutes.
- `GET /api/v1/brains/[brain]/models` returns the cached list. If `fetchedAt` is more than 24 hours
  old, refetch before responding under the same limit. If the refresh fails, return the cached list
  with `stale: true`.

Update `key_check` and `models` only if the key tested is still the saved key. Use the same `where
exists` condition as `testEngineKey`.

<a name="34-a-escolha-para-a-análise-fatia-4"></a>

### 3.4 Select a model for analysis (part 4)

Add the organization setting `calls.analysis_brain` (**new**) with `{ brain, model }` and validate
it with zod. If absent, use the agent’s voice engine as before.

- Before saving, check that `model` is in the brain’s cached list. Accept an unpriced model only
  with `acceptUnmeasured: true`, which the panel sends after showing the warning (section 3.6).
- A saved `calls.analysis_brain` selection applies to **both classification and analysis**, which
  share one paid request (R1 design, section 2). It takes precedence over
  `engine.<id>.classify_target`. Keep the old target saved and use it again when the selection is
  removed.
- If the selected brain lacks a valid key or is unavailable, skip analysis and explain why in the
  timeline. Falling back to the voice engine would bill a provider the owner chose to stop using for
  analysis.

<a name="35-a-rotina-o-custo-e-a-linha-do-tempo-fatia-4"></a>

### 3.5 Routine, cost, and timeline (part 4)

In `apps/routines/src/routines/classify_call_outcome.ts`, check the following in the first
transaction after checking the ceiling and before selecting the voice engine path.

1. Read `calls.analysis_brain`. If it is absent, use the existing behavior.
2. When discovery does not find the brain or the model disappeared from the cached list, record
   `outcome_not_classified` and `analysis_not_done` with the **new** reason `brain_unavailable`.
3. When `brain.<id>.api_key` is missing, use the **new** reason `brain_no_key`, with `brain` in the
   payload. The current `no_key` message describes the voice engine (“o motor de voz do agente não
   tem chave cadastrada”), so it would be misleading here.
4. If the model is unpriced and the agent has no spending limit (`cost_ceiling_cents = 0`), use the
   **new** reason `brain_unmeasured_without_ceiling` and skip the request (default from decision
   request 1).
5. Outside the transaction, call `brain.completeJson` with `outcomePrompt`/`analysisPrompt` and the
   existing schema (`OUTCOME_GUESS_SCHEMA`, `ANALYSIS_SCHEMA`, and their `_GOOGLE` forms). Continue
   to read the response with `readClassifyText`. Preserve the quote verification,
   `callAnalysisSchema`, `scoreOf`, and `erased_at` behavior.
6. Calculate cost with `estimateCostMicrocents(price, usage)` and the price in the model list when
   it was read. Write a `usage_ledger` row with `engine = 'brain:<id>'` and the new columns below. A
   response without `usage` (timeout after processing or malformed HTTP 200 response) has **unknown
   cost**. Treat it as unpriced for the ceiling and timeline, as required by the #336 review. The
   same applies to `usage` without `inputTokens`. When #346 closed, this covered unpriced DeepSeek
   models, tier-priced Haiku 5.5, and Anthropic cache writes, which return `usage {}`. Test each of
   the three cases.

Add the **new** forward-only migration `db/migrations/<carimbo>_custo_por_modelo.sql`.

```sql
alter table usage_ledger
  add column model text,
  add column cost_measured boolean not null default true;
```

- `model` identifies the billed model. It stays null for existing rows and voice usage. Leave old
  rows in place.
- Set `cost_measured = false` on rows of unknown price. Record the token count with zero in the cost
  column and distinguish that value from free usage. The Costs screen (`/costs`) and call detail
  indicate that cost was unmeasured when any row for the call has `false`.
- Add `brain` and `costMeasured` to the payloads for `call_analyzed` and its failure events. Add
  `brain_unavailable`, `brain_no_key`, and `brain_unmeasured_without_ceiling` to the reason
  vocabulary, with timeline messages in Brazilian Portuguese, English, and Spanish. CI rejects
  reasons without copy.

<a name="36-tela-fatias-3-e-4"></a>

### 3.6 Panel (parts 3 and 4)

- Add **`/settings/brains`** (**new**, part 3) with one card per discovered brain. Each card has a
  link to get a key, a key field that stays blank after saving, a saved-key indicator, Save and
  test, Refresh list, and Remove controls, and a sentence with the latest test result. Provide model
  search that ignores case and diacritics, like the reference `ModelPicker`. Each result row shows
  input and output prices per million tokens, with **source and date**, or a **visible label on the
  row** for an unknown price. The reference shows this label only in a tooltip.
- Provide one actionable message for each `BrainFailure` code. Examples include “The provider
  rejected the key. Check that you copied the whole key and that it is still active” and “The
  account is out of credit.” Include the HTTP status in parentheses.
- **In the analysis section** (part 4b, at the `analysisTitle` panel in
  `apps/panel/src/app/(app)/settings/page.tsx` at the time, outside `/settings/calls`), offer the
  default agent engine or a brain and model. The searchable list includes only brains with an
  accepted key. For unpriced models, show a persistent warning before saving that analysis cost
  cannot be measured and analysis only runs for calls made by agents with a cost ceiling. Keep the
  warning visible after saving.
- Put all panel text in the three language dictionaries in `apps/panel/src/i18n/` (convention 9).

<a name="4-fatias"></a>

## 4. Implementation parts

Developer 2 opens a draft PR against `main` for each part, with a fragment in `.changes/`. Verifier
2 checks each PR. Complete one at a time in this order.

| Part | Scope | Files |
|---|---|---|
| **1. Brain component, OpenAI, and OpenRouter** | `brain.ts`, `brain-load.ts`, `brains/openai.ts`, `brains/openrouter.ts`, recorded-response tests (listing, filtering, OpenRouter pricing, unknown prices, all failures, malformed JSON), a `./brain` entry in the package's `package.json`, and `CREDITS.md` if code is reused | `packages/voice-engine/src/brain*.ts`, `packages/voice-engine/src/brains/**`, `packages/voice-engine/package.json`, `packages/voice-engine/src/index.ts` (export only), `CREDITS.md`, `.changes/` |
| **2. Anthropic, Gemini, and DeepSeek** | Three provider files and their tests, with source URLs and dates | `packages/voice-engine/src/brains/**`, `CREDITS.md`, `.changes/` |
| **3. Credentials and model catalog in the panel** | Settings from section 3.3, the routes, `/settings/brains`, dictionaries, and database tests for organization isolation, clearing the list when replacing the key, keeping keys out of responses, and rate limits | `apps/panel/src/app/api/v1/brains/**`, `apps/panel/src/server/brains.ts` (**new**), `apps/panel/src/app/(app)/settings/brains/**`, `apps/panel/src/i18n/*/brains.ts` (**new**), the settings menu item, `.changes/` |
| **4a. Analysis routine with the selected brain** | Migration from section 3.5, `calls.analysis_brain` with zod and save-time validation (the model must be in the cached list, and unpriced models require `acceptUnmeasured`), the routine path, the three new reasons with timeline messages, and `model`/`cost_measured` in the ledger. Add database tests for section 3.5 cases 2 through 6, all three cases of `usage` without `inputTokens`, the absence of fallback to the engine, and restoration of the previous behavior when removing the selection. | `db/migrations/<novo>`, `apps/routines/src/routines/classify_call_outcome.ts` and its tests, `apps/panel/src/server/settings.ts` (new setting only), `apps/panel/src/i18n/*/timeline.ts`, `.changes/` |
| **4b. Model selection and costs in the panel** | Model selection in the analysis panel with the warning from section 3.6 before and after saving. Mark unmeasured costs in `/costs` and the call detail. Confirm key removal if the selected brain uses it. Address findings 1, 2, 4, and 5 from the #350 review: test the per-brain limit, return the cached list with `stale` when refresh fails, validate each item with zod at write time, and use or remove `modelsTitle`. | `apps/panel/src/app/(app)/settings/page.tsx` (analysis panel only), `apps/panel/src/server/costs.ts`, `apps/panel/src/app/(app)/costs/**`, `apps/panel/src/app/(app)/calls/[id]/**` (cost label only), `apps/panel/src/server/brains.ts`, `apps/panel/src/app/(app)/settings/brains/**`, i18n, `.changes/` |

**Architect’s 16 November update when opening part 4b**

- **Base this work on #354** (`feat/cerebro-analise-rotina`, `7fcea3a`), where
  `calls.analysis_brain` and `usage_ledger.cost_measured` exist. Point the draft PR at `main` and
  keep it in draft until #354 merges. Then merge `main` into the branch. If the #354 head changes
  before merge, update part 4b from the new branch.
- **Address findings 1 and 2 from Verifier 2's #354 review.** Write a test that stores malformed
  `calls.analysis_brain` directly and checks for `brain_unavailable` without falling back to the
  voice engine. The test titled “removing the selection restores `classify_target`” should write,
  read, remove, and read the selection again. Otherwise, rename it to match what it verifies.
  Include `apps/routines/src/routines/classify_call_outcome.db.test.ts` for tests only.
- Leave `settings/layout.tsx` and `apps/voice` outside this work. R12 part 7 (track A) adds
  `/settings/speech-filter` in parallel. Changes may overlap in `server/settings.ts` and
  `calls/[id]/**`. Both are additions, so the latter branch merges `main`.
- **Condition from the #354 merge review (`a2ce389`).** At the time, the Costs and call detail
  screens summed `cost_cents` without reading `cost_measured`. In 4b, each sum includes a count of
  unmeasured rows for the period total, each day, each agent, each engine, and the call total. When
  at least one row is unmeasured, show an unmeasured-cost label alongside the amount so the
  displayed sum is clearly partial. Add `unmeasuredCount` to `api/v1/system/costs` and
  `api/v1/calls/[id]` as a backward-compatible field. Test one measured and one unmeasured row in a
  period and verify that both screens and both routes show the measured sum and indicate unmeasured
  cost. With only measured rows, no warning appears. Include
  `apps/panel/src/app/api/v1/system/costs/route.ts` and
  `apps/panel/src/app/api/v1/calls/[id]/route.ts`.
- **Unverified by the architect.** The full #354 diff and whether the transcript route
  (`api/v1/calls/[id]/transcription`) also returns a summed cost.

Track A may also change `apps/panel/src/i18n/*/timeline.ts` (reason messages) and
`packages/voice-engine/src/index.ts`. The analysis reason vocabulary is in the routine
(`AnalysisNotDoneReason`), so part 4a leaves `packages/core/src/types.ts` untouched. Both branches
add lines. The latter branch merges `main`.

The pipeline engine (R5) and live analysts (R6) will use `loadBrains` and `completeJson` (or add a
free-text `complete`). Their implementation is outside this design.

<a name="5-critério-de-aceite"></a>

## 5. Acceptance criteria

A person can verify the following after the feature ships.

1. The operator opens the brain settings, enters keys for Anthropic, OpenAI, Gemini, DeepSeek, and
   OpenRouter, and sees each test result and the current models available with the key. Each model
   shows a price, source, and date, or an unknown-price label.
2. A rejected key shows a plain-language reason without including any key fragment or raw provider
   text.
3. The operator selects a brain and model in the analysis section. The selected model analyzes the
   next completed call. The timeline identifies it, and the usage ledger includes a row with `model`
   and the measured cost.
4. Selecting an unpriced model shows a warning before and after saving. A call from an agent without
   a ceiling skips analysis and explains why in the timeline. A call with a ceiling is analyzed, and
   its cost shows as unmeasured.
5. Removing the selection restores analysis through the original voice engine or `classify_target`
   for the next call.
6. Updating without changing settings preserves existing behavior and costs.
7. `pnpm verify` and `pnpm test:db` pass for each part.

The following conditions fail acceptance even if the feature otherwise operates.

- The model list is hardcoded and takes a release to show a new provider model.
- The ledger shows zero for an unpriced model with no indication that cost was unmeasured.
- A key appears in plaintext in the database, logs, events, route responses, errors, or a test
  fixture that looks like a real key.
- An invalid key passes the test because the catalog is public (OpenRouter).
- A failing selected brain falls back silently to the engine, billing a different provider.
- Adding a provider requires a change to an index file.

Apply the full human review checklist in `AGENTS.md` to every part.

<a name="6-fora-do-escopo"></a>

## 6. Out of scope

- Reusing a voice engine key for the same provider's brain. This would avoid entering the key twice
  but combine two distinct key checks. Revisit if the owner asks.
- Selecting a brain per agent. Analysis is an organization setting.
- Adding a custom provider endpoint to the catalog. `classify_target` continues to cover this.
  Consider retiring `classify_target` separately once the catalog is in use.
- Subscription login (the reference's "openai-assinatura").
- Periodic background sync and a global catalog shared across organizations.
- The pipeline engine (R5) and live analysts (R6).

<a name="7-pedidos-de-decisão"></a>

## 7. Decision requests

Send these requests to the lead for the next batch in `GOVERNANCE.md` format.

**Request 1.** Owner: Architect.

<a name="decisão-modelo-sem-preço-conhecido-pode-ser-escolhido-para-ler-a-ligação"></a>

## Can the operator choose an unpriced model for call analysis?

**Decider.** Project owner. **Waiting on this decision.** R4 part 4. Earlier parts can proceed.

<a name="opções"></a>

### Options
- **A.** Allow selection with a panel warning and analyze calls only for agents with cost ceilings.
  Spending on this model remains outside the ceiling, which limits voice costs for the same call.
- **B.** Allow selection with a warning and no ceiling requirement. Spending is unmeasured and
  unlimited.
- **C.** Reject selection. A new model remains unavailable until someone verifies its price and
  ships a release. This always applies with option B in decision request 2.

<a name="recomendação"></a>

### Recommendation
A. It provides access to newer models as requested and shows when cost is unmeasured.

<a name="se-ninguém-responder-em-3-dias-vale-a-o-padrão-que-a-tarefa-já-trazia"></a>

### If there is no response within 3 days, use A, the existing task default.

<a name="não-medido"></a>

### Unmeasured
The number of unpriced models per provider under option B for decision request 2. Part 1 checked
OpenAI on 16 November and found prices for 15 models. The newest models (`gpt-6*`, `gpt-5.6*`,
`gpt-5.5`, `gpt-5.4`) remained unpriced, so option C would exclude all of them from analysis. Part 2
checked prices on 16 November and found 17 Anthropic models, 5 Gemini models, and no DeepSeek models
with representable prices.

**Request 2.** Owner: Architect.

<a name="decisão-de-onde-vem-o-preço-dos-modelos-de-openai-anthropic-gemini-e-deepseek"></a>

## Where should model pricing come from for OpenAI, Anthropic, Gemini, and DeepSeek?

**Decider.** Project owner. Work can proceed. The decision may change part 2 or become part 5.

<a name="opções-1"></a>

### Options
- **A.** Fetch `https://models.dev/api.json`, an open project that publishes prices by provider and
  model. The reference uses it for OpenAI and Anthropic. Record the source and fetch date. This adds
  a third-party service call, and incorrect listed prices would affect cost calculations.
- **B.** Keep a table in each provider file with the provider's price page and date. New models
  remain unpriced until a release, and the tables require maintenance for each release.
- **C.** Omit pricing for those providers. Only OpenRouter cost would be measured.

<a name="recomendação-1"></a>

### Recommendation
Use B for now. It adds no external dependency and can be reversed. Revisit A after comparing prices
from both sources for a sample of models.

<a name="se-ninguém-responder-em-7-dias-vale-b"></a>

### If there is no response within 7 days, use B.

<a name="não-medido-1"></a>

### Unmeasured
The models.dev license and update frequency, and the number of prices that match the provider's own
price page.

<a name="8-não-medido"></a>

## 8. Unmeasured at design time

> This list reflects what was unmeasured before implementation. Each PR and DESA-12 record what
> remains unmeasured after its part.

- Section 3.2 uses the endpoints, headers, and response forms from the reference at `9dea1ee`. The
  developer checks the provider documentation and records the source and date.
- Whether Anthropic currently returns schema-constrained structured output through `/v1/messages` or
  requires a tool.
- Whether `GET /models` from OpenAI and DeepSeek provides enough information to filter by modality
  without excluding models by name.
- The storage size of OpenRouter's list (hundreds of models) in a `jsonb` field in `settings`. The
  reference stores this data in a table. If the list exceeds a few hundred KB, use a table in part
  3.
- The author verified no prices and ran no code while writing this design.
