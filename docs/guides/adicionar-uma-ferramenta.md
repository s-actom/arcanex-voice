<a name="adicionar-uma-ferramenta"></a>

# Add a tool

A tool lets an agent take an action during a call, such as notifying a person, asking for
approval, calling a webhook, or transferring the call. Put each tool in its own file. The system
finds it by directory, so no registration edit is needed.

If you use a coding assistant, open the repository in it and invoke `deskvoice-ferramenta`.

<a name="antes-de-escrever-precisa-mesmo-de-uma-ferramenta-nova"></a>

## Check whether an existing tool meets the need

| Need | Use |
|---|---|
| Notify your own system | `call_webhook` calls a URL registered in the panel |
| Arrange work after the call | `create_task` opens a follow-up with an assignee and due date |
| Read or write something and use the result during the conversation | Add a tool |

General-purpose tools for scheduling, billing, and CRM lookups may fit the main repository.
Keep industry-specific behavior, such as the workflow of one clinic or an internal company
system, in a webhook or a tool in your fork. See the [roadmap](../../ROADMAP.md) for loading
tools from outside the repository.

<a name="onde-a-ferramenta-mora"></a>

## Choose the tool file

Add a file to `packages/tools/src/tools/` with its test beside it. Name it after the tool, using
English and underscores. Examples include `end_call`, `transfer_to_human`, `notify_human`,
`request_approval`, `send_whatsapp`, `send_dtmf`, `call_webhook`, `create_task`, and `stop_recording`.
Read a neighboring tool to see the exports and event recording that the loader expects.

<a name="o-contrato"></a>

## Tool contract

Each tool implements `Tool`:

```ts
interface Tool<Input = unknown> {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema given to the voice engine
  inputSchema: ZodType<Input>;         // input validation
  personalTextArgs?: boolean;          // omit personal text about the caller from tool_called
  run(input: Input, ctx: ToolContext): Promise<ToolResult>;
}

interface ToolResult {
  ok: boolean;
  message: string; // text returned to the model
  data?: unknown;
}
```

The runtime gives the tool the call context:

```ts
interface ToolContext {
  organizationId: string;
  callId: string;
  agentId: string;
  q: OrgQuery;          // database access scoped to the organization
  clock: Clock;         // use this instead of reading the system clock directly
  telephony: {
    transfer(toE164: string): Promise<void>;
    sendDtmf?(digits: string): Promise<void>; // absent on channels without keypad support
    hangup(): Promise<void>;
  };
  say(text: string): void; // plays a response while the tool is working
  waitForApproval(approvalId: string, timeoutMs: number): Promise<ApprovalOutcome>;
}
```

<a name="um-exemplo"></a>

## Example: look up opening hours

This example illustrates the tool structure. Implement `loadOpeningHours` and `isOpenAt` for your
own configuration and check a neighboring tool for the export format.

```ts
import { z } from "zod";
import type { Tool } from "../types";

const inputSchema = z.object({
  // Use the time of the call when the caller does not specify another time.
  at: z.string().datetime().optional(),
});

type Input = z.infer<typeof inputSchema>;

export const checkOpeningHours: Tool<Input> = {
  name: "check_opening_hours",
  description:
    "Checks whether the business is open at a given date and time. Use it when the caller " +
    "asks about opening hours. Do not use it to book or reschedule an appointment.",
  parameters: {
    type: "object",
    properties: {
      at: {
        type: "string",
        description: "Date and time in ISO 8601. Omit to use the current time.",
      },
    },
  },
  inputSchema,

  async run(input, ctx) {
    const when = input.at ? new Date(input.at) : ctx.clock.now();
    const hours = await loadOpeningHours(ctx.q); // reads the organization's settings

    if (!hours) {
      return {
        ok: false,
        message:
          "Opening hours are not configured. Tell the caller you do not have that " +
          "information and offer to transfer them to a person.",
      };
    }

    const open = isOpenAt(hours, when);
    return {
      ok: true,
      message: open
        ? "The business is open at that time."
        : "The business is closed at that time. Tell the caller when it next opens.",
      data: { open },
    };
  },
};
```

<a name="as-sete-regras-de-uma-boa-ferramenta"></a>

## Seven rules for tools

<a name="1-a-descrição-é-escrita-para-o-modelo"></a>

### 1. Write the description for the model

Say when to use the tool and when to skip it. The model uses that description to decide whether
to call the tool.

<a name="2-a-entrada-vem-do-modelo-e-o-modelo-erra"></a>

### 2. Validate every model argument

The model may omit fields, send the wrong type, or invent a value. Validate with `zod` and return
`ok: false` with a useful message for invalid input. Get the organization, call, and agent from
`ctx` directly.

<a name="3-a-mensagem-de-retorno-diz-ao-agente-o-que-falar"></a>

### 3. Tell the agent what to say

The return `message` goes to the model for its next turn. Say what happened and what the agent
should tell the caller.

<a name="4-falha-nunca-é-silêncio"></a>

### 4. Give the caller a next step on failure

Return `ok: false` with a clear message and an option, such as taking a message or transferring.
`send_whatsapp` does this when the operator has not configured a connector.

<a name="5-quem-está-na-linha-não-pode-ficar-no-vazio"></a>

### 5. Give feedback while a slow tool runs

For slow operations, call `ctx.say` first, for example, "One moment while I check." Even three
seconds of silence can sound like a dropped call.

<a name="6-o-que-a-ferramenta-faz-aparece-na-linha-do-tempo"></a>

### 6. Record tool activity in the timeline

Follow an existing tool to record `tool_called` and `tool_result`. Keep keys, passwords, and
card numbers out of events.

For arguments that contain free text about a caller, such as a follow-up title or note, set
`personalTextArgs: true`. `tool_called` then records `{ omitted: "personal_text" }` instead of
those arguments. The timeline is outside the retention schedule, so store the text in a record
covered by retention and export. `create_task` stores the text in the follow-up.

<a name="7-ação-que-não-tem-volta-pede-confirmação"></a>

### 7. Confirm irreversible actions

For tools that cancel, delete, or charge, tell the agent to confirm aloud and name the action.
Use `request_approval` when a member of the team should decide. See the [confirmation rule](../doctrine/destrutivo-pede-confirmacao.md).

<a name="regras-de-forma-que-a-máquina-cobra"></a>

## Repository conventions

- Use `ctx.q` for database access, with new queries in `packages/core`.
- Read the time through `ctx.clock`.
- Send outbound HTTP only to operator-configured destinations. Keep model-generated URLs out
  of the request path. Follow `call_webhook`'s restrictions on private and loopback addresses.
- Store external service keys as encrypted settings.
- Put all operator settings in the panel.

<a name="o-teste"></a>

## Test the tool

Keep tests next to the tool and cover these cases:

1. Valid input returns the expected result and records events.
2. Invalid input returns `ok: false` without throwing.
3. An unreachable dependency returns `ok: false` with a useful message.
4. Missing configuration produces an explicit response.

Inject a test clock. If a mock server is needed, bind it to port `0`. Then exercise the tool in
a complete simulated call. The simulation includes a tool-call step.

<a name="antes-de-abrir-o-pr"></a>

## Before opening the PR

```bash
pnpm verify
```

- [ ] The description says when to use the tool and when to skip it.
- [ ] Every failure gives the agent a next step.
- [ ] Slow operations use `ctx.say`.
- [ ] Irreversible actions require confirmation or approval.
- [ ] Events contain no sensitive data.
- [ ] The tool contains no rules unique to one industry.
- [ ] The panel supports any operator settings the tool needs.

Keep changes in the tool's directory and, if needed, its settings screen. Explain any other
change in the PR.

<a name="documentos-relacionados"></a>

## Related documents

- [One file per component](../doctrine/um-arquivo-por-peca.md) explains directory discovery.
- [System integration](../doctrine/sistema-vivo.md) lists the questions every component answers.
- [Contributing](../../CONTRIBUTING.md) explains the PR process.
