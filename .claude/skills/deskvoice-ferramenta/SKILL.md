---
name: deskvoice-ferramenta
description: "Add or change a tool that an Arcanex Voice agent uses during a call, such as a lookup, appointment, notification, payment request, or transfer. Covers the Tool interface, one file per tool, Zod validation, timeline events, tests, and when human approval is required."
---

# Add an agent tool

A tool is one file in `packages/tools/src/tools/`, with its test alongside it. `loadTools()`
discovers tools by directory. The `one-file-per-piece` check rejects central registrations.
See the [full guide and example](../../../docs/guides/adicionar-uma-ferramenta.md).

## 0. Choose the simplest path

| Need | Use |
|---|---|
| Notify an external system | `call_webhook` with the URL set in the panel. No code needed |
| Do work after the call | `create_task` to create a follow-up with an assignee and due date |
| Look something up or perform an action and use its result on the call | A new tool |
| Apply rules for one business or industry | A webhook or a tool in your fork |

## 1. Check the contract

See `packages/tools/src/types.ts`. If this example and the source differ, use the source.

```ts
interface Tool<Input = unknown> {
  name: string;                         // English snake_case, matching the file name
  description: string;                  // instructions for the model
  parameters: Record<string, unknown>;  // JSON Schema passed to the voice engine
  inputSchema: ZodType<Input>;          // validates the input
  run(input: Input, ctx: ToolContext): Promise<ToolResult>;
}
interface ToolResult { ok: boolean; message: string; data?: unknown }
interface ToolContext {
  organizationId: string; callId: string; agentId: string;
  q: OrgQuery;      // database access scoped to the call's organization
  clock: Clock;     // use this clock instead of `new Date()`
  telephony: { transfer(toE164: string): Promise<void>; sendDtmf?(digits: string): Promise<void>; hangup(): Promise<void> };
  say(text: string): void;
  waitForApproval(approvalId: string, timeoutMs: number): Promise<ApprovalOutcome>;
}
```

## 2. Implement the tool

1. Read a neighboring tool in `packages/tools/src/tools/`. Follow its export and event patterns.
2. Create `packages/tools/src/tools/<name>.ts`.
3. In `description`, tell the model when to use the tool and when to skip it.
4. Use the same input contract in `inputSchema` (Zod) and `parameters` (JSON Schema). The model
   can omit fields, use the wrong types, or supply invented values. For invalid input, return
   `ok: false` and explain how to fix the input without throwing.
5. Read the organization, call, and agent from `ctx`. The operator configures destination URLs
   and service keys in the panel, and the database stores this configuration encrypted.
   Keep these values out of the model's arguments.
6. In `run`:
   - Use `ctx.q` for database access (`q.many`, `q.one`, `q.exec`). Put new cross-organization
     queries in `packages/core`.
   - If the tool takes more than a moment, say so with
     `ctx.say("One moment while I check.")`. Three seconds of silence can sound like a dropped call.
   - Tell the model what happened and what to say to the caller in `message`. If the action
     failed, return `ok: false` and a next step, such as a transfer or taking a message.
7. Record `tool_called` and `tool_result` on the timeline using `recordEvent` from
   `@deskvoice/core`, following neighboring tools. Keep passwords, keys, and card data out of
   event payloads. Set `personalTextArgs: true` for arguments with caller information such as
   note text or a follow-up title. `tool_called` then leaves those values out.
8. Normalize phone numbers with `toE164` before storing or comparing them.

## 3. Decide when approval is required

| Action | Handling |
|---|---|
| Read-only or reversible at no cost | Run it directly |
| Affects the caller, who can confirm it, such as rescheduling or canceling their own order | Tell the agent in `description` to name and confirm the action aloud before calling the tool |
| Spends money, grants something, makes an exception, or affects a third party | Use `request_approval` to create the request, notify the team, and wait. `ctx.waitForApproval(approvalId, timeoutMs)` returns `approved`, `denied`, or `expired` |

On timeout, the request becomes `expired`. Apply its `default_on_timeout` and use `message` to
tell the agent how to continue. See the [confirmation rule](../../../docs/doctrine/destrutivo-pede-confirmacao.md).

Every tool that originates a call must use `checkOutboundAllowed`. See the
[outbound call rule](../../../docs/doctrine/ligacoes-de-saida.md).

## 4. Test the tool

Put the test beside the tool as `<name>.test.ts`. Cover these cases.

1. Valid input returns the intended result and records `tool_called` and `tool_result`.
2. Invalid input returns `ok: false` without throwing.
3. An unavailable dependency returns `ok: false` with an actionable message.
4. A missing configuration produces a message that the tool is not configured.

Use a fake `ctx.clock`. If you need a mock server, bind to port `0`. Use `<name>.db.test.ts`
for a real database and run it with `pnpm test:db`.

```bash
pnpm vitest run --project unit packages/tools
pnpm vitest run --project unit apps/voice     # run the end-to-end simulated call
pnpm verify
```

Check that removing validation or failure handling makes the relevant test fail. Restore the code.

## 5. Before opening the pull request

- [ ] The PR touches only the tool, its test, and its configuration screen if applicable.
- [ ] The description says when to use and skip the tool.
- [ ] Every failure offers a next step. Slow operations use `ctx.say`.
- [ ] Irreversible actions require confirmation or approval.
- [ ] New interface text is in the `apps/panel/src/i18n/` dictionaries for en, pt-BR, and es.
- [ ] There is a fragment in `.changes/` with `impact: new_capability` and `section: added`.

Use `deskvoice-contribuir` for the PR workflow.
