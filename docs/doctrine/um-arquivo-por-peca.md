<a name="doutrina-de-um-arquivo-por-peça"></a>

# One file per component

Each tool, voice engine, routine, and interface dictionary lives in its own file. The system
finds components by directory, so new contributions do not compete over a shared registry.

<a name="o-princípio-raiz"></a>

## Design question

Will two unrelated PRs edit the same file? If they do, the last contributor bears the cost of
resolving the conflict. On a project with many contributors, that is often an outside contributor.

<a name="o-erro-que-originou-a-regra"></a>

## Why this rule exists

DeskcommCRM registered new components in shared files, including one dictionary for all
interface text and one schema snapshot. Independent changes collided on those files, leaving
contributors with conflicts they had not caused and did not know how to resolve.

<a name="a-régua"></a>

## Component layout

| Component | Location | Discovery |
|---|---|---|
| Agent tool | One file in `packages/tools/src/tools/` | `loadTools()` reads the directory |
| Voice engine | One file in `packages/voice-engine/src/engines/` | `loadEngines()` reads the directory |
| Pipeline voice | One file in `packages/voice-engine/src/synthesizers/` | `loadSynthesizers()` reads the directory |
| Post-call routine | One file in `apps/routines/src/routines/` | The queue consumer reads the directory |
| Interface text | One file per feature and locale in `apps/panel/src/i18n/` | Each feature loads its dictionary |
| Database change | One timestamped file in `db/migrations/` | The migration runner applies changes in order |
| Release note | One file per change in `.changes/` | The release tool combines fragments |
| Repository check | One file in `fences/` | Vitest runs the directory |

Adding a component means adding its file. A registration-only edit in a second file is a sign
that discovery has been broken somewhere.

<a name="como-aplicar"></a>

## Applying the rule

1. Name the file after the component.
2. Put its name, description, and parameters together in that file.
3. Keep the component's test next to it.
4. Generate lists for the panel from discovery.
5. Keep names unique. Use timestamps for migrations and filenames for tools and engines.

<a name="o-que-continua-centralizado-de-propósito"></a>

## Shared contracts

These shared files define contracts. Changes to them deserve review:

- The closed call event vocabulary. A new event changes the contract for timeline readers.
- The `Tool` and `VoiceEngine` interfaces.
- The [data access layer](isolamento.md).

Shared contracts change when the system's behavior changes. An index file would require
routine edits every time a component is added, causing avoidable conflicts.

<a name="verificação"></a>

## Verification

- The tool discovery test creates a file and checks that it is discovered without another edit.
  The same applies to routines.
- The migration check rejects duplicate or malformed timestamps.
- When a PR for a new tool changes files outside the tool directory, explain why in review.

<a name="documentos-relacionados"></a>

## Related documents

- [One schema path](um-caminho-de-schema.md) applies the idea to database changes.
- [Repository checks](cercas.md) explains how the project enforces the rule.
- See [Adding a tool](../guides/adicionar-uma-ferramenta.md) and [Adding a voice engine](../guides/adicionar-um-motor-de-voz.md).
