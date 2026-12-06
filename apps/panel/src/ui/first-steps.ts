import type { Engine } from "./types";

/**
 * Share the three steps before the first call between the empty Calls list and the "Primeiros passos" card
 * in the Settings hub (part 3 of its design). Use one list to keep them in sync. Labels live in the Calls
 * dictionary (`empty.steps`).
 */
export type FirstStepKey = "agent" | "line" | "engine";

export interface FirstStep {
  key: FirstStepKey;
  href: string;
  done: boolean;
}

/**
 * Whether any key-based engine already has a key. The "chave de um motor" step and Voice Engines card read
 * the same `GET /engines` response. No response means `undefined`.
 */
export const engineReady = (engines: readonly Engine[] | undefined): boolean | undefined =>
  engines === undefined ? undefined : engines.some((engine) => engine.requiresKey && engine.keyConfigured);

/** Steps in order. A step that has not loaded counts as incomplete. */
export function firstSteps(read: { agents: readonly unknown[] | undefined; trunks: readonly unknown[] | undefined; engines: readonly Engine[] | undefined }): FirstStep[] {
  return [
    { key: "agent", href: "/agents", done: (read.agents?.length ?? 0) > 0 },
    { key: "line", href: "/line", done: (read.trunks?.length ?? 0) > 0 },
    { key: "engine", href: "/settings/ai", done: engineReady(read.engines) ?? false },
  ];
}

/**
 * Show the "Primeiros passos" card only after all three reads return, with at least one step left. Keep it
 * hidden while loading or if a read fails to avoid flicker.
 */
export function firstStepsPending(read: Parameters<typeof firstSteps>[0]): FirstStep[] | null {
  if (read.agents === undefined || read.trunks === undefined || read.engines === undefined) return null;
  const steps = firstSteps(read);
  return steps.every((step) => step.done) ? null : steps;
}
