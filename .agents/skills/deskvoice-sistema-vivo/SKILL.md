---
name: deskvoice-sistema-vivo
description: "Apply the living system checklist to an Arcanex Voice tool, engine, routine, route, screen, table, or event. Cite the implementation and evidence that answer each item in docs/doctrine/sistema-vivo.md."
---

# Apply the living system checklist

Use this procedure to verify a component against the [system integration rule](../../../docs/doctrine/sistema-vivo.md).
The rule takes precedence if the two disagree.

## Step 0. Read the rule

Read the full doctrine from `origin/main`.

```bash
git fetch origin && git show origin/main:docs/doctrine/sistema-vivo.md
```

Find the principle, the seven invariants, and the PR checklist. The steps here follow the same order.

## Step 1. Find neighboring components

- Find the directory for your tool, engine, routine, or dictionary in section 2 of `deskvoice-doutrina`.
- Find similar code with `git grep -n "<domain term>" -- apps packages`.
- Use `deskvoice-ferramenta` or `deskvoice-motor-de-voz` for implementation guidance.
  Use this checklist to verify that the component fits into the system.

## Step 2. Verify each invariant

Name the file, function, event type, route, or screen in each answer. For example, identify
`engine_failed`, its entry in `apps/panel/src/i18n/en/timeline.ts`, and the call timeline that
renders it.

| Invariant | Where to check | Evidence |
|---|---|---|
| 1. Every component has a reason to exist | The issue or specification in `docs/specs/`. See `docs/decisions/` for architecture changes | The issue number or specification path in the PR description |
| 2. Every component has an input and output | Input examples include a screen under `apps/panel/src/app/(app)/` that calls a route, an agent's `tools` list, and a routine's `kind` passed to `enqueueTask`. Output examples include `recordEvent`, `enqueueTask`, and a table a screen reads | Output of `git grep -n "<component name>"` identifying a caller and consumer outside the component file and tests |
| 3. Activity is visible | `recordEvent` in `packages/core/src/events.ts`, the type in `CALL_EVENT_KINDS` in `packages/core/src/types.ts`, the copy in `apps/panel/src/i18n/en/timeline.ts` and the renderer in `apps/panel/src/ui/timeline.tsx`. Outside calls, use `recordOrgEvent` and `ORG_EVENT_KINDS` | Event type and dictionary file. Checks include `call-events-have-one-writer`, `call-end-reasons-have-a-sentence`, and `ui-text-lives-in-dictionaries` |
| 4. Hand-offs work in both directions | Agent to person through `transfer_to_human`, `notify_human`, or `request_approval` in `packages/tools/src/tools/` and Approvals (`/approvals`). Person to agent through `approval_decided`. If nobody responds, see `expire_approval` and the request's `default_on_timeout` | The field and screen the recipient sees, and the response the agent receives to say aloud |
| 5. Every failure gives the caller a response | The spoken fallback and event, such as `engine_failed`, `call_refused` with a `reason`, or `tool_result` with `ok: false` | A test forcing the failure and checking the recorded event. Name the reason code and its dictionary entry |
| 6. Work can continue after hang-up | `enqueueTask` in `packages/core/src/queue.ts`, `apps/routines/src/routines/<kind>.ts`, `task_queued` and `task_finished` on the timeline, and retries through `failTask` | The routine that does the work and its result event. Check `queue-consumers-listen` |
| 7. Operators can see and configure limits | Maximum duration, cost ceiling, and enabled tools in `/agents/<id>`. Outbound policy in `/outbound`, enforced by `checkOutboundAllowed`. Other settings in `/settings` | The field and screen the owner uses. Checks include `outbound-requires-policy` and `env-vars-have-defaults` |

Give a one-sentence reason when an item does not apply. For example, a read-only component may
leave no work after the call.

## Step 3. Complete the PR checklist

Copy the PR checklist from the system integration rule into the PR description. Answer it with
the evidence from Step 2. Mark each inapplicable item with the reason.

## Step 4. Resolve missing evidence

- If you cannot find an input or output for invariant 2, look for an existing consumer before
  adding infrastructure. See the doctrine's explanation of its scope.
- For invariant 3, expose a missing event on the existing timeline that reads `call_events`
  before adding a screen.
- For invariant 7, stop if a capability incurs costs or has external effects without configurable
  limits. Write a decision request using [the governance format](../../../GOVERNANCE.md).

## Checks

```bash
pnpm fences     # repository checks that enforce some of these rules
pnpm verify     # lint, type checks, repository checks, and tests
```

Human review covers the reason for the change, hand-offs, and what callers hear on failures.
See the Definition of Done in [AGENTS.md](../../../AGENTS.md).
