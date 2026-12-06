import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { CASE_PHRASE, REVIEW_CASES, TRANSFERRED_DETAILS, hungUpAfterAsk, reviewCaseOf, reviewDetails, reviewTitle, type ReviewEvent, type TurnEvent } from "./review_call";

const ev = (kind: string, extra: Partial<ReviewEvent> = {}): ReviewEvent => ({ kind, name: null, ok: null, reason: null, approvalId: null, ...extra });

describe("review_call: as regras fixas", () => {
  it("imports only core and job types without modules that call models or the network", async () => {
    const source = await readFile(new URL("./review_call.ts", import.meta.url), "utf8");
    const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
    expect(imports.sort()).toEqual(["../types", "@deskvoice/core"]);
  });

  it("uses a fixed title and details for each case, with the phone number", () => {
    for (const found of REVIEW_CASES) {
      expect(reviewTitle("+5531988887777", found)).toBe(`Call back +5531988887777: ${CASE_PHRASE[found]}`);
      expect(reviewDetails(found)).toContain(CASE_PHRASE[found]);
      expect(reviewTitle("+5531988887777", found).length).toBeLessThanOrEqual(200);
    }
  });

  it("only the case 1 details mention that the call was transferred", () => {
    expect(reviewDetails("engine_failed", true)).toBe(TRANSFERRED_DETAILS);
    for (const found of REVIEW_CASES.filter((found) => found !== "engine_failed")) expect(reviewDetails(found, true)).toBe(reviewDetails(found));
  });

  it("a successful retry closes case 4 while case 2 stays open", () => {
    const tr = (name: string, ok: boolean) => ev("tool_result", { name, ok });
    expect(reviewCaseOf([tr("send_whatsapp", false), tr("send_whatsapp", true)], null)).toBeNull();
    expect(reviewCaseOf([tr("transfer_to_human", false), tr("transfer_to_human", true)], null)).toBe("transfer_failed");
    // Only a successful retry of send_whatsapp closes its case. A different tool's success does
    // not.
    expect(reviewCaseOf([tr("send_whatsapp", false), tr("transfer_to_human", true)], null)).toBe("whatsapp_not_sent");
  });

  it("skips nonboolean ok fields when identifying failures", () => {
    expect(reviewCaseOf([ev("tool_result", { name: "transfer_to_human", ok: null })], null)).toBeNull();
  });

  it("counts an approval with no ID if it was requested, never decided, and the caller hung up", () => {
    expect(reviewCaseOf([ev("approval_requested")], "caller_hangup")).toBe("caller_hung_up_waiting");
  });

  it("case 5: caller hangs up during an open turn (caller_waiting, tool_running) or internal_error on an answered inbound call with no next step", () => {
    const answered = [ev("call_answered")];
    const inbound = (openTurn: "agent_speaking" | "caller_waiting" | "tool_running" | null) => ({ direction: "inbound" as const, openTurn });
    for (const openTurn of ["caller_waiting", "tool_running"] as const) expect(reviewCaseOf(answered, "caller_hangup", inbound(openTurn))).toBe("call_dropped");
    // Covers a closed turn, different end reason, outbound and unanswered calls, and a review
    // missing dropped-call facts.
    expect(reviewCaseOf(answered, "caller_hangup", inbound(null))).toBeNull();
    // A caller hanging up during agent speech is recorded but does not count (16/11 decision).
    expect(reviewCaseOf(answered, "caller_hangup", inbound("agent_speaking"))).toBeNull();
    // An internal failure on an answered inbound call triggers case 5 with a null turn. An outbound
    // or unanswered call triggers nothing.
    expect(reviewCaseOf(answered, "internal_error", inbound(null))).toBe("call_dropped");
    expect(reviewCaseOf(answered, "internal_error", { direction: "outbound", openTurn: null })).toBeNull();
    expect(reviewCaseOf([], "internal_error", inbound(null))).toBeNull();
    expect(reviewCaseOf([...answered, ev("transfer_started")], "internal_error", inbound(null))).toBeNull();
    expect(reviewCaseOf(answered, "end_call", inbound("caller_waiting"))).toBeNull();
    expect(reviewCaseOf(answered, "caller_hangup", { direction: "outbound", openTurn: "caller_waiting" })).toBeNull();
    expect(reviewCaseOf([], "caller_hangup", inbound("caller_waiting"))).toBeNull();
    expect(reviewCaseOf(answered, "caller_hangup")).toBeNull();
    // Someone took responsibility for the next step.
    for (const kind of ["transfer_started", "voicemail_left", "follow_up_created", "human_notified"]) expect(reviewCaseOf([...answered, ev(kind)], "caller_hangup", inbound("caller_waiting"))).toBeNull();
    expect(reviewCaseOf([...answered, ev("tool_result", { name: "send_whatsapp", ok: true })], "caller_hangup", inbound("caller_waiting"))).toBeNull();
    // The pending approval is still case 3, which takes precedence.
    expect(reviewCaseOf([...answered, ev("approval_requested")], "caller_hangup", inbound("tool_running"))).toBe("caller_hung_up_waiting");
  });

  it("caller_silent after an idle prompt ended the call does not trigger a case even with a pending approval or open turn", () => {
    const silent = [ev("call_answered"), ev("caller_idle"), ev("caller_idle"), ev("caller_idle")];
    expect(reviewCaseOf(silent, "caller_silent")).toBeNull();
    for (const openTurn of ["agent_speaking", "caller_waiting", "tool_running", null] as const) {
      expect(reviewCaseOf(silent, "caller_silent", { direction: "inbound", openTurn, afterAsk: true })).toBeNull();
    }
    expect(reviewCaseOf([...silent, ev("approval_requested")], "caller_silent", { direction: "inbound", openTurn: null })).toBeNull();
  });

  it("condition 2(c): hang-up after a request to repeat counts only with a null turn and caller_hangup", () => {
    const answered = [ev("call_answered")];
    const after = { direction: "inbound" as const, openTurn: null, afterAsk: true };
    expect(reviewCaseOf(answered, "caller_hangup", after)).toBe("call_dropped");
    expect(reviewCaseOf(answered, "caller_hangup", { ...after, afterAsk: false })).toBeNull();
    expect(reviewCaseOf(answered, "caller_hangup", { ...after, openTurn: "agent_speaking" })).toBeNull();
    expect(reviewCaseOf(answered, "end_call", after)).toBeNull();
    expect(reviewCaseOf(answered, "caller_hangup", { ...after, direction: "outbound" })).toBeNull();
    expect(reviewCaseOf([], "caller_hangup", after)).toBeNull();
    expect(reviewCaseOf([...answered, ev("follow_up_created")], "caller_hangup", after)).toBeNull();
  });

  it("hungUpAfterAsk: no caller speech and at most one transcript_agent after the last request to repeat", () => {
    const t = (kind: TurnEvent["kind"], action: string | null = null): TurnEvent => ({ kind, action });
    const ask = t("caller_unanswered", "asked_to_repeat");
    expect(hungUpAfterAsk([])).toBe(false);
    expect(hungUpAfterAsk([t("transcript_user"), t("caller_unanswered", "turn_closed")])).toBe(false);
    expect(hungUpAfterAsk([t("transcript_user"), ask])).toBe(true);
    expect(hungUpAfterAsk([ask, t("transcript_agent")])).toBe(true);
    expect(hungUpAfterAsk([ask, t("transcript_agent"), t("transcript_agent")])).toBe(false);
    expect(hungUpAfterAsk([ask, t("transcript_user")])).toBe(false);
    // Only the last request matters. A later turn_closed is not speech.
    expect(hungUpAfterAsk([ask, t("transcript_user"), ask, t("caller_unanswered", "turn_closed")])).toBe(true);
    expect(hungUpAfterAsk([ask, t("transcript_agent"), t("transcript_agent"), ask])).toBe(true);
  });
});
