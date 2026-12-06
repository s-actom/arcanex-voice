import type { Pool, QueryResultRow } from "pg";

/** Injectable clock. Product code gets a `Clock` instead of calling `new Date()` directly. */
export interface Clock {
  now(): Date;
}

export interface Db {
  /** Pool for the application role (`deskvoice_app`), subject to RLS. */
  pool: Pool;
  /**
   * Pool for the system role (`deskvoice_system`), which spans organizations. Only `withSystem`
   * uses it.
   */
  systemPool?: Pool;
  close(): Promise<void>;
}

/**
 * Organization-scoped query, available in `withOrg`, or in `withSystem` for the few
 * cross-organization operations such as sign-in, the queue, and call routing.
 */
export interface OrgQuery {
  organizationId: string;
  many<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<T | null>;
  exec(sql: string, params?: unknown[]): Promise<number>;
}

export const CALL_EVENT_KINDS = [
  "call_started",
  "call_answered",
  "recording_notice",
  "transcript_user",
  "transcript_agent",
  // The caller's transcript repeated the agent's vocabulary and was removed from the conversation.
  // Record `{ reason, words }` without text (DESA-588).
  "transcript_discarded",
  "transcription_failed",
  "tool_called",
  "tool_result",
  "tool_cancelled",
  "approval_requested",
  "approval_decided",
  "human_notified",
  "dtmf_sent",
  "transfer_started",
  "transfer_completed",
  // Nobody answered the transfer, and the call returned to the agent (Vapi, slice 5a).
  "transfer_returned",
  "agent_handoff",
  "engine_failed",
  "engine_resumed",
  "turn_latency",
  "call_refused",
  // A WhatsApp call spent 10 s connected without a nonzero audio sample from the caller (DESA-591).
  "caller_audio_missing",
  "voicemail_left",
  "voicemail_failed",
  "cost_ceiling_reached",
  "recording_skipped",
  "recording_failed",
  "recording_saved",
  "recording_paused",
  "call_ended",
  "task_queued",
  "task_finished",
  "follow_up_created",
  "follow_up_assigned",
  "follow_up_closed",
  "outcome_not_classified",
  "call_analyzed",
  "analysis_not_done",
  "caller_unanswered",
  "caller_idle",
  "memory_loaded",
  "caller_speech_read",
  "analyst_read",
  "analyst_guidance",
  "analyst_guidance_leaked",
  "drop_follow_up",
  "drop_follow_up_result",
  "ivr_started",
  "ivr_option_chosen",
  "ivr_no_choice",
  "ivr_failed",
  "ivr_ended",
  "webhook_delivered",
  "webhook_failed",
  "crm_note_sent",
  "crm_note_failed",
  // The connector is no longer `deskcomm` with a CRM, so the setting counts as disabled and nothing
  // was sent.
  "crm_note_skipped",
  "transcriber_failed",
  // A pipeline engine component (R5) failed without ending the call, either a brain request or a
  // transcription warning.
  "pipeline_turn_failed",
  // Time for a turn the pipeline engine answered (R5, slice 3c-1). One entry per turn, with numeric
  // values only.
  "pipeline_turn_latency",
] as const;

export type CallEventKind = (typeof CALL_EVENT_KINDS)[number];

/**
 * Which turn was open when the caller hung up. Write to `call_ended.openTurn` only for
 * `caller_hangup` (dropped-call follow-up design, section 3.1). `null` means the turn was closed,
 * as when someone says goodbye and hangs up.
 */
export const OPEN_TURNS = ["agent_speaking", "caller_waiting", "tool_running"] as const;
export type OpenTurn = (typeof OPEN_TURNS)[number];

/**
 * What to do when a call drops, per agent (`agents.drop_follow_up`). The database accepts all four
 * modes. The design introduced `whatsapp` in slice 2 and reserved `call_back` for slices 3 and 4.
 * The route refused it until those slices were available.
 */
export const DROP_FOLLOW_UP_MODES = ["off", "task", "whatsapp", "call_back"] as const;
export type DropFollowUpMode = (typeof DROP_FOLLOW_UP_MODES)[number];

/**
 * Notification recipient (`notifications.audience`): the team, as before, or the caller for a
 * dropped-call message in `whatsapp` mode. Deletion at the data subject's request clears `target`
 * for `caller` notifications.
 */
export type NotificationAudience = "team" | "caller";

/**
 * Audited organization actions outside calls (`organization_events`). Like call event types, this
 * list is closed. Add new types here.
 */
export const ORG_EVENT_KINDS = ["transcript_retention_changed", "transcripts_purged", "caller_data_exported", "call_recording_changed", "caller_data_erased", "caller_recordings_erased", "share_created", "share_downloaded", "share_revoked", "caller_notes_purged", "caller_notes_retention_changed", "caller_notes_deleted", "caller_memory_changed", "analyst_provider_confirmed", "organization_created", "organization_renamed", "decision_model_provider_confirmed", "synthesizer_provider_confirmed", "transcriber_provider_confirmed", "organization_suspended", "organization_reactivated", "support_access_started", "support_access_ended"] as const;

export type OrgEventKind = (typeof ORG_EVENT_KINDS)[number];

export type CallStatus = "ringing" | "in_progress" | "transferred" | "completed" | "failed" | "refused";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type ApprovalOutcome = Exclude<ApprovalStatus, "pending">;

export interface ClaimedTask {
  id: string;
  organizationId: string;
  callId: string | null;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface Config {
  databaseUrl: string;
  /** System-role connection (`deskvoice_system`) for `withSystem` and the queue. */
  systemDatabaseUrl: string;
  /** Schema-owner connection, supplied only to the migration command. */
  migrationDatabaseUrl?: string;
  secretKey: Buffer;
  publicUrl: string;
  ariUrl: string;
  ariApp: string;
  ariUsername: string;
  ariPassword: string;
  audioSocketPort: number;
  panelPort: number;
}
