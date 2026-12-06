import { MAX_CALLER_NOTES_PER_CALL, recordEvent, storableJson } from "@deskvoice/core";
import type { Tool, ToolContext, ToolResult } from "./types";
import { TOOL_CALLED_ARGS_MAX } from "./text-limits";

const FAILURE_MESSAGE =
  "The request could not be completed. Tell the caller and offer another way to help.";

/**
 * Per-call write limits. A call spends a slot when it succeeds, returns `ok: false` without
 * `noEffect`, or throws. Any of those outcomes can have a side effect. For example, a webhook can
 * receive the POST and still return an error. Release the slot only after a `noEffect` refusal
 * that happened before any write, send, or external call.
 *
 * Caller speech is untrusted. The model decides whether to invoke a tool, so requests to create
 * twenty follow-ups, alert the team ten times, or call a webhook can produce database writes,
 * team alerts, and external requests. `send_whatsapp` acquired its own cap when real sends were
 * added. The tools below previously had no cap and cost an abusive caller nothing to invoke.
 *
 * `runTool` is the model's only entry point to these tools. Apply the limits there so new tools
 * go through the same gate.
 *
 * The map excludes `send_whatsapp`, which has its own cap of 5 and requests human approval. It
 * also excludes read-only tools (`agenda_horarios_livres`), which cannot write, and call state
 * tools (`end_call`, `transfer_to_human`, `pause_recording`), which cannot run repeatedly at scale.
 */
export const MAX_CREATE_TASK_PER_CALL = 5;
export const MAX_AGENDA_MARCAR_PER_CALL = 5;
export const MAX_AGENDA_REMARCAR_PER_CALL = 5;
export const MAX_NOTIFY_HUMAN_PER_CALL = 3;
export const MAX_CALL_WEBHOOK_PER_CALL = 5;
/** Counts attempts because every request alerts the team, including denied or expired requests. */
export const MAX_REQUEST_APPROVAL_PER_CALL = 3;

export const MAX_SUCCESSFUL_CALLS_PER_CALL: Readonly<Record<string, number>> = {
  create_task: MAX_CREATE_TASK_PER_CALL,
  agenda_marcar: MAX_AGENDA_MARCAR_PER_CALL,
  agenda_remarcar: MAX_AGENDA_REMARCAR_PER_CALL,
  notify_human: MAX_NOTIFY_HUMAN_PER_CALL,
  call_webhook: MAX_CALL_WEBHOOK_PER_CALL,
  request_approval: MAX_REQUEST_APPROVAL_PER_CALL,
  // The note is personal text stored beyond the call. `saveCallerNote` enforces the same limit in
  // the database.
  remember_caller_note: MAX_CALLER_NOTES_PER_CALL,
};

/**
 * Per-call, per-tool counters for spent and in-flight slots. The model requests tools concurrently
 * and `tool_result` is written only after each tool returns. Reading the count from the database,
 * or incrementing only on success, would let concurrent calls from the same turn all see the same
 * free slot. Reserve before running the tool and release the slot if it does not complete. Read the
 * database when creating the entry to account for earlier actions on the call. Then count in
 * memory: move a used slot from `running` to `spent` together. Adding a database read on each call
 * could double count or miss the slot depending on whether it saw the new `tool_result`. Expire
 * entries by age because there is no end-of-call notification, and keep entries with work in
 * flight. If the entry is recreated, the final `tool_result` was written at least a minute earlier,
 * so the read is complete.
 */
const slots = new Map<string, { spent: number; running: number; at: number }>();
const FORGET_AFTER_MS = 60_000;

/**
 * Reserves a slot for `name` on this call and returns how to mark it spent or release it. Returns
 * `null` at the limit. No `await` separates checking and reserving, so parallel calls cannot see
 * the same free slot.
 */
async function takeSlot(ctx: ToolContext, name: string, budget: number): Promise<((spent: boolean) => void) | null> {
  // `name` identifies the budget: the tool name or its shared `budget.key`.
  const now = ctx.clock.now().getTime();
  for (const [key, entry] of slots) {
    if (entry.running === 0 && now - entry.at >= FORGET_AFTER_MS) slots.delete(key);
  }
  const key = JSON.stringify([ctx.callId, name]);
  let entry = slots.get(key);
  if (entry === undefined) {
    const recorded = await ctx.q.one<{ count: string }>(
      "select count(*) as count from call_events where call_id = $1 and kind = 'tool_result' and coalesce(payload->>'budget', payload->>'name') = $2 and payload->>'spent' = 'true'",
      [ctx.callId, name],
    );
    // Another call can create the entry during the read. Keep that entry if it exists.
    entry = slots.get(key) ?? { spent: Number(recorded?.count ?? 0), running: 0, at: now };
    slots.set(key, entry);
  }
  if (entry.spent + entry.running >= budget) return null;
  entry.running += 1;
  entry.at = now;
  return (spent) => {
    entry.running -= 1;
    if (spent) entry.spent += 1;
    entry.at = ctx.clock.now().getTime();
  };
}

/**
 * Arguments stored in `tool_called`: omit text for tools that mark it as personal, use a marker
 * with the original size when JSON exceeds `TOOL_CALLED_ARGS_MAX` (replace rather than truncate),
 * and use a marker when serialization fails.
 */
export function toolCalledArgs(tool: Tool | undefined, rawArgs: unknown): unknown {
  if (tool?.personalTextArgs) return { omitted: "personal_text" };
  const args = rawArgs ?? null;
  let chars: number;
  try {
    chars = JSON.stringify(args)?.length ?? 0;
  } catch {
    return { omitted: "unserializable" };
  }
  return chars > TOOL_CALLED_ARGS_MAX ? { omitted: "too_long", chars } : args;
}

/**
 * Runs a tool requested by the model and records `tool_called` and `tool_result` on the timeline.
 * Invalid arguments and tool errors return `ok: false` so an exception does not leave the caller in
 * silence.
 */
export async function runTool(tool: Tool, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
  // Remove text the database cannot store before any other processing so the tool, logging limit,
  // and `tool_called` all see the same value.
  const args = storableJson(rawArgs);
  await recordEvent(ctx.q, ctx.callId, "tool_called", { name: tool.name, args: toolCalledArgs(tool, args) }, ctx.clock.now());

  let result: ToolResult;
  let error: string | undefined;
  let release: ((spent: boolean) => void) | undefined;
  // Keep the slot spent if the effect is unknown. Release it only after a refusal marked
  // `noEffect`.
  let spent = false;
  let startedAt: number | undefined;
  const parsed = tool.inputSchema.safeParse(args);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".") || "argumentos"}: ${issue.message}`).join("; ");
    result = { ok: false, message: `Invalid arguments for ${tool.name} (${problems}). Correct the arguments and try again.` };
  } else {
    const budget = tool.budget?.max ?? MAX_SUCCESSFUL_CALLS_PER_CALL[tool.name];
    try {
      const slot = budget === undefined ? undefined : await takeSlot(ctx, tool.budget?.key ?? tool.name, budget);
      if (slot === null) {
        result = {
          ok: false,
          message: `This call has reached the limit of ${budget} uses of ${tool.name}, and this request was not recorded. Tell the caller you cannot record another request of this type on this call. Earlier requests still stand. They can call again or wait for the team to get back to them. Do not say this request was handled.`,
        };
      } else {
        release = slot;
        spent = true;
        startedAt = performance.now();
        result = await tool.run(parsed.data, ctx);
        spent = result.ok || result.noEffect !== true;
      }
    } catch (cause) {
      // Record the reason in the event for the operator. The model receives only what it can say
      // aloud.
      error = cause instanceof Error ? cause.message : String(cause);
      result = { ok: false, message: FAILURE_MESSAGE };
    }
  }

  // Which external server replied and how long it took. Include this only when a tool declares
  // `server` and runs.
  const remote = tool.server === undefined ? {} : { server: tool.server, ...(startedAt !== undefined && { durationMs: Math.round(performance.now() - startedAt) }) };
  try {
    await recordEvent(
      ctx.q,
      ctx.callId,
      "tool_result",
      {
        name: tool.name,
        ok: result.ok,
        ...(result.outcome !== undefined && { outcome: result.outcome }),
        message: result.message,
        ...(error !== undefined && { error }),
        ...(release !== undefined && spent && { spent: true }),
        ...(tool.budget !== undefined && { budget: tool.budget.key }),
        ...remote,
      },
      ctx.clock.now(),
    );
  } finally {
    // Close the slot after recording the outcome so the entry cannot expire before the database
    // knows it. If writing fails, keep the spent slot counted. The effect may have happened and
    // only memory records it.
    release?.(spent);
  }
  return result;
}
