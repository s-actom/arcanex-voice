// Seed fictional demo data for a small clinic, including a complete call and a live approval request.
//
//   DATABASE_URL=... SYSTEM_DATABASE_URL=... pnpm --filter @deskvoice/panel exec tsx scripts/seed-demo.ts
import { accountExists, createDb, createFollowUp, createMember, hashPassword, recordEvent, recordFoundingOrganization, systemClock, withOrg, withSystem, type CallEventKind, type OrgQuery } from "@deskvoice/core";

const EMAIL = "demo@deskvoice.test";
const PASSWORD = "deskvoice-demo";

const databaseUrl = process.env.DATABASE_URL;
const systemUrl = process.env.SYSTEM_DATABASE_URL;
if (!databaseUrl || !systemUrl) throw new Error("Set DATABASE_URL (deskvoice_app) and SYSTEM_DATABASE_URL (deskvoice_system) to seed the demo.");

const db = createDb(databaseUrl, systemUrl);
const now = systemClock.now();
const ago = (seconds: number): Date => new Date(now.getTime() - seconds * 1000);

async function id(q: OrgQuery, sql: string, params: unknown[]): Promise<string> {
  const row = await q.one<{ id: string }>(sql, params);
  if (!row) throw new Error(`Seed insert returned nothing: ${sql}`);
  return row.id;
}

type Step = [kind: CallEventKind, payload: object, secondsAfterStart: number];
async function timeline(q: OrgQuery, callId: string, startedAt: Date, steps: Step[]): Promise<void> {
  for (const [kind, payload, offset] of steps) await recordEvent(q, callId, kind, payload, new Date(startedAt.getTime() + offset * 1000));
}

try {
  if (await accountExists(db, EMAIL)) throw new Error(`The demo is already seeded: ${EMAIL} exists. Use a fresh database.`);
  const passwordHash = await hashPassword(PASSWORD);
  // Only organization and owner creation use the installation-wide connection.
  const { organizationId, owner } = await withSystem(db, async (q) => {
    const organizationId = await id(q, "insert into organizations (name) values ('Aurora Clinic (demo)') returning id", []);
    const member = await createMember(q, { organizationId, email: EMAIL, name: "Marina Duarte", passwordHash, role: "owner" });
    if (!member) throw new Error(`The demo is already seeded: ${EMAIL} exists. Use a fresh database.`);
    // On a fresh database, the demo organization becomes the founding organization.
    await recordFoundingOrganization(q, organizationId);
    return { organizationId, owner: member.userId };
  });

  await withOrg(db, organizationId, async (q) => {
    const org = q.organizationId;
    await q.exec("update users set phone_e164 = '+5531988880001' where id = $1", [owner]);

    const agentSql = `insert into agents (organization_id, name, role_label, instructions, greeting, engine, tools, transfer_to_e164, enabled)
                      values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`;
    const lia = await id(q, agentSql, [
      org,
      "Lia",
      "Reception",
      "You are Lia, the receptionist at Aurora Clinic. Book, reschedule and confirm appointments. Ask a team member for approval before waiving fees or offering discounts. Transfer billing questions to the billing team.",
      "Good afternoon, Aurora Clinic. This is Lia. How can I help?",
      "simulated",
      ["request_approval", "transfer_to_human", "notify_human", "create_task", "end_call"],
      "+5531988887777",
      true,
    ]);
    // Marina owns the follow-ups Lia creates.
    await q.exec("update agents set follow_up_owner_user_id = $2 where id = $1", [lia, owner]);
    await id(q, agentSql, [org, "Caio", "Appointment confirmations", "You confirm appointments for the following day.", "Hello, this is Caio from Aurora Clinic.", "gemini-live", ["end_call", "notify_human"], null, false]);

    const trunk = await id(q, "insert into trunks (organization_id, name, host, username, auth_mode, caller_id_e164) values ($1, 'Example Carrier', 'sip.exemplo.com.br', '553132221100', 'register', '+553132221100') returning id", [org]);
    await id(q, "insert into phone_numbers (organization_id, trunk_id, e164, agent_id) values ($1, $2, '+553132221100', $3) returning id", [org, trunk, lia]);

    const callSql = `insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, end_reason, engine, started_at, answered_at, ended_at, cost_cents, summary)
                     values ($1, $2, 'inbound', 'phone', $3, '+553132221100', $4, $5, $6, $7, $8, $9, $10, $11) returning id`;
    const usageSql = "insert into usage_ledger (organization_id, call_id, engine, seconds, input_tokens, output_tokens, cost_cents, cost_microcents, at) values ($1, $2, $3, $4, $5, $6, $7, ($7::int)::bigint * 1000000, $8) returning id";

    // 1. Completed call with a fee waiver, a follow-up and a transfer.
    const started = ago(42 * 60);
    const full = await id(q, callSql, [
      org, lia, "+5531999998888", "transferred", "transferred", "gemini-live", started, new Date(started.getTime() + 2000), new Date(started.getTime() + 214_000), 18,
      "Helena moved her appointment from Thursday to Monday at 2 p.m. Marina Duarte approved a fee waiver. The clinic scheduled a confirmation by WhatsApp and transferred Helena to billing to discuss a refund.",
    ]);
    const approval = await id(q, "insert into approvals (organization_id, call_id, question, context, status, default_on_timeout, expires_at, decided_by, decided_at) values ($1, $2, $3, $4, 'approved', 'denied', $5, $6, $7) returning id", [
      org, full, "May I waive Helena's rescheduling fee?", JSON.stringify({ text: "She has been a patient for three years. This is her first reschedule and she gave two days' notice. The fee is BRL 40.00." }),
      new Date(started.getTime() + 118_000), owner, new Date(started.getTime() + 81_000),
    ]);
    await timeline(q, full, started, [
      ["call_started", { from: "+5531999998888", to: "+553132221100", direction: "inbound" }, 0],
      ["call_answered", {}, 2],
      ["recording_notice", { text: "A virtual assistant is handling this call, and a record of the conversation is kept." }, 3],
      ["transcript_agent", { text: "Good afternoon, Aurora Clinic. This is Lia. How can I help?" }, 9],
      ["transcript_user", { text: "Hi Lia, this is Helena. I have an appointment on Thursday and need to reschedule." }, 16],
      ["transcript_agent", { text: "Of course, Helena. I have Monday at 2 p.m. or Tuesday at 9:30 a.m. Which works better?" }, 24],
      ["transcript_user", { text: "Monday at 2 p.m. Could you waive the rescheduling fee this time?" }, 33],
      ["tool_called", { name: "request_approval", args: { question: "May I waive Helena's rescheduling fee?", context: "She has been a patient for three years. This is her first reschedule and she gave two days' notice. The fee is BRL 40.00.", default_on_timeout: "denied", timeout_seconds: 60 } }, 57],
      ["approval_requested", { approvalId: approval, question: "May I waive Helena's rescheduling fee?", context: "She has been a patient for three years. This is her first reschedule and she gave two days' notice. The fee is BRL 40.00.", defaultOnTimeout: "denied", expiresAt: new Date(started.getTime() + 118_000).toISOString() }, 58],
      ["transcript_agent", { text: "One moment, please. I'll ask someone on the team." }, 59],
      ["approval_decided", { approvalId: approval, outcome: "approved", decision: "approved" }, 81],
      ["tool_result", { name: "request_approval", ok: true, message: "A team member approved the request. Tell the caller and continue." }, 82],
      ["transcript_agent", { text: "Helena, we've waived the fee. Your appointment is now Monday at 2 p.m." }, 88],
      // The timeline omits create_task arguments because they contain caller details.
      ["tool_called", { name: "create_task", args: { omitted: "personal_text" } }, 96],
    ]);
    // Creating the follow-up through the product assigns its owner and records it on the timeline.
    await createFollowUp(
      q,
      { callId: full, agentId: lia, title: "Send a WhatsApp confirmation for Monday at 2 p.m.", details: "Helena moved the appointment from Thursday to Monday at 2 p.m. The clinic waived the fee.", dueAt: new Date(started.getTime() + 18 * 3600_000) },
      new Date(started.getTime() + 97_000),
    );
    await timeline(q, full, started, [
      ["tool_result", { name: "create_task", ok: true, message: "The team has a follow-up. Tell the caller it was recorded and avoid promising a time they did not agree to." }, 97],
      ["transcript_user", { text: "Thanks. One last thing. I'd like to check on a refund from last month." }, 108],
      ["transcript_agent", { text: "The billing team can help with that. May I transfer you now?" }, 116],
      ["tool_called", { name: "transfer_to_human", args: { reason: "Refund for last month's membership fee", summary: "Helena moved her appointment to Monday at 2 p.m. and the clinic waived the fee. She's now asking about a refund." } }, 121],
      ["human_notified", { message: "Lia is transferring Helena to billing to discuss a refund from last month.", urgency: "normal", channels: ["painel", "whatsapp"] }, 122],
      ["transfer_started", { to: "+5531988887777", reason: "Refund for last month's membership fee", summary: "Helena moved her appointment to Monday at 2 p.m. and the clinic waived the fee." }, 123],
      ["tool_result", { name: "transfer_to_human", ok: true, message: "Transfer started." }, 124],
      ["transfer_completed", {}, 131],
      ["call_ended", { reason: "transferred" }, 214],
      ["task_finished", { kind: "summarize_call", outcome: "done", attempt: 1 }, 219],
    ]);
    await id(q, usageSql, [org, full, "gemini-live", 212, 41_000, 9_800, 18, new Date(started.getTime() + 214_000)]);
    await id(q, "insert into notifications (organization_id, call_id, channel, body, status, created_at) values ($1, $2, 'panel', $3, 'sent', $4) returning id", [
      org, full, "Lia transferred Helena to billing to discuss a refund from last month.", new Date(started.getTime() + 122_000),
    ]);

    // 2. Live call with an approval awaiting a decision.
    const liveStart = ago(84);
    const live = await id(q, callSql, [org, lia, "+5531987654321", "in_progress", null, "gemini-live", liveStart, new Date(liveStart.getTime() + 2000), null, 4, null]);
    const pending = await id(q, "insert into approvals (organization_id, call_id, question, context, default_on_timeout, expires_at) values ($1, $2, $3, $4, 'denied', $5) returning id", [
      org, live, "Can I book Rafael for 5:40 p.m., after the last appointment today?", JSON.stringify({ text: "He has been in pain since yesterday and the doctor is fully booked through 5:30 p.m." }), new Date(now.getTime() + 4 * 60_000),
    ]);
    await timeline(q, live, liveStart, [
      ["call_started", { from: "+5531987654321", to: "+553132221100", direction: "inbound" }, 0],
      ["call_answered", {}, 2],
      ["recording_notice", { text: "A virtual assistant is handling this call, and a record of the conversation is kept." }, 3],
      ["transcript_agent", { text: "Good afternoon, Aurora Clinic. This is Lia. How can I help?" }, 9],
      ["transcript_user", { text: "Good afternoon. I've been in a lot of pain since yesterday. Is there any time available today?" }, 18],
      ["transcript_agent", { text: "I'm sorry to hear that, Rafael. Today is fully booked, but I'll check if we can fit you in." }, 27],
      ["tool_called", { name: "request_approval", args: { question: "Can I book Rafael for 5:40 p.m., after the last appointment today?", default_on_timeout: "denied", timeout_seconds: 300 } }, 40],
      ["approval_requested", { approvalId: pending, question: "Can I book Rafael for 5:40 p.m., after the last appointment today?", context: "He has been in pain since yesterday and the doctor is fully booked through 5:30 p.m.", defaultOnTimeout: "denied", expiresAt: new Date(now.getTime() + 4 * 60_000).toISOString() }, 41],
      ["transcript_agent", { text: "One moment, please. I'll ask someone on the team." }, 42],
    ]);

    // 3. Call history for the status filters and costs screen.
    const history: Array<[from: string, status: string, reason: string, engine: string, hoursAgo: number, seconds: number, cents: number, summary: string | null, steps: Step[]]> = [
      ["+5531991112222", "completed", "caller_hangup", "gemini-live", 3, 96, 8, "Confirmed tomorrow's appointment at 10 a.m.", [["transcript_user", { text: "I just wanted to confirm my appointment tomorrow." }, 8], ["transcript_agent", { text: "You're all set for tomorrow at 10 a.m. with Dr. Paula." }, 15], ["call_ended", { reason: "caller_hangup" }, 96]]],
      ["+5531993334444", "failed", "engine_failed", "openai-realtime", 26, 41, 21, null, [["transcript_user", { text: "Hello? How much does an appointment cost?" }, 7], ["engine_failed", { reason: "The provider disconnected during the call." }, 38], ["call_ended", { reason: "engine_failed" }, 41]]],
      ["+5531995556666", "refused", "engine_not_configured", "openai-realtime", 49, 0, 0, null, [["call_refused", { reason: "engine_not_configured" }, 0]]],
      ["+5531997778888", "completed", "agent_ended", "gemini-live", 73, 188, 15, "Booked a first appointment for Friday at 4 p.m.", [["transcript_user", { text: "I'd like to book a first appointment." }, 9], ["transcript_agent", { text: "I have Friday at 4 p.m. Does that work?" }, 17], ["call_ended", { reason: "agent_ended" }, 188]]],
      ["+5531992223333", "completed", "caller_hangup", "gemini-live", 120, 264, 22, "Asked which insurance plans the clinic accepts.", [["call_ended", { reason: "caller_hangup" }, 264]]],
    ];
    for (const [from, status, reason, engine, hoursAgo, seconds, cents, summary, steps] of history) {
      const at = ago(hoursAgo * 3600);
      const ended = new Date(at.getTime() + seconds * 1000);
      const call = await id(q, callSql, [org, lia, from, status, reason, engine, at, status === "refused" ? null : new Date(at.getTime() + 2000), ended, cents, summary]);
      await timeline(q, call, at, [["call_started", { from, to: "+553132221100", direction: "inbound" }, 0], ...(status === "refused" ? [] : ([["call_answered", {}, 2]] satisfies Step[])), ...steps]);
      if (cents > 0) await id(q, usageSql, [org, call, engine, seconds, seconds * 190, seconds * 46, cents, ended]);
    }

    await q.exec("insert into do_not_call (organization_id, e164, reason) values ($1, '+5531990001111', 'Asked to stop receiving calls')", [org]);
  });

  process.stdout.write(`Demo seeded. Sign in with ${EMAIL} / ${PASSWORD}\n`);
} finally {
  await db.close();
}
