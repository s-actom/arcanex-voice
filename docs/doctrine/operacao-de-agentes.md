<a name="doutrina-de-operação-de-agentes"></a>

# Coding agent operations

These rules apply to coding assistants working in the repository, whether a maintainer or an
outside contributor runs them.

<a name="por-que-existe"></a>

## Why this rule exists

Coding agents built much of DeskcommCRM in parallel. In one incident, an agent deleted the main
checkout. The command was correct for the directory it expected but ran in a different one.
The rules below address failures that occurred in practice.

<a name="o-princípio-raiz"></a>

## Design principle

A confident agent can still be wrong. Put its work in an isolated copy so another person or
agent can catch mistakes without exposing anyone else's work.

<a name="as-leis"></a>

## Rules

<a name="1-agente-trabalha-em-worktree-descartável-nunca-no-checkout-principal"></a>

### 1. Work in a disposable worktree

Create a separate Git worktree for each task and remove it when finished. Keep the main checkout
and any uncommitted work there under its owner's control. Separate worktrees also prevent agents
from writing over each other's changes.

<a name="2-comando-destrutivo-só-com-caminho-absoluto-conferido"></a>

### 2. Verify an absolute target before a destructive command

Before a command deletes or overwrites data or rewrites history:

1. Specify the target by absolute path. Avoid `.`, `..`, `~`, and variables that could be empty.
2. List the target and confirm that it belongs to the task's worktree.
3. Execute only after the target is verified and the operation is authorized.

This applies to recursive removal, deleting untracked files, discarding changes, force pushing,
rewriting history, removing branches, and deleting volumes or databases. An empty variable can
turn an intended temporary-directory cleanup into a deletion at the filesystem root.

<a name="3-trabalho-não-fica-só-no-disco"></a>

### 3. Preserve work and identify its location

A local worktree can disappear when a task is interrupted or a machine restarts. Save completed
milestones as commits when authorized. At the end, put the work on a pushed branch or in a pull
request when the operator has authorized that step. Report the exact branch, commit, or PR.
Remote publication always requires authorization. Report when work exists only locally.

<a name="4-quem-implementa-não-verifica"></a>

### 4. Separate implementation and verification

A different agent or person verifies the change. Give them the code and expected behavior,
without the author's working context or rationale for why it should pass. Apply the same rule
to maintainer and contributor PRs. The author's own tests support implementation and serve as
input to independent verification.

<a name="5-o-verificador-mede-sozinho"></a>

### 5. Verify independently

The verifier runs the commands, reads the output, and reaches their own conclusion. Report what
you ran, what you observed, and what you could not measure. If the environment blocks a check,
mark it unverified and keep the finding visible.

<a name="6-há-sempre-um-papel-adversário"></a>

### 6. Assign someone to look for failure cases

For substantive work, give someone the explicit job of finding a case that disproves it. Ask
about untested boundaries, a call dropping at that moment, two processes acting concurrently,
and whether the test would fail if the code were wrong. Agreement without a check does not provide evidence.

<a name="7-prova-por-sabotagem-só-em-cópia-descartável"></a>

### 7. Use a disposable copy for fault injection

To check that a test catches a defect, deliberately break the behavior in a dedicated temporary
worktree and see whether the test fails. Keep this outside the working branch and main checkout.
Report what you broke, which test failed, and whether you removed the temporary copy.

<a name="o-que-mais-vale-para-um-agente"></a>

## Other rules for coding agents

- **Check the source.** Verify capabilities, status, decisions, and external facts. See [`AGENTS.md`](../../AGENTS.md).
- **Escalate product decisions.** If the rules leave a choice open, file a request in the
  [governance format](../../GOVERNANCE.md), including the default without a reply.
- **Protect secrets and personal data.** Keep both out of code, tests, logs, and commit messages.
- **Include limitations in the final report.** Record completed work, any unrequested work,
  mistakes during the task, and open items.

<a name="para-quem-opera-agentes"></a>

## Checklist for operators

| Check before starting an agent | Rule |
|---|---|
| The agent has its own worktree | 1 |
| The task names actions that need permission, such as push, merge, delete, or spend | 2 and 3 |
| Another agent or person will verify independently | 4 and 5 |
| Someone will look for failure cases | 6 |
| You know where the work will be stored | 3 |

<a name="verificação"></a>

## Verification

CI and the Git hook scan for secrets. The merge queue protects `main` from direct pushes.
Operators enforce the rest of these rules.
