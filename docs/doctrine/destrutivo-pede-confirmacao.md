<a name="doutrina-da-ação-destrutiva"></a>

# Confirmation for destructive actions

Actions that destroy work require confirmation that states what will be lost. This applies to
the panel, operations scripts, and tools used during a call.

<a name="o-princípio-raiz"></a>

## Design question

What does the operator lose if this click was a mistake? Ask for confirmation whenever it
would cost them work they cannot reproduce from memory.

<a name="de-onde-vem-a-regra"></a>

## Why this rule exists

DeskcommCRM put two identical trash buttons in the same part of a screen. One deleted the
selected item and one deleted the whole flow. Only one asked for confirmation. Consistent
confirmation is especially important when destructive controls look alike.

<a name="a-régua"></a>

## When to ask for confirmation

| Action | Confirmation |
|---|---|
| Saves, enables, disables, or tests a trunk without deleting work | None |
| Deletes work, such as an agent, trunk, number, or do-not-call entry | Required. Name the target |
| Cascades to other records or takes something offline, such as deleting an agent tied to a number or restoring over the current database | Required. Name everything affected and identify irreversible effects |

A specific title, such as **Delete the Reception agent?**, helps an operator catch a mistaken click.

<a name="o-que-conta-como-destrutivo-no-deskvoice"></a>

## Destructive actions specific to Arcanex Voice

1. **Take a line offline.** If removing or unlinking an agent leaves a number without an agent,
   tell the operator that Arcanex Voice will no longer answer calls to that number.
2. **Remove a do-not-call entry.** This removes a protection someone requested. Name the number in the confirmation.
3. **Restore a backup.** A restore replaces data added after the backup. Identify the backup and
   what it will replace before asking the operator to confirm.

Offer deactivation where available. A deactivated agent stops answering but keeps its call
history. If the panel offers both actions, mention deactivation in the deletion prompt.

<a name="como-aplicar-na-tela"></a>

## Panel behavior

1. The destructive button opens a dialog. The action runs only after confirmation.
2. The title names the target in the panel's own vocabulary.
3. The description says what else will go away or stop working, and whether the action can be undone.
4. Label the buttons **Cancel** and the action verb, such as **Delete**.
5. Keep the text calm and factual.

> **Delete the Reception agent?**
>
> Calls to +55 31 5555-0100 will go unanswered. Call history will remain. This action cannot be undone.
>
> [Cancel] [Delete]

<a name="como-aplicar-nos-scripts"></a>

## Script behavior

- Before deleting or overwriting data, show its absolute path and ask for confirmation.
- Verify the result before reporting success. For restores, compare counts first.
- If a script accepts an explicit flag to skip confirmation, leave confirmation on by default.

Coding assistants also follow the stricter [agent operations rule](operacao-de-agentes.md).

<a name="como-aplicar-ao-agente-de-voz"></a>

## Voice agent tools

A tool that cancels, deletes, or takes a payment on the caller's behalf needs confirmation. Use
one of two forms:

- **Caller confirmation:** ask aloud and name the target, such as the appointment on Thursday at 2 p.m.
- **Team approval:** use `request_approval` when the business owner wants a person to decide.

State the required form of confirmation in the tool description.

<a name="verificação"></a>

## Verification

Human judgment determines which actions are destructive. Interface tests verify that opening or
canceling the dialog retains the target, confirming deletes it once, and the dialog names it.
Review each new destructive action against the same rule.
