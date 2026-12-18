<a name="0014-os-direitos-de-quem-ligou-se-exercem-pela-tela"></a>

# 0014: Manage caller data rights from the panel

- **Status:** Accepted
- **Date:** November 12, 2026
- **Decision maker:** The original project owner approved option A in the decision request for PRs #64 and #66.

<a name="contexto"></a>

## Context

The installation retained caller transcripts indefinitely and had no way to give callers a
copy of their data (compliance item 9.8). um contribuidor proposed server commands to purge
transcripts older than a specified number of days (PR #64) and export a phone number's data in
NDJSON (PR #66).

The proposals provided useful queries, but rule 4 of [Governance](../../GOVERNANCE.md) puts
operator settings in the panel. Client staff typically handle data requests without access to
the VPS. Review also found that the commands crossed organizations without `--organizacao`,
that the proposed `cron` purge had no minimum retention or log, and that exports did not record
who exported whose data.

<a name="decisão"></a>

## Decision

Put retention and caller export in the organization's Settings. Only an owner or administrator
can act, and each action is recorded.

1. **Transcript retention.** An empty value preserves the existing indefinite retention.
   Otherwise, accept 30 to 3,650 days. Run `purge_transcripts` to call `purgeTranscripts` in
   `packages/core`, replace expired `transcript_user` and `transcript_agent` text with
   `{ "purged": true }`, and record `transcripts_purged` with the count. Run on save, then
   schedule each daily run with `run_at` through the queue. An empty value ends the chain.
   Confirm a period that deletes text and explain that existing backups retain copies.
2. **Export by phone number.** Normalize the number with `toE164` and run the query under
   `withOrg`. Download NDJSON containing the organization's calls, their events, and the number's
   do-not-call entry. Expired utterances show the marker. Send the number in the request body
   so it stays out of URLs and request-path logs.
3. **Organization audit trail.** `call_events.call_id` is required, so add `organization_events`
   for events such as `transcript_retention_changed`, `transcripts_purged`, and `caller_data_exported`.
   Use the closed vocabulary in `packages/core` and record the actor and time. Database grants
   let application and system roles read and insert into the log. They cannot edit or delete.
   The panel shows the 50 newest entries.

The export query and marker draw on um contribuidor's work in PRs #64 and #66. The original commits
preserve attribution.

<a name="alternativas"></a>

## Alternatives

| Alternative | Behavior | Reason for declining |
|---|---|---|
| B. Keep server commands and fix the issues in PRs #64 and #66 | Require organization, minimum retention, and a file log | The staff who handle requests often lack VPS access |
| C. Make no change | Retain transcripts indefinitely and handle requests manually | Leaves item 9.8 open and risks exposing another organization's data in a manual export |
| One installation-wide retention period | Choose one period in the installer | Each organization is responsible for its own data |
| Dedicated timer | A daily `setInterval` in `apps/routines` | Queued work already supports `run_at` and survives restarts |

<a name="consequências"></a>

## Consequences

- The original decision left call summaries and tool arguments outside transcript retention.
- Existing backups still contain the text until those backups are discarded. The panel and
  compliance guide explain this.
- The export log retains the exported number in plaintext in the organization database. It
  records who exported it and remains after transcript expiry.
- Export looks up one phone number. Export each number if the caller used more than one.

<a name="emenda-de-2026-11-14-o-resumo-entra-no-prazo"></a>

### Amendment on November 14, 2026: include call summaries

[Issue #138](https://github.com/DeskLabs-OpenSource/DeskVoice/issues/138) arose during review of
PRs #133 and #134. Summaries could quote the caller on lines starting with "Cliente: …". That
text persisted after the transcript was removed. The original summary exclusion was superseded.

- **Purge summaries with the same call's transcript.** `purgeTranscripts` replaces
  `calls.summary` with `PURGED_SUMMARY_TEXT` for calls that began before the cutoff, matching
  the date rule for other conversation content in `outcome_evidence` and `analysis`. Keep the
  call record.
- **Count utterances and summaries.** `transcripts_purged.count` includes both categories. Skip
  already replaced summaries and preserve the marker on summaries removed by caller erasure.
- **Explain the replacement.** The call screen identifies summaries removed by retention. The
  privacy screen and compliance guide do the same. Tool arguments remain outside the period.
- **Keep export behavior.** Include the summary while it exists. After expiration, include the
  marker, as for expired utterances.

<a name="quando-revisar"></a>

## Review triggers

Review if operators request expiration of tool arguments or a separate retention period for
organization events. The original review deadline was May 12, 2027.
