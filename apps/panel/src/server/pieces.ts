import type { Tool } from "@deskvoice/tools";
import type { DecisionModel, VoiceEngine } from "@deskvoice/voice-engine";

// `loadEngines()` and `loadTools()` read directories at runtime, but those directories are absent from
// Next's compiled bundle. Discover by directory through the bundler with no central list, so new engines and
// tools appear without edits here. Load lazily because components import `@deskvoice/core`, which the
// bundler treats as asynchronous. `eager` returns that module before evaluation finishes.
const engineModules = import.meta.glob<{ default: VoiceEngine }>(["../../../../packages/voice-engine/src/engines/*.ts", "!../../../../packages/voice-engine/src/engines/*.test.ts"]);
const deciderModules = import.meta.glob<{ default: DecisionModel }>(["../../../../packages/voice-engine/src/deciders/*.ts", "!../../../../packages/voice-engine/src/deciders/*.test.ts"]);
const toolModules = import.meta.glob<{ default: Tool }>(["../../../../packages/tools/src/tools/*.ts", "!../../../../packages/tools/src/tools/*.test.ts"]);

const loadAll = <T>(modules: Record<string, () => Promise<{ default: T }>>): Promise<T[]> =>
  Promise.all(Object.values(modules).map(async (load) => (await load()).default));

let engines: Promise<VoiceEngine[]> | undefined;
let tools: Promise<Tool[]> | undefined;
let deciders: Promise<DecisionModel[]> | undefined;

export function listEngines(): Promise<VoiceEngine[]> {
  return (engines ??= loadAll(engineModules));
}

/** Decision models installed here (`deciders/`) are discovered like engines. */
export function listDecisionModels(): Promise<DecisionModel[]> {
  return (deciders ??= loadAll(deciderModules));
}

/**
 * Tools operators can select for an agent. Exclude tools that declare `available: false`, such as the
 * calendar that no app enables yet, because the session would omit the tool and the choice would silently
 * disappear. Also omit features the session provides automatically (`offeredBySession`, agent handoffs)
 * because they have no checkbox.
 */
export async function listTools(): Promise<Array<{ name: string; description: string }>> {
  return (await (tools ??= loadAll(toolModules))).filter((tool) => tool.available !== false && tool.offeredBySession !== true).map((tool) => ({ name: tool.name, description: tool.description }));
}

export const engineKeySetting = (engineId: string): string => `engine.${engineId}.api_key`;
