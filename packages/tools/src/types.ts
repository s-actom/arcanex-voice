import type { ApprovalOutcome, Clock, OrgQuery } from "@deskvoice/core";
import type { ZodType } from "zod";

export interface ToolContext {
  organizationId: string;
  callId: string;
  agentId: string;
  /**
   * Language of the agent for the current segment (`agents.language`), also sent to the engine. It
   * selects the language for `say` and for text ready to read aloud, such as a calendar time.
   */
  language: string;
  q: OrgQuery;
  clock: Clock;
  telephony: {
    /** `false` means this call channel has no transfer destination, as on a WhatsApp call. */
    canTransfer: boolean;
    transfer(toE164: string): Promise<void>;
    /**
     * Presses keys on the remote menu. WhatsApp calls omit this operation so the tool refuses.
     * Simulated calls expose it and only record the keys.
     */
    sendDtmf?(digits: string): Promise<void>;
    /** With `farewell`, the agent says goodbye before hanging up. */
    hangup(farewell?: string): Promise<void>;
    /**
     * Stops recording and keeps audio captured so far. Reports what happened. When there is no
     * active recording, for example when disabled, out of space, or failed, there is nothing to
     * stop or record.
     */
    pauseRecording(reason: string): Promise<RecordingStop>;
  };
  /**
   * Passes the call to another agent in the same organization (`transfer_to_agent`). Open the
   * target session before closing the current one. If it cannot open, the current agent stays on
   * the line and receives the refusal. If omitted, the runner does not switch agents, as in tests
   * or routines.
   */
  handoff?(target: HandoffTarget, input: { reason: string; summary: string }): Promise<HandoffOutcome>;
  /** Faz o agente dizer algo enquanto a ferramenta trabalha ("um instante, estou conferindo"). */
  say(text: string): void;
  waitForApproval(approvalId: string, timeoutMs: number): Promise<ApprovalOutcome>;
  /**
   * Aborts when the provider cancels this tool call. The result no longer goes to the model. A tool
   * honoring the signal may stop before producing an effect. Effects already sent are not undone.
   * If omitted, the runner does not support cancellation, as in tests or routines.
   */
  signal?: AbortSignal;
  /**
   * Names of tools offered to the engine in this segment. An enabled tool removed by
   * `available === false` is absent. A tool may direct the model to another tool only if its name
   * appears here. If omitted, the runner offered no tools, as in tests or routines.
   */
  offeredTools?: ReadonlySet<string>;
}

/** Agent to whom the call can be handed off, as loaded from the database by the session. */
export interface HandoffTarget {
  id: string;
  name: string;
  roleLabel: string | null;
}

/**
 * Result of a handoff request. `limit`: the call reached the maximum handoff count. `busy`: a
 * handoff is already in progress. `unavailable`: the target session could not open (`detail` gives
 * the reason in English for the log). `closing`: the call is already ending.
 */
export type HandoffOutcome = { ok: true } | { ok: false; problem: "limit" | "busy" | "closing" } | { ok: false; problem: "unavailable"; detail: string };

/**
 * Result of a recording stop request. `stopped`: stopped and recorded the request.
 * `already_stopped`: stopped earlier in the same call. `not_recording`: no recording was active.
 */
export type RecordingStop = "stopped" | "already_stopped" | "not_recording";

export interface ToolResult {
  ok: boolean;
  /** Text for the model describing what happened and what to tell the caller. */
  message: string;
  data?: unknown;
  /**
   * `true` with `ok: false` means the tool refused before writing, sending, or calling anything.
   * Release the per-call slot. Otherwise the slot stays spent because the effect might have
   * happened. For example, a webhook can return an error after receiving the POST.
   */
  noEffect?: boolean;
  /**
   * `"unknown"` with `ok: false` means the destination did not respond in time and the effect is
   * unknown. The `message` tells the model to verify before retrying. Record the outcome on the
   * timeline.
   */
  outcome?: "unknown";
}

export interface Tool<Input = unknown> {
  name: string;
  description: string;
  /** JSON Schema sent to the voice engine. */
  parameters: Record<string, unknown>;
  inputSchema: ZodType<Input>;
  /**
   * The arguments contain personal text about the caller, such as a follow-up title or note. With
   * `true`, `tool_called` omits them. The text stays where retention can reach it (decision 0014).
   */
  personalTextArgs?: boolean;
  /**
   * `false` means a dependency is missing, for example a calendar with no client. The session does
   * not offer the tool even if enabled on an agent, and new example agents do not include it.
   * Defaults to `true`.
   */
  available?: boolean;
  /**
   * `true` means newly created agents, including the example agent, start without the tool. A
   * person must enable it in the agent settings. This gives the operator a choice for the tool that
   * stores a caller note (decision 0020, 1A).
   */
  offByDefault?: boolean;
  /**
   * `true` means the session offers the tool automatically when its required configuration exists,
   * such as an agent handoff with at least one destination. Ignore it in the agent's `tools` list
   * and omit its checkbox from the panel.
   */
  offeredBySession?: boolean;
  /**
   * The tool's shared per-call budget. `key` names the budget and `max` sets the number of slots.
   * Tools from one MCP server use the server's shared limit. When omitted, look up the tool's name
   * in `MAX_SUCCESSFUL_CALLS_PER_CALL`, with no limit if absent.
   */
  budget?: { key: string; max: number };
  /**
   * External responder (the MCP server's `slug`). When present, `tool_result` records `server` and
   * `durationMs` so the timeline shows who replied and how long it took.
   */
  server?: string;
  run(input: Input, ctx: ToolContext): Promise<ToolResult>;
}
