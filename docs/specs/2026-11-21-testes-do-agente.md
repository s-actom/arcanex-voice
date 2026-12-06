<a name="testes-do-agente-conversas-escritas-pelo-operador-conferidas-antes-de-pôr-no-ar-item-7-da-pesquisa-vapi"></a>

# Agent tests with operator-authored conversations before go-live (Vapi research item 7)

- **Status.** The roadmap coordinator accepted the design recommendation on November 22 (section 9).
  Only 7a can proceed. Parts 7b, 7c, and 7d and this specification still await the owner's approval.
- **Data:** 2026-11-21
- **Request.** On November 21 the owner approved the third set of Vapi research items (7, 8, and
  10), asking for "desenho maior antes" (a fuller design first). The source is the November 20 gap
  analysis on the board.
- **Reviewed revision.** The files, lines, and names cited were checked against `origin/main` at
  `78663e5`, except those marked **new**.

<a name="1-problema"></a>

## 1. Problem

An operator who changes the agent's instructions may discover a regression only during a live call.
The agent might stop invoking `create_task` or send the wrong date. Two existing features can catch
different kinds of problems before then.

- **Simulated call.** The entry points are `apps/voice/src/simulate.ts`, the internal
  `POST /calls/simulate` route, and `pnpm demo` in `apps/voice/src/cli/demo.ts`. The simulated
  engine (`packages/voice-engine/src/engines/simulated.ts`) reads a script embedded in the
  instructions (`SIMULATED_PREFIX`, passed through unchanged by `call-session`). It does not
  interpret instructions. The script dictates tool calls (`{ toolCall: … }`). Part 7a changes this
  entry point. It verifies the flow without exercising model decisions.
- **Browser call** (`apps/voice/src/web-calls.ts`). It uses the real engine, but relies on the
  operator listening once with no recorded expectations. It also executes tools for real. A webhook
  to a customer's system can create an appointment.

Operators need a way to define the expected `create_task` call and date for a given caller
utterance, run it against the engine that answers live calls without external side effects, and see
the result in the panel.

<a name="2-o-que-a-vapi-e-a-retell-fazem-lido-em-21112026"></a>

## 2. Vapi and Retell documentation reviewed on November 21, 2026

| | Vapi Evals | Retell (simulation and batch) |
|---|---|---|
| Mode | Text. "Evals run at the text and model layer. They don't test speech recognition, audio quality, or turn-taking." Uses `chat.mockConversation`. | Text. The simulation "runs as a text conversation". |
| Who plays the caller? | The written conversation uses fixed `user` messages. | An LLM with a persona written by the operator ("An AI plays the caller"). |
| How it judges results | One `judgePlan` per agent response: `exact` matches the tool name and all arguments, `regex` checks the name or text, and `ai` asks a model judge for pass or fail. | The operator writes criteria in prose. An LLM judges each one and gives an explanation. The run passes only if all criteria pass. The documentation recommends comparing pass rates across multiple runs because results vary. |
| Tools | The test includes the result as a `tool` message. "The mock response doesn't create an appointment." | A mock intercepts a call and returns a fixed result. Hang-ups and transfers are always simulated. A tool without a mock calls the production endpoint. MCP tools bypass the mock. |
| Trigger | Run from a panel button or the API (`POST /eval/run`, then poll `GET /eval/run/{id}` until completion). The user manages CI integration. | Select "Run Test" in Test Cases (even one case creates a batch), or use the API (`create-batch-test`). |
| Cost | The page does not list a price. The `ai` judge invokes a third-party model. | No price is listed. The caller and agent models "both bill per message". |

Sources

- https://docs.vapi.ai/observability/evals-quickstart
- https://docs.retellai.com/test/llm-simulation-testing
- https://docs.retellai.com/test/batch-test-simulation
- https://docs.retellai.com/api-references/create-batch-test

Lessons from the comparison

1. Both products describe their tests as text-based.
2. The main check matches the tool by name and arguments.
3. The test supplies each tool result.
4. Retell can call production tools without a mock. In this design the runner intercepts every tool
   call, so no tool executes.

<a name="3-alternativas"></a>

## 3. Options

**Which engine responds in the test?**

- **A. Simulated engine only.** It costs nothing and runs in CI. The script determines tool use and
  leaves instructions unevaluated, so it only verifies the test infrastructure.
- **B. Text brain** (`Brain.chat` in `packages/voice-engine/src/brain.ts`) with the agent's
  instructions and tools. This is cheaper and faster. OpenAI Realtime or Gemini Live answers live
  calls, so results from a different text model give no evidence about the voice model. It will
  cover the pipeline engine (R5) when that uses `Brain.chat`.
- **C. The agent's existing engine and model in text mode (recommended).** Send caller utterances in
  text and receive text replies. Build the same instructions and tools as for calls with the same
  function. OpenAI Realtime takes text through `conversation.item.create` with `input_text` and
  returns text only with `output_modalities`. At the prices recorded in
  `openai-realtime.ts:342-348`, text cost USD 4 per million input tokens and USD 24 per million
  output tokens. Audio was USD 32 and USD 64 respectively. These tests cover model decisions. Speech
  recognition, speech output, and turn-taking are outside this method, as in the two references.
- **D. The real engine with synthesized caller speech.** It also tests speech recognition, but adds
  audio costs on both sides, needs another voice key, and runs in real time. This item excludes it.

**Recommendation.** Use C for operators and A for CI. Add text input to the simulated engine and
share the runner. CI verifies the runner and judge, and operators can verify their selected model.

**Storage.** Store runs in a separate table scoped by `organization_id` (section 5.1). The call
timeline (`call_events`) feeds the call list, post-call routines (`review_call`, summaries, and
analysts), and caller memory. Including tests in it would require each reader to filter them out, as
with `channel = 'simulated'` in `packages/core/src/caller-memory.ts:238` and
`caller-history.ts:111`. Show the run on its own screen (section 5.6) and record cost in the
existing `usage_ledger`.

**Trigger.** Run only when the operator clicks the button. Running automatically on instruction
saves would spend provider credit without the operator asking. If the configuration snapshot
(section 5.2) changed since the last run, mark the test as not run with the current configuration.
An opt-in automatic trigger can be a separate request.

**Reuse existing behavior.**

- Add `sendUserText` to the simulated engine (section 5.3). The simulated script continues to decide
  how the model behaves in CI.
- At the end of `pnpm demo`, run Lia's agent test against the simulated engine and print the verdict
  (part 7a). This gives the feature a real entry point and output before adding the panel.
- Skip the voice session (`call-session.ts`), which requires an audio transport, creates a row in
  `calls`, and calls `runTool`. The test runner reuses only the session configuration (section 5.4).

<a name="4-as-regras-de-produto-conferidas-em-governancemd"></a>

## 4. Product rules (checked in `GOVERNANCE.md`)

- **Core.** Agent testing applies to all organizations.
- **Mass dialing.** Tests dial no number and the runner never connects to telephony. Tools do not
  execute, so tests send no webhook or notification and transfer no call.
- **Configuration.** Use the panel without SSH.
- **Costs.** There is no new product charge or telemetry. The operator's key covers provider
  charges, which count toward the monthly limit and appear in the ledger.
- **Upgrades.** Existing installations see no change until someone creates a test. Costs shows
  source Tests only after a test incurs a cost. Send the capability to the owner before approving
  it, as the operator's click spends provider credit (section 9).

<a name="5-o-contrato"></a>

## 5. Contract

<a name="51-dados-migration-nova-dbmigrationsaaaammddthhmmss_testes_do_agentesql"></a>

### 5.1 Data (**new** migration `db/migrations/AAAAMMDDTHHMMSS_testes_do_agente.sql`)

```sql
create table agent_tests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations (id),
  agent_id uuid not null,
  name text not null check (length(name) between 1 and 120),
  turns jsonb not null,               -- packages/core validates with zod (5.2). The database stores this as JSON.
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, agent_id) references agents (organization_id, id) on delete cascade
);

create table agent_test_runs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations (id),
  test_id uuid not null,
  status text not null check (status in ('running', 'passed', 'failed', 'error')),
  error_code text check (error_code in ('turn_timeout', 'tool_loop', 'cost_ceiling', 'engine_failed', 'process_restarted')),
  engine text not null,
  model text,
  config_hash text not null,          -- Configuration snapshot (5.2)
  turns jsonb not null default '[]',  -- Observed result and verdict per turn
  requested_by uuid,                  -- quem clicou
  started_at timestamptz not null,
  finished_at timestamptz,
  unique (organization_id, id),
  check ((status = 'error') = (error_code is not null)),  -- Require a code on errors only
  foreign key (organization_id, test_id) references agent_tests (organization_id, id) on delete cascade
);
create index agent_test_runs_test_idx on agent_test_runs (organization_id, test_id, started_at desc);

-- Record test costs in the existing call ledger with the relevant source.
alter table usage_ledger alter column call_id drop not null;
alter table usage_ledger add column test_run_id uuid;
-- Null only test_run_id. Without a column list, "set null" would also clear organization_id,
-- which is not null, and block deletion. PostgreSQL 15+ supports this form. We use postgres:17.12
-- and already use this form for agents.analyst_id (20261117T081026_analistas.sql:44).
alter table usage_ledger add foreign key (organization_id, test_run_id)
  references agent_test_runs (organization_id, id) on delete set null (test_run_id);
-- Accept 'test' in source. The existing column check is `check (source in ('analyst'))`
-- (20261117T081026_analistas.sql:49). Verify its generated name during implementation.
--   source = 'test'      → call_id nulo; test_run_id preenchido ou nulo (nulo depois do apagamento);
--   source <> 'test' ou nulo → call_id preenchido e test_run_id nulo (como hoje).
alter table usage_ledger add constraint usage_ledger_call_or_test check (
  (source = 'test' and call_id is null)
  or (source is distinct from 'test' and call_id is not null and test_run_id is null)
);
```

- Follow the newer tables (`ivr_menus`, `organization_limits`) for both `enable row level security`
  statements, `organization_id` policies, and entries in the isolation list. The isolation check
  must find both tables.
- **Retention.** Keep the 20 latest runs per test. Inserting a new run removes the oldest excess
  runs. Deleting a test deletes its runs. Keep the ledger row for cost already incurred.
- **`on delete set null (test_run_id)` on the ledger.** Deleting a test must preserve the monthly
  total. Keep the row with null `call_id` and `test_run_id`, `source = 'test'`, and the same
  `organization_id`. The new `check` accepts this state. A database test deletes a run with a ledger
  row directly and through retention, verifies deletion succeeds and the row remains, and checks
  that the monthly total stays the same.

<a name="52-o-teste-e-o-juiz-novo-packagescoresrcagent-teststs-funções-puras"></a>

### 5.2 Test and judge (**new** pure functions in `packages/core/src/agent-tests.ts`)

```ts
type ArgMatcher = { equals: string | number | boolean | null } | { contains: string } | { present: true };

interface ToolExpectation {
  tool: string;                          // Tool name from `agents.tools`
  args?: Record<string, ArgMatcher>;     // Verify only the listed argument fields
  result: unknown;                       // Mock result returned to the model
}

interface TurnExpectation {
  tools?: ToolExpectation[];             // The model must request all of these on this turn, in any order
  onlyThese?: boolean;                   // Defaults to true. Other tool requests fail the test.
  forbid?: string[];                     // Tools the model must not call
  says?: string[];                       // Required fragments of agent speech
  saysNot?: string[];                    // Forbidden fragments of agent speech
}

interface AgentTestTurn { user: string; expect?: TurnExpectation }  // `user`: 1 to 1,000 characters
type AgentTestTurns = AgentTestTurn[];                              // 1 to 12 turns

export const agentTestTurns: z.ZodType<AgentTestTurns>;
export function judgeTurn(expect: TurnExpectation | undefined, happened: HappenedTurn): TurnVerdict;
export function configHash(input: { instructions: string; tools: ToolSpec[]; engine: string; model: string | null; language: string }): string; // sha256
```

- **Comparison.** `equals` compares the supplied JSON value after applying `trim` to text. It
  preserves case. `contains` and `says`/`saysNot` ignore case and diacritics (`NFD`, then strip
  marks). An invalid JSON argument fails with `args_invalid_json`. A model-based judge is outside
  this item (section 8).
- **Failure reasons.** `tool_missing`, `tool_unexpected`, `tool_forbidden`, `args_mismatch`,
  `args_invalid_json`, `text_missing`, and `text_forbidden`. Each includes a `detail` with expected
  and actual results to show side by side.
- **`configHash`** represents what the model receives: assembled instructions
  (`composeInstructions`), available tools (`toSpec`), voice engine, model, and language. If the
  latest run's hash differs from the current hash, show that the test has not run with the current
  configuration.

<a name="53-o-motor-em-modo-texto-packagesvoice-enginesrctypests"></a>

### 5.3 Voice engine text mode (`packages/voice-engine/src/types.ts`)

```ts
interface VoiceEngine { /* … */ textMode?: true }        // The engine supports text-mode test sessions
interface VoiceSessionConfig { /* … */ mode?: "audio" | "text" }  // Defaults to "audio"
interface VoiceSession { /* … */ sendUserText?(text: string): void }
interface VoiceSessionEvents { /* … */ turnDone?(): void } // The reply ended without a pending tool call
```

- **Simulated engine.** Set `textMode: true`. `sendUserText` ends a pending `expectUserAudio` as if
  caller speech ended and records the supplied text in the caller transcript. Emit `turnDone` when
  the script reaches its next wait step or finishes.
- **OpenAI Realtime (part 7b).** For `mode: "text"`, send `session.update` with
  `output_modalities: ["text"]` and omit `audio`. `sendUserText` sends `conversation.item.create`
  (`role: "user"`, `input_text`) and `response.create`. Emit `turnDone` at `response.done` when the
  response has no `function_call`. Map agent text events to the existing agent `transcript`.
- **Gemini Live (part 7d).** Check M7 first (section 7). If the model at `gemini-live.ts:132`
  accepts `responseModalities: ["TEXT"]`, follow the same approach. Otherwise return audio with
  output transcription and charge audio rates. Report the measured cost in the PR and show that this
  engine costs more to test.
- If the engine has no `textMode` (including the pipeline before it exists), disable the run button
  and say that the engine does not support tests yet.

<a name="54-o-executor-novo-appsvoicesrcagent-testts-e-a-rota-interna"></a>

### 5.4 Runner and internal route (**new** `apps/voice/src/agent-test.ts`)

- In `internal-api.ts`, add `POST /agent-tests/run` alongside `POST /calls/simulate`. Accept
  `{ organizationId, testId, requestedBy }` and return `{ runId }` immediately. Run the test in the
  background. See section 5.5 for refusals.
- **Share call configuration.** In part 7b, extract `sessionConfig` from `call-session.ts`
  (`call-session.ts:961`) and move enabled tool selection to the **new**
  `apps/voice/src/session-config.ts`. Use the same module for calls and tests. Add a check that
  configurations for the same agent differ only in `mode`. Tests have no caller number and omit
  caller memory.
- **Intercept all tools.** The runner imports neither `runTool` nor `@deskvoice/tools/run-tool`.
  Enforce this in a repository check. On `toolCall`, record the call on the turn and return the
  `result` from the expectation with a matching tool name. Otherwise return
  `{ ok: false, message: "Em teste: esta ferramenta não tem resposta escrita no teste." }` (the test
  has no response defined for this tool) and fail with `tool_unexpected`. This includes `end_call`,
  `transfer_to_human`, `request_approval`, `notify_human`, and transfer to another agent. The runner
  records all of them without sending anything.
- **Start the test like an inbound call** (architect decision DESA-369, November 23). Use
  `session-config.ts` to play the configured recording notice first, then the greeting. If the agent
  has a transfer destination, offer `transfer_to_agent` as in a real call, and only record the tool
  call.
- Join the agent's `transcript` entries between the caller text and `turnDone` to form the agent
  reply.
- **Limits.** Allow 30 s per turn (otherwise `error` with `turn_timeout`), 8 tool calls per turn
  (otherwise `error` with `tool_loop`), 12 turns per test, and 20 tests per agent.
- **Run all** executes an agent's tests in series and checks the monthly cost limit before each
  test.
- **Orphaned run.** If the voice process restarts mid-run, the run would remain `running` and
  `test_run_busy` (5.5) would block the organization. Close orphans at startup and when checking for
  another active run.
  - **At startup.** Add `closeOrphanTestRuns` to `apps/voice/src/reconcile.ts` and call it in
    `server.ts` immediately after `closeOrphanCalls` (`server.ts:73`). Use the same global listing
    and organization-scoped writes, so one error does not stop reconciliation elsewhere. Set
    `status = 'error'`, `error_code = 'process_restarted'`, and `finished_at` (the current
    time) on all `running` rows.
  - **Before a new run.** For `test_run_busy`, consider only `running` rows with a `started_at`
    newer than the run limit (12 turns × 30 s plus 60 s of margin, or 7 min). This also covers a
    process that never restarted but lost the run, for example on an exception outside a `try`
    block. In the same check transaction, close older runs as `error` with `process_restarted`
    before starting the new run.

<a name="55-custo-e-teto"></a>

### 5.5 Cost and ceiling

- **Before starting**, the route checks for three kinds of refusal in the organization transaction,
  as browser calls do in `web-calls.ts`.
  - `spendCapReached` returns true. Refuse with `spend_cap_reached`.
  - A run is already `running` in the organization. Refuse with `test_run_busy`. Allow one at a
    time.
  - The engine has no `textMode` (`engine_no_text_mode`), the key is missing
    (`engine_not_configured`), or the agent does not exist (`agent_not_found`).
- **During the run**, record each engine `usage` event (OpenAI sends one per `response.done` in
  `openai-realtime.ts:452`) as a `usage_ledger` row with `source = 'test'`, `test_run_id`,
  `agent_id`, and the engine-priced estimate from `estimateCostMicrocents`. It counts in the monthly
  total (`costTotal` in `packages/core/src/costs.ts:35`, which already sums ledger rows
  independently of call records).
- **Run cost ceiling.** Apply the agent's ordinary `cost_ceiling_cents`. Once exceeded, stop the run
  with `error` and `cost_ceiling`.
- **Allowed `error_code` values.** Use `turn_timeout` and `tool_loop` (5.4), `cost_ceiling`,
  `engine_failed` (engine crashed or refused the session), and `process_restarted` (orphan, 5.4).
  The refusals checked before starting (`spend_cap_reached`, `test_run_busy`, `engine_no_text_mode`,
  `engine_not_configured`, `agent_not_found`) create no run.
- **Ledger readers that join to `calls`.** Update
  `apps/panel/src/app/api/v1/system/costs/route.ts:35` (`join calls c on c.id = l.call_id`) and the
  other readers listed in 7b to use a `left join`. Show Tests as a source. The monthly total must
  equal the sum of the lines on the Costs screen. Test equality after inserting a test ledger row,
  for both Costs and the installation view.
- **Design estimate.** At the recorded OpenAI Realtime text price, 5 turns with about 3,000
  instruction tokens and 100 reply tokens per turn cost about USD 0.02 with caching and USD 0.08
  without. In 7b, measure a run with the real key and record the result here and in the PR.

<a name="56-a-tela-fatia-7c"></a>

### 5.6 Panel (part 7c)

- Add **`apps/panel/src/app/(app)/agents/[id]/tests/page.tsx`** and link it from the agent page.
  Keep the editor separate because the main page already has 612 lines.
- **Test list.** Show name, latest result (passed, failed, or error), run time, and whether the test
  is outdated for the current configuration.
- **Test editor.** Use a form. Each turn has caller text and expectations: tool names, argument
  fields, mock results, and expected speech excerpts. Operators do not enter raw JSON.
- **Controls.** Offer Run and Run all. Before the first click, explain that a run uses the agent's
  voice engine and the operator's key, counts toward monthly cost, and does not execute tools.
- **Run result.** Show the conversation by turn, tool requests with arguments, and expected and
  actual values side by side for each failure. Poll the run until it ends, following the browser
  call pattern.
- **Permissions.** Anyone who can edit the agent (`handle({ configure: true })` in
  `api/v1/agents/[id]/route.ts:12`) can create, edit, and run tests. Viewers can read results.
- **Copy.** Use the **new** `apps/panel/src/i18n/{pt-BR,en,es}/agent-tests.ts` dictionary files. Add
  the Tests label to the existing Costs dictionary.

<a name="6-as-fatias"></a>

## 6. Implementation parts

Keep each part small enough to review in one sitting. Include a fragment in `.changes/` and open the
PR against `main`.

| Part | Scope | Entry point and result | Start condition |
|---|---|---|---|
| **7a** | Add the two tables in 5.1 (leave the ledger for the next part), all of 5.2, `sendUserText` and `turnDone` in the simulated engine, the simulated-only runner from 5.4, and startup `closeOrphanTestRuns`. Make `pnpm demo` run Lia's test at the end and print its verdict. | Entry: `pnpm demo` and database tests. Result: printed verdict and an `agent_test_runs` row. | Ready to start. Leaves `call-session.ts` and the real engine outside the change. |
| **7b** | Implement OpenAI Realtime `mode: "text"`, `session-config.ts` extracted from `call-session.ts`, the internal route, and ledger changes (`test_run_id`, `source = 'test'`, and `left join` in readers). Cover the 5.5 refusals and make `test_run_busy` ignore orphans. Measure real-run cost and record it in the PR. | Entry: the internal route. Result: persisted run and cost in the ledger and monthly limit. | Requires the owner's decision in section 9 and the merge of #537 and #543, since both change `call-session.ts`. |
| **7c** | Deliver the panel (5.6), the panel route that calls the internal route, copy in all three languages, and the Tests source in Costs. | Entry: the run button. Result: the verdict and configuration-change notice. | Requires 7b merged. |
| **7d** | Add Gemini Live text mode after measuring M7. | Use the same panel for Gemini agents. | Requires 7c merged and M7 measured. |

Part 7a has a working entry and result through `pnpm demo`. Part 7c makes that workflow available in
the panel.

<a name="61-o-aceite-de-cada-fatia"></a>

### 6.1 Acceptance by part

Use one CI test per requirement unless marked **manual, in the PR**. For failure-injection checks,
show in the PR that the test goes red when protection is removed.

**7a. Simulated engine and `pnpm demo`**
- **Acceptance.** `pnpm demo` preserves its current output and adds the result for Lia's test.
  Record `passed` in `agent_test_runs` with a populated `config_hash`.
- **Acceptance.** Changing a tool or argument in Lia's simulated script makes the same demo print a
  failure with `tool_unexpected` or `args_mismatch` and include the expected and actual values.
- **Acceptance.** Cover all 7 reasons in section 5.2 and a passing case in `judgeTurn`. Verify that
  `agentTestTurns` rejects 0 and 13 turns, empty speech, and speech above 1,000 characters.
- **Acceptance.** Demonstrate that the import check fails if the runner imports `runTool`. Run the
  demo with a mock webhook server and verify it receives no request.
- **Acceptance.** The isolation check finds both tables. In a database test, organization B cannot
  read or run organization A's test.
- **Acceptance.** Follow `reconcile.db.test.ts` to verify startup changes a `running` run to
  `error`/`process_restarted` and preserves a `passed` run. The 21st run removes the oldest, and
  deleting the test removes its runs.
- **Failure conditions.** Expectations just mirror the simulated script and never fail, which the
  second acceptance check catches. Also fail if the prior simulated call changes behavior.

**7b. OpenAI text mode and ledger**
- **Manual acceptance, in the PR.** Use a real OpenAI key to confirm the configured model accepts
  `output_modalities: ["text"]`. Record the measured cost in the PR and section 5.5.
- **Acceptance.** Insert a row with `source = 'test'` in a database test and verify `costTotal`
  equals the sum of lines in Costs and installation views. Delete the run directly and through
  retention, then verify the ledger row remains with null `call_id` and `test_run_id` and an
  unchanged total. Demonstrate that replacing `left join` with `join` makes the test fail.
- **Acceptance.** Test each refusal in 5.5 at the route. None creates a run or connects to the
  engine. A mock OpenAI server receives nothing.
- **Acceptance.** A `running` row from 8 minutes ago allows the new run and closes the old one as
  `process_restarted`. A 1-minute-old run causes `test_run_busy`.
- **Acceptance.** If the mock server emits `usage` greater than `cost_ceiling_cents`, the run stops
  as `error`/`cost_ceiling` before sending another turn.
- **Acceptance.** Verify that call and test configurations for the same agent differ only by `mode`,
  and show that breaking this rule fails the check. Existing `call-session` tests pass as written.
- **Failure conditions.** The monthly total disagrees with the Costs line sum in any reader, or the
  real call session changes configuration after extracting `session-config.ts`.

**7c. Panel**
- **Acceptance.** An agent editor can create a test in the form without JSON, run it, and see pass
  or fail with expected and actual values side by side. Use component and route tests.
- **Acceptance.** Editing instructions shows the out-of-date notice. Rerunning clears it.
- **Acceptance.** A viewer can see results, has no editor or run buttons, and receives 403 from
  create, edit, and run routes.
- **Acceptance.** The cost notice appears before the first click. For an engine without `textMode`,
  the button is disabled with an explanation. The i18n check passes for all three languages.
- **Acceptance.** Polling stops at `passed`, `failed`, and `error`, including `process_restarted`,
  and the panel stops showing the loading state.
- **Manual acceptance, in the PR.** Include a screenshot showing a failed test.
- **Failure condition.** An operator sees a passing test and assumes live voice behavior is
  verified. The result screen must say that the test checks agent decisions and does not test speech
  recognition or speech output. The help text alone is insufficient.

**7d: Gemini**
- **Manual acceptance, in the PR.** Record M7 and a real run with the configured model, including
  its cost.
- **Acceptance.** Run the same mock-server tests as 7b against Gemini. If it responds with audio,
  record the audio cost in the ledger and show that this engine costs more to test.
- **Failure condition.** An audio response is priced as text in the ledger, understating the monthly
  spend.

<a name="7-o-que-o-ci-não-vê"></a>

## 7. What CI cannot verify

- **Whether tool selection in text mode matches voice mode.** Both references offer text tests
  without claiming that results transfer to voice calls. Show the limitation in the panel,
  explaining that the test checks decisions and leaves speech recognition and speech output
  untested.
- **Run-to-run variability.** A real model is nondeterministic. Retell recommends checking pass
  rates. This design runs a test once per click.
- **Actual cost per run.** CI uses a simulated engine with no cost and a mock server. Section 5.5 is
  an estimate. Only a real-key run in 7b measures cost.
- **Whether the configured Realtime model accepts `output_modalities: ["text"]`.** The mock server
  accepts any modality. Verify with a real key in 7b before opening the PR.
- **M7.** Whether the configured Gemini Live model can respond with text.
- **Test and call configuration parity after adding new `sessionConfig` fields.** The section 5.4
  check compares only fields that already pass through `session-config.ts`.
- **Agreement between monthly total and Costs line sum.** This is verified only for readers in the
  database test. Review the full ledger reader list manually in 7b.

<a name="8-fora-deste-item"></a>

## 8. Out of scope

- Model judges (Vapi's `ai`), simulated caller personas from a model (Retell), and pass rates from
  multiple runs per click.
- Voice testing with synthesized caller speech (option D).
- Running on instruction save. If added, handle it as a separate opt-in request.
- Transferring to another agent within a test. Verify the tool request without changing agents.
- Running tests through a public API or in the operator's CI.
- Keypad-menu tests (`ivr_menus`).

<a name="9-decisão-do-dono-antes-da-7b"></a>

## 9. Owner decision before 7b

A test can spend provider credit with the operator's key. Send the new capability to the owner with
the defaults that apply if no one responds.

- Engine: C (the real voice engine in text mode) or B (the text brain).
- Trigger: only a manual run button.
- Test cost counts toward monthly spend and appears in the ledger.

Part 7a can proceed independently.

**November 22 response.** With authority from the owner on November 21, the roadmap coordinator kept
all three recommendations.

- **Engine.** C, the agent's own engine in text mode. A passing test should provide evidence for the
  model that answers the phone. Like Vapi and Retell, the panel describes the speech recognition and
  speech output limits.
- **Trigger.** Only a button. This avoids spending provider credit without operator action. The
  out-of-date notice tells the operator when another run is needed.
- **Cost.** Include it in the ledger (`source = 'test'`) and monthly limit.

**Approved scope as of November 22.** The coordinator approved only part 7a, which uses the
simulated engine and `pnpm demo` without provider charges. Wait for the owner's decision before
opening implementation tasks for 7b, 7c, or 7d. The 5-working-day rule does not apply. This
specification and the later parts require explicit owner approval before merge.

<a name="10-não-medido"></a>

## 10. Unmeasured

- No tests ran against OpenAI Realtime or Gemini Live. Text mode, cost, and the shape of
  `response.done` without audio were inferred from documentation and code.
- The author reviewed the Vapi and Retell pages on November 21, 2026, without signing up or checking
  product behavior. A Retell forum post reported a real tool call during simulation.
- Section 5.6 derives test permission from the agent route's `configure: true`. The full `handle`
  implementation was not read.
- The author checked only `system/costs/route.ts:35` for `usage_ledger` readers that join to
  `calls`. List the rest in 7b (`apps/panel/src/server/costs.ts`, `calls/route.ts`,
  `calls/[id]/route.ts`, `calls/[id]/transcription/route.ts`, and the `transcribe_call` and
  `classify_call_outcome` routines).
- The current `usage_ledger.source` `check` name (`20261117T081026_analistas.sql:49`) was
  unverified.
- The 30 s deadline, 8 tool calls, 12 turns, 20 tests, 20 retained runs, and 7 min orphan deadline
  are design choices without empirical measurements.
- The section 5.1 SQL was not run. The author checked `on delete set null (test_run_id)` and the
  `usage_ledger_call_or_test` `check` only against PostgreSQL documentation and the
  `agents.analyst_id` precedent. Parts 7a and 7b run the migrations in CI.
- The author did not check whether any current `usage_ledger` row has `source = 'test'` or null
  `call_id`. Existing `check` and `not null` constraints should prevent those states. The new
  `check` would fail during migration if such a row existed.
