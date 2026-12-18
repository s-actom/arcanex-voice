<a name="0016-a-gravação-do-áudio-vem-desligada-de-fábrica"></a>

# 0016: Audio recording starts disabled

- **Status:** Accepted
- **Date:** November 12, 2026
- **Decision maker:** The original project owner chose option B for PR #97. The reply was "Pode seguir sua recomendação nas decisoes em aberto".

<a name="contexto"></a>

## Context

um contribuidor proposed audio recording in PR #97. The session writes one stereo WAV for each
call, with the caller on one channel and the agent on the other. The panel plays it back and
[retention](0014-direitos-de-quem-ligou-pela-tela.md) removes it. Recording works with SIP trunks,
browser calls, and simulated calls.

The initial proposal enabled recording when an existing installation updated. Recording
someone's voice is an organization decision, so enabling it automatically conflicted with
rule 7 of [Governance](../../GOVERNANCE.md). The PR asked the owner to choose the default.

<a name="decisão"></a>

## Decision

Leave recording disabled. Owners and administrators can enable it for their organization from
the panel. Record each change.

1. **Setting.** Place the toggle under **Call recordings**, next to conversation retention.
   Store it as `calls.recording_enabled` in `settings`. An absent value leaves recording off
   and only `true` enables it. Update through `PUT /privacy/recording` with `{ enabled: boolean }`
   validated by Zod. Each change writes `call_recording_changed` to `organization_events` with
   the actor and `{ from, to }`.
2. **Start of call.** The session reads the organization's flag under `withOrg`. With the flag
   off or `RECORDINGS_DIR` missing, no recorder is initialized and no recording buffer is kept
   in memory. A mid-call setting change applies to the next call.
3. **Disk writes.** Write roughly one-second blocks to `<call_id>.wav.part` under a provisional
   WAV header. Keep only the audio that can still change in memory, including the last second
   and agent speech pending playback. On hang-up, update the header lengths and rename to `.wav`.
   Remove the partial file for a failed write or no audio. After a voice process crash, remove
   unfinished files before accepting calls. The first PR #97 draft buffered the whole call and
   copied the accumulated audio as each agent block arrived, adding work to the real-time path
   as calls grew longer.
4. **Disk threshold.** Check free space with `statfs` before opening the file. Below 1 GiB,
   continue the call without recording and emit `recording_skipped` with
   `{ reason: "low_disk", freeBytes, minFreeBytes }`. If the directory is unusable, record
   `{ reason: "unavailable", error }`. Recordings share disk with Postgres. The threshold
   protects database capacity and is about nine hours of audio.
5. **Existing audio.** The toggle leaves existing recordings intact. Conversation retention
   removes them with the transcript, or keeps them indefinitely if unset. The panel states
   this, so the toggle needs no destructive confirmation. See the [confirmation rule](../doctrine/destrutivo-pede-confirmacao.md).
6. **Disk estimate.** The panel reports about 1.9 MB per call minute, calculated from stereo
   audio at 8 kHz and 16 bits, or 32,000 bytes per second. It warns of ongoing growth when
   recording is on and retention is empty.
7. **Export.** `POST /privacy/export` checks for the file and reports `recording: true | false`
   per call. Retention may already have removed it. NDJSON omits audio because base64 would add
   about 2.5 MB per minute to the one-shot text download. Use the call screen for separate audio.

PR #97 by um contribuidor supplied the recorder, audio route, expiration behavior, and Compose
volume. Original commits preserve that attribution.

<a name="alternativas"></a>

## Alternatives

| Alternative | Behavior | Reason for declining |
|---|---|---|
| A. Enable by default, as in PR #97 | Existing installations begin recording after upgrade | Changes how organizations handle caller voice without their decision |
| Installation-wide setting | One environment variable or installer setting | Requires SSH and makes one choice for every organization |
| Separate audio retention | A second retention period for recordings | Text and audio are the same conversation. Two periods could remove one and leave the other. Revisit if requested |
| Audio inside export | Base64 WAV in each call line | Adds about 2.5 MB per minute and requires the browser to build the entire file in memory |

<a name="consequências"></a>

## Consequences

- A mid-call write failure loses the recording, for example if disk fills after the check. The
  original implementation logs it in the voice process without a timeline event.
- Updates leave recording disabled. Release notes tell operators where to enable it.
- `install/backup.sh` saves the database, environment files, and generated trunks. It omits
  `recordings`. Restoring on a different VPS recreates call records without audio. The
  compliance guide describes this.
- Turning recording off keeps older audio. Calls without audio use the call screen's no-recording status.
- The same notice plays whether recording is on or off. The default says the conversation is
  recorded. An operator who records audio checks that their notice explains what they do.

<a name="quando-revisar"></a>

## Review triggers

Revisit if operators request audio-specific retention, audio exports, or adding recordings to
backups. The original review deadline was May 12, 2027.
