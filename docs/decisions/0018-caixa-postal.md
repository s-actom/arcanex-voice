<a name="0018-a-caixa-postal-grava-o-recado-depois-de-um-aviso-e-só-com-a-gravação-ligada"></a>

# 0018: Voicemail requires a recording notice and enabled call recording

- **Status:** Accepted, effective when the implementation PR merged into `main`
- **Date:** November 15, 2026
- **Decision maker:** The original project owner approved choices 1A, 2A, 3A, 4B, and 5A for
  issue #172 and PRs #184 and #231. The reply was "Pode seguir com sua recomendação em todos docs de decisao abertos".

<a name="contexto"></a>

## Context

Inbound calls went unanswered when the number had no agent or its agent was disabled. The system
refused the call and lost the message. um contribuidor proposed voicemail and four decisions in
issue #172. Review added a fifth. PR #184 implemented the session that plays a notice, records,
and hangs up, without routing calls to it. PR #231 added `inbound.ts` handling, the voicemail
session, the recordings directory, and the panel. It initially played only a beep and used a
separate switch that could record even when call recording was off.

Voicemail needs to respect the organization's recording default. See [0016](0016-gravacao-desligada-de-fabrica.md).
Answering to record a message can also incur carrier charges for an inbound call that was
previously refused without charge.

<a name="decisão"></a>

## Decision

1. **Play a prerecorded notice (1A).** Play the notice and a beep in Brazilian Portuguese,
   English, or Spanish, according to `voicemail.language` under call settings. The default is
   `pt-BR`. The original Portuguese wording is "No momento, ninguém pode atender. Esta ligação será gravada. Deixe o seu recado depois do sinal."
   Operators cannot edit it from the panel. The files are in `apps/voice/assets/voicemail-notice/`,
   generated with Piper and freely licensed voices by `scripts/aviso-da-caixa-postal/gerar.sh`.
   See [third-party notices](../../CREDITS.md).
   - Queue the notice in 20 ms frames. Wait for `drained` before recording caller audio, so
     earlier caller speech is excluded.
   - Start `voicemail.max_seconds` after the notice. It accepts 5 to 300 seconds and defaults to 60.
   - Store the notice on the recording's agent channel as evidence of what the caller heard.
2. **Use the agent's key for transcription (2A).** Queue the usual call summary. When both
   automatic transcription (`calls.auto_transcription_enabled`) and transcription permission
   (`calls.transcription_enabled`) are on, send the recording to the engine provider for the
   disabled agent attached to the number. If the number has no agent, there is no key. The
   timeline says why the message remains audio only.
3. **Give voicemail its own concurrency cap (3A).** Recording costs no AI usage and does not
   occupy a conversation slot. Concurrent voicemails use a separate cap with the same value as
   `inbound.max_concurrent_calls`. A caller over the cap gets busy. This bounds concurrent audio
   channels and files. Set `calls.voicemail` at creation to distinguish the two counts.
4. **Store audio unencrypted in this phase (4B).** Use the same `recordings` volume as call
   recordings. Disclose storage behavior in the compliance guide.
5. **Use the organization's recording flag (5A).** If `calls.recording_enabled` is off, refuse
   the call as before. Keep a separate `voicemail.enabled` toggle, disabled by default because
   answering may incur a charge. The panel explains both flags and warns if voicemail is on
   while recording is off.

Review of PR #231 added a panel notice for a new message, a call answered without a message, or
a recording failure. It also queues the summary used for WhatsApp notification to the owner.
Review of PR #184 named the duration `recordedSeconds`, which includes silence. The routing,
session, and panel were contributed by um contribuidor in PR #231, following issue #172 and PR #184.

<a name="alternativas"></a>

## Alternatives

| Choice | Alternative | Reason for declining |
|---|---|---|
| 1 | B. Synthesize operator-configured notice text | Requires a provider and key for a feature meant to work when no agent answers, and would cost money on each call |
| 1 | Only a beep, as in PR #231 | Records without stating that recording is in progress |
| 2 | B. Add an organization transcription key | Adds configuration and a key for numbers that have no agent |
| 3 | B. Count voicemail against active conversations | Prevents callers leaving a message when the conversational limit is full |
| 3 | No voicemail cap | A burst of calls opens an audio channel and file per call |
| 4 | A. Encrypt the original voicemail format | Adds work while recording and a key to back up and restore. Other recordings were already unencrypted |
| 5 | B. Allow voicemail independently of recording | Could record audio even when the organization's recording switch was off |

<a name="consequências"></a>

## Consequences

- Enabling recording for voicemail also enables recording for conversations.
- An answered inbound call can incur carrier charges. Updates leave voicemail disabled until
  the operator chooses it.
- To change the fixed wording, regenerate the assets in all three languages and open a PR.
- Automatic transcription receives the notice on the agent channel and logs it as agent speech.
- The call screen's **Transcribe** action uses the recorded call engine. Voicemail has no
  recorded engine, so that action refuses it. Automatic transcription uses the assigned agent.
- WhatsApp calls still refuse when no agent answers. Their audio comes from the WhatsApp provider,
  so voicemail on that channel would be separate work.
- No real SIP trunk call exercised voicemail before this decision. The tested transport played
  the notice for its actual duration.

<a name="quando-revisar"></a>

## Review triggers

Revisit when a different notice or language is requested, when recordings use encryption at
rest, or when WhatsApp voicemail is introduced. The original review deadline was May 15, 2027.
