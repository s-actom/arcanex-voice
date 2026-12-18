<a name="revisão-fria-do-deskvoice-v0500"></a>

# Independent review of ARCANEX Voice v0.50.0

The project maintainer asked a new agent without implementation context to review against phase 7 of
the Factory method and `conformidade.md`. It read a clean checkout of `v0.50.0`, commit `b11dea1b`
(`chore(release): 0.50.0`), on 26/11/2026. No files were edited, no server was accessed, and Docker
was not started.

**Three security findings are omitted.** Under [`SECURITY.md`](../../SECURITY.md), two important
findings and one suspicion went to GitHub private reporting with evidence and steps. The numbering
and totals below exclude them. This is the reviewer's report with those items omitted.

<a name="1-veredito"></a>

## 1. Verdict

**Release with reservations.** The reviewer found no blocker under the requested criteria:

- the standard one-line installer worked;
- no cross-organization data exposure was observed;
- the monthly cap applied at all four entry points and failed closed;
- outbound calls went through policy.

The reservations fell into three groups.

- **A legal control weaker than documented.** The voice model speaks the recording notice, and
  callers can interrupt it even though the system always writes the evidence event.
- **Audit gaps for sensitive actions.** Removing a do-not-call number leaves no actor record, and
  outbound calls omit the requester.
- **Gaps in spend control and server operations.** Post-call work omits the monthly cap. One
  transcription cost is unmeasured. Backups are unscheduled. A cross-version migration to another
  server can fail late.

Item 3.1 was closest to a blocker, especially if operators enable outbound calls.

<a name="2-bloqueadores"></a>

## 2. Blockers

None.

The recording notice in 3.1 came close and heads the important findings. The system attempts the
notice on every call, outbound calls default to off, and carrier inbound was marked "aguardando
prova real". It would block a release claiming guaranteed playback or intended for outbound use.

<a name="3-importantes"></a>

## 3. Important findings

<a name="31-o-aviso-de-gravação-pode-não-chegar-a-quem-ligou-e-o-evento-que-o-prova-é-gravado-sempre"></a>

### 3.1 The recording notice may be inaudible even though its evidence event is always written

**Finding**

The voice model receives the notice as an instruction and the callee can interrupt it. The system
still records `recording_notice` on answer regardless of what plays.

The doctrine and compliance guide promise more:

- `docs/doctrine/ligacoes-de-saida.md:58-61`: "A chamada começa com o aviso de que a conversa é
  registrada. O aviso é um evento na linha do tempo [...] o que permite conferir depois que ele
  foi dado."
- `docs/guides/conformidade-brasil.md:147`: "Aviso de gravação | Informa, no início, que a
  conversa é registrada | Sempre".
- `.agents/skills/deskvoice-operar/SKILL.md:97`: "`recording_notice` | O aviso de gravação foi
  falado".

**Evidence**

- `apps/voice/src/call-session.ts:2091` writes
  `event("recording_notice", { text: recordingNotice })` in the same `Promise.all` as answer, before
  any notice audio.
- On outbound calls, `apps/voice/src/call-session.ts:2099-2102` calls `session.say(recordingNotice)`
  immediately after answer.
- For OpenAI Realtime, `say` prompts the model.
  `packages/voice-engine/src/engines/openai-realtime.ts:551-554` includes ``instructions: `Say
  exactly the following to the caller, in ${config.language}, without adding anything:
  "${text}"` ``. This text is translated into the agent's language.
- The same session supports reply interruption on user speech in `openai-realtime.ts:143`:
  `turn_detection: { type: "semantic_vad", ..., interrupt_response: true }`.
- Gemini Live also sends `say` through the model at `gemini-live.ts:591-592`, with
  `realtimeInput: { text: literalSpeech(...) }`.
- Recording opens before the notice at `call-session.ts:1999` (`openRecording`), so the callee's
  "alô" can be recorded before they hear any notice.

**Who is affected**

Any organization that records calls, especially outbound calls where the callee's "alô" coincides
with notice playback. An audit timeline can say "aviso dado" without proving the caller heard it.

**How to verify**

The source above shows the recording notice event is independent of playback. The review describes
an outbound conversation where ordinary overlapping speech ("alô, quem é?") could leave an
incomplete `transcript_agent` notice alongside a complete `recording_notice` event.

<a name="32-tirar-um-número-da-lista-de-não-ligar-não-deixa-registro-e-quem-fez-a-ligação-de-saída-também-não"></a>

### 3.2 Do-not-call removals and outbound call requesters lack attribution

**Finding**

The doctrine describes do-not-call as "quem pediu para não ser chamado não é chamado". The release
under review behaved as follows:

- removing a number deleted the row without an audit entry;
- installation support was allowed to remove it;
- a dashboard outbound call did not retain the user who requested it.

Together, the gaps leave no attribution if an opt-out is removed and a call follows.

**Evidence**

- `apps/panel/src/app/api/v1/do-not-call/route.ts:23-24` contains
  `if ((await q.exec("delete from do_not_call where e164 = $1", [body.number])) === 0) throw notFound();`.
  Neither `DELETE` nor `POST` calls `recordOrgEvent`.
- `fences/support-session-routes.ts:110` contains
  `allow("do-not-call", "DELETE", "tira número da lista de não ligar")`. Line 106 also allows
  `calls/outbound`.
- The outbound body at `apps/voice/src/internal-api.ts:54` is
  `z.strictObject({ organizationId, agentId, toE164 })`, without `userId`, unlike browser calls or
  recording pause.
- Neither the call `insert` nor `call_refused` saves the requester at
  `apps/voice/src/outbound.ts:50-56`.

**Who is affected**

The organization owner and anyone responsible for responding to opt-out complaints, especially in
installations with multiple customers and support sessions.

**How to verify**

The review compared attribution in `organization_events`, the installation audit, and `calls`. The
do-not-call removal had no audit row, and outbound rows could not distinguish the requesting users.

<a name="33-o-trabalho-pago-depois-da-ligação-ignora-o-teto-de-gasto-do-mês"></a>

### 3.3 Paid post-call work ignores the monthly cap

**Finding**

The cap refuses a new call at all four entry points. Outcome classification, analysis, automatic
transcription, and the "Transcrever" action check only the agent's per-call cap, allowing new
charges after the organization reaches its monthly budget.

`apps/panel/src/i18n/pt-BR/installation.ts:68` says "No teto, toda ligação nova é recusada".
Operators may read that as a cutoff for new spending.

**Evidence**

These paths do not call `spendCapReached`:

- outcome and analysis at `apps/routines/src/routines/classify_call_outcome.ts:290` and `:343`;
- automatic transcription: `apps/routines/src/routines/transcribe_call.ts:138`;
- the dashboard button at `apps/panel/src/app/api/v1/calls/[id]/transcription/route.ts:176`.

`spendCapReached` appears at call entry points, agent tests, and callback.

**Who is affected**

Operators using the monthly cap as a customer budget.

**How to verify**

The audit identifies manual transcription as a path that can still send a request and create a
ledger entry after the monthly cap, if the call remains within the agent cap and has a recording but
no transcript.

<a name="34-a-transcrição-de-quem-ligou-no-motor-openai-realtime-não-é-medida"></a>

### 3.4 OpenAI Realtime caller transcription is not metered

**Finding**

Each OpenAI Realtime session requests separate transcription with `gpt-4o-mini-transcribe`. Its
usage is absent from the ledger, call cap, and monthly cap. This is the engine the README identifies
as verified on a real installation.

**Evidence**

- `packages/voice-engine/src/engines/openai-realtime.ts:517-518` requests
  `transcription: { model: TRANSCRIBE_MODEL, ...`. The constant is on line 135.
- Line 208 validates the completion event without `usage`:
  `z.object({ type: z.literal("conversation.item.input_audio_transcription.completed"), transcript: z.string() })`.
  Lines 444–445 emit only the text.
- The meter sees only `response.done` (lines 465–467).
- `TRANSCRIBE_PRICING` at lines 152–158 gives the relevant price but is used only for recording
  transcription.
- The project design includes the price in "US$ 0,003/min [...] (é o que roda hoje)" at
  `docs/specs/2026-11-14-transcricao-pura.md:124`.

**Who is affected**

Any OpenAI Realtime call. The cost is small but violates "todo custo é medido" (antipattern 14 in
`AGENTS.md`) and is absent when checking the provider invoice.

**How to verify**

Review the `input_audio_transcription.completed` handler. It does not read usage.

**Caveat**

Separate billing comes from the project's own design. The reviewer did not check the provider
pricing page again.

<a name="35-teto-de-custo-por-ligação-igual-a-zero-quer-dizer-sem-teto-e-nenhuma-tela-diz-isso"></a>

### 3.5 A zero call spending cap means unlimited, which the dashboard does not explain

**Finding**

The agent form accepts zero and the session treats it as "sem teto". The dashboard says "Teto de
custo, em dólares" and "Ao atingir um dos limites, o agente avisa quem está na linha e encerra". An
operator entering 0 or 0.004 (rounded to 0) can expect a spending stop.

The cost guide says "O pior caso de gasto simultâneo passa a ser o teto por chamada vezes esse
limite". That estimate does not bound an agent with a zero cap.

**Evidence**

- `apps/panel/src/server/shapes.ts:58`: `costCeilingCents: z.number().int().min(0)`.
- `apps/voice/src/call-session.ts:692-695` documents "Zero é \"sem teto\"".
- `apps/panel/src/i18n/pt-BR/agents.ts:148,152`.
- `docs/guides/custos.md:146`.

New agents default to US$5 in `db/migrations/20261110T230000_foundation.sql:100`.

**Who is affected**

Operators who zero the field expecting a spending stop. The duration limit still applies, up to 2
hours.

**How to verify**

A zero-valued cap takes the uncapped path, so the call may reach its duration limit without ending
on cost.

<a name="36-o-backup-não-é-agendado-e-agendá-lo-exige-editar-um-arquivo-por-ssh"></a>

### 3.6 Backups are unscheduled and require an SSH edit to automate

**Finding**

Installation schedules the update agent. The only backup scheduling instructions use manual
`crontab -e`, and health does not warn about a missing recent backup.

This conflicts with three statements:

- the README says "Nenhum recurso exige SSH para ser ligado" (`README.md:69`);
- `AGENTS.md` says "Nada que exija editar arquivo à mão na VPS entra";
- Conformance item 11.2 says no step requires editing a file.

An operator who never opens `install/README.md` relies on backups created during updates.

**Evidence**

- `install/backup.sh:16`: "Agendar todo dia às 3h: crontab -e → 0 3 * * * ...".
- `install/README.md:65` and `:341-342`.
- `install/_common.sh:804-876` schedules only `deskvoice-agent`, with no `backup` task.
- `install/healthcheck.sh` mentions backups only in the disk check (`:356-357`).

**Who is affected**

All fresh installations.

**How to verify**

The reviewer cites `ls /etc/cron.d` and `systemctl list-timers`: only the agent is scheduled.

<a name="37-trocar-de-servidor-com-um-backup-de-versão-anterior-falha-na-última-conferência-já-depois-da-troca-e-deixa-os-serviços-parados"></a>

### 3.7 Restoring an older release's backup on a new server can fail after database replacement and leave services stopped

**Finding**

With `--with-config`, `restore.sh` runs migrations before comparing final counts. An older backup
can gain rows in `schema_migrations`, which is counted, and possibly other tables. The different
counts cause "Depois da troca, o banco não bate com o backup" after database replacement, before
dashboard, voice, and routines are restarted.

The restored database is already in place and the old one is retained. The error stops the operation
and asks for help with services offline.

**Evidence**

- `install/restore.sh:114-117`: `&& dc run --rm migrate`.
- The count occurs afterward, at `:121-127`.
- `install/_common.sh:776` counts all base tables in schema `public`.
- `packages/core/src/migrate.ts:52`: `insert into schema_migrations`.

**Who is affected**

Operators following "Trocando de VPS" (`install/README.md:336`) to install the latest release on a
new server and restore an older backup. The same README says at line 176 that this path was still
unverified.

**How to verify**

An actual PostgreSQL run would be needed. The ordering is visible at `restore.sh:102-127`, and the
kit's mocked Docker tests do not expose this behavior.

<a name="38-se-as-imagens-não-baixam-nada-foi-alterado-só-vale-para-as-três-imagens-do-deskvoice"></a>

### 3.8 "Se as imagens não baixam, nada foi alterado" covers only the three ARCANEX Voice images

**Finding**

`update.sh` pulls ARCANEX Voice images and enabled WhatsApp images first. New pinned PostgreSQL,
Asterisk, or Caddy images are pulled on `up` after migrations. A network failure then triggers full
rollback with database restore. This conflicts with two statements in `install/README.md`:

- line 87: "Se as imagens não baixam, para sem alterar nada";
- line 459: "nada foi alterado [...] com o banco intocado".

**Evidence**

- `install/update.sh:257`: `dc pull -q $APP_SERVICES`. Lines 268 and 275 handle waha and
  wacalls.
- `:293`: `dc run --rm migrate`.
- `:297`: `dc up -d --remove-orphans || roll_back ...`.
- `install.sh:535` pulls everything in advance, unlike `update.sh`.

**Who is affected**

Updates that change a third-party image.

**How to verify**

`grep -n pull install/update.sh` shows no early pull for PostgreSQL, Asterisk, or Caddy.

<a name="4-menores"></a>

## 4. Minor findings

1. **The second README installation command stops on a normal clone.**
   - `README.md:60` says "O mesmo resultado, passo a passo: git clone ... && cd ARCANEX Voice && bash
     install/install.sh". A regular clone checks out `main`.
   - `install/install.sh:246-250` stops unless the checkout is at the latest tag.
   - The error gives the correct `git checkout` and `get.sh` handles it automatically. After `main`
     advances, the published manual command does not produce "o mesmo resultado".
2. **The 0.50.0 pipeline says "Pronto nesta organização", but the component selection path is
   undocumented.**
   - `README.md:157` says "gravada pela API do agente, no campo `pipeline`".
   - There is no general API token. The only `Bearer` authentication the reviewer found was for the
     update agent at `apps/panel/src/server/update.ts:124-125`.
   - No guide or skill explains how to make that request. It is absent from `docs/guides/voz.md`.
   - `ROADMAP.md:26-27` notes that an incorrect field name can return "ok" without saving the
     setting.
   - Dashboard text is at `apps/panel/src/i18n/pt-BR/agents.ts:61`.
3. **The cost guide omits the monthly spending cap and non-voice costs.**
   - "Como o ARCANEX Voice limita" in `docs/guides/custos.md:130-153` lists only agent limits,
     concurrency, and the outbound daily cap.
   - No guide in `docs/guides/` mentions the monthly cap.
   - It also omits brain providers, ElevenLabs, TypeSafe, analysis, transcription, and agent tests.
     This fails conformance item 2.8.
4. **`SECURITY.md:98-99` contradicts the README.** It says "Nenhuma atualização pela tela rodou de
   ponta a ponta numa instalação real". `README.md:178` and `docs/fundacao/instalacao-real.md:156`
   and `:213` record two such updates.
5. **`ARCHITECTURE.md:45` is stale about WaCalls.** It says "Nesta versão só conecta o número: o
   atendimento chega na fatia seguinte" and locates the settings under "Configurações → Ligação pelo
   WhatsApp". Answering was verified (`README.md:160`) and the block moved to "Linha telefônica" in
   0.46.0.
6. **Three statements in `ROADMAP.md` are stale.**
   - Line 25 says "Aviso de gravação antes da saudação (hoje sai logo depois)".
     `apps/voice/src/session-config.ts:28` already puts the notice first.
   - Lines 31–32 and 38 put pipeline and WhatsApp calling in the future.
   - `README.md:195` says "várias empresas na mesma tela" is unavailable despite an installation
     area with an overview of multiple organizations.
7. **The README's "contatos com fora" list is incomplete.**
   - `README.md:290-314` omits the WaCalls image the update agent pulls from `ghcr.io` when
     installing WhatsApp calling.
   - It omits brain providers (Anthropic, DeepSeek, OpenRouter, and Gemini) that read transcripts
     when selected for analysis or pipeline.
   - It also omits TypeSafe and ElevenLabs.
   - External transcription and voice require confirmation naming the provider
     (`apps/voice/src/call-session.ts:1393-1400`), as do speech filtering and analysts. Pipeline
     brains read the conversation without a `consent` field for `brain`. The reviewer found no
     doctrine requiring it, but the controls differ.
8. **`create-owner` starts an organization without the installation outbound lock.**
   - Only `addOrganization` copies installation limits (`packages/core/src/limits.ts:268-270`).
     Without a limits row, it reads `outboundAllowed: true` (`:47`).
   - `README.md:179` says the new organization "nasce [...] com a saída bloqueada".
   - The organization's own policy still defaults to off, so it cannot make calls by default.
9. **The outbound check is narrower than the design claims.**
   - `fences/outbound-requires-policy.test.ts:13-14` looks for `.originate(` in a file without
     `checkOutboundAllowed`.
   - It does not comprehensively follow indirect call sites or check the dialplan under
     `deploy/asterisk/`. Examples cited in the review are `const { originate } = ari`,
     `ari["originate"]`, and direct ARI `fetch`.
   - The check header acknowledges part of this. The design at
     `docs/specs/2026-11-10-fundacao-design.md:67` claims it proves "quem origina chamada passa por
     `checkOutboundAllowed`".
   - In the reviewed revision the only real `originate` call remains behind policy, as shown by
     `apps/voice/src/outbound.ts:48` and `:68`.
10. **The documented "sem SQL fora de `packages/core`" rule is broader than the repository check.**
    - `docs/doctrine/isolamento.md:38` and `AGENTS.md:199` state the rule.
    - `fences/no-raw-sql-outside-core.test.ts` rejects importing `pg` or calling `.query(`. Hundreds
      of `q.one/many/exec` calls contain SQL in `apps/`.
    - RLS enforces organization isolation. The documentation and check still disagree.
11. **The foundation migration comment promises more than `SECURITY.md`.**
    - `db/migrations/20261110T230000_foundation.sql:9-11` claims an injected organization query
      cannot reach other organizations.
    - `SECURITY.md:72-76` documents that the organization variable used for RLS is mutable through
      `set_config('app.organization_id', ...)` if query injection occurs.
    - Also, `app.env` gives the cross-organization system role connection to all three processes
      (`install/_common.sh:232-233`).
12. **The "O que o CI reprova" section in `AGENTS.md` overstates its coverage.**
    - "Instalação nova e atualização a partir da última versão" describes a migration test
      (`.github/workflows/ci.yml:141-158`) against a database with one row in `organizations`
      (`.github/scripts/upgrade-from-last-release.ts:26`).
    - The installation job uses `--build` (`ci.yml:314`), so CI does not exercise standard
      release-tag selection, pulls of published images, `update.sh`, rollback, or backup and restore
      on real PostgreSQL.
    - `SECURITY.md:94-99` and antipattern 8 acknowledge some of these gaps.
13. **`install/README.md` omits some essential health checks.**
    - "Módulos SIP" is essential (`install/healthcheck.sh:107` and `:120`). It can exit 1 and
      trigger rollback, but does not appear at `install/README.md:83` or `:322-323`.
    - The code 2 list also omits "Ligação pelo WhatsApp" (`healthcheck.sh:302-310`).
14. **The README capability table omits installation support audit.** Support access exists through
    `apps/panel/src/app/api/v1/installation/organizations/[id]/support/route.ts` and records events
    on both sides, but the README does not list it.
15. **Rollback loses data entered after the update starts.** The backup runs at
    `install/update.sh:111` and applications keep serving until `:292` after image pulls. The
    updater discloses "Nada se perdeu além do que entrou durante a tentativa" at `:165`; the window
    includes downloads.

<a name="5-suspeitas-não-confirmadas"></a>

## 5. Unconfirmed concerns

All were based on source inspection without execution.

- **The recording notice may follow the agent's initial reply.** In outbound OpenAI calls the callee
  saying "alô" can trigger a model reply before `say` runs, which would then queue the notice
  (`openai-realtime.ts:389-396`).
- **Pipeline transcription may undercount usage**
  (`packages/voice-engine/src/transcribers/openai.ts`):
  - an item marked `.failed` does not emit usage (`:165-171`);
  - an item with neither `usage` nor speech timing is unmetered (`:216-221`);
  - pending items are discarded on close (`:224-233`).
- **Classification may exceed the call cap.** It checks prior spending rather than the next request
  (`classify_call_outcome.ts:340-342`). The pre-request check in pipeline covers the brain but not
  synthesis (`pipeline.ts:628-640`).
- **Dropped-call WhatsApp messages may not recheck do-not-call at send time**
  (`apps/routines/src/routines/deliver_notification.ts:70-104`). The original check runs during
  review.
- **Changing a line's caller ID may reset its daily cap.** The count uses `from_e164`
  (`apps/voice/src/outbound-policy.ts:76`), and the line form can edit that value
  (`apps/panel/src/app/api/v1/trunks/[id]/route.ts:55`).
- **No shared lock covers `update.sh`, `restore.sh`, and `install.sh`.** Only `agent.sh` and
  `backup.sh` use locks. A terminal update could overlap one requested by the dashboard.
- **The owner password from `--answers` remains in child process environments** until
  `install.sh:388`, including for Docker and public-IP discovery. As the README states, it is never
  passed in arguments.
- **Backup suppresses Asterisk configuration copy errors:** `install/backup.sh:84` uses `|| true`.

<a name="6-o-que-li-e-o-que-não-li"></a>

## 6. Review scope

**Read in full**

- `AGENTS.md`, `README.md`, `ARCHITECTURE.md`, `install/README.md`;
- `conformidade.md` and chapter 7 of the method;
- `CHANGELOG.md` for 0.45.0 through 0.50.0;
- `SECURITY.md` ("Limites conhecidos"), `ROADMAP.md` through "A seguir", and part of
  `docs/doctrine/ligacoes-de-saida.md`;
- parts of `docs/guides/conformidade-brasil.md` and the voice AI and limits sections of
  `docs/guides/custos.md`.

**Source inspected**

- Call session startup, recording notice, call cap, and pipeline in selected parts of
  `call-session.ts`, plus `session-config.ts`, `pipeline-choice.ts`, and `server/pipeline.ts`;
- OpenAI and Gemini `say` handlers;
- `outbound.ts` and the daily cap query in `outbound-policy.ts`;
- `erasures.ts`, which covers events containing text including those from 0.50.0;
- settings route and key storage;
- fail-closed approval default;
- WhatsApp monthly cap entry point;
- `restore.sh` replacement and verification, `update.sh` downloads, migration, and startup,
  `install.sh` version gate, and `table_counts`;
- outbound policy, secret column, and single event writer checks;
- CI installation job.

**Four independent reviewers worked in parallel** on narrow scopes without the primary reviewer's
hypotheses:

- cost and spending caps;
- outbound calls;
- cross-organization isolation;
- installation kit.

The primary reviewer confirmed each finding included in sections 3 and 4 against source. Items
without confirmation remained in section 5.

**Tests run by the reviewers**

- `fences/outbound-requires-policy.test.ts`: 2/2 passed.
- `system-access-is-allowlisted`, `no-raw-sql-outside-core`, and `every-table-has-organization-id`:
  7/7 passed.
- `install/test/run.sh` with backup (68), update (220), get (24), version (159), and install-entry
  (65) filters all passed.

No `*.db.test.ts` ran because they require Docker.

**Outside the reading scope**

- Dashboard screens other than the cited dictionaries;
- full Gemini Live engine implementation;
- tools in `packages/tools` other than approval;
- routines other than those cited;
- ARCANEX CRM connector (0.49.0);
- Laya;
- `docs/specs` beyond selected excerpts;
- English and Spanish READMEs beyond the pipeline row;
- the full installation skill;
- individual UI test lines.

The reviewer sampled the README evidence column and located the claimed "teste de tela do CI" tests
under `apps/panel/test/e2e/`, including pipeline, multiple organizations, overlapping ranges,
callback and WhatsApp follow-up, installation area, vocabulary, environment, menu, number erasure,
notes, and history. No discrepancy was found in the sample. The user-facing "sonda de dois casos"
agent test probe (`README.md:170`) was absent from the repository, so the repository alone could not
reproduce it.

**Not exercised**

- The dashboard was not opened in a browser.
- The installer was not run.
- No calls were placed.

This review does not replace a real installation and use by the owner.
