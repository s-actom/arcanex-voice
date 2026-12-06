import type { ProcessingLocation } from "@deskvoice/voice-engine/types";
import type { Analyst } from "../../../../ui/types";

/** A decision model listed by the filter page (`/speech-filter`), showing only whether its key exists. */
export interface DecisionModelView {
  id: string;
  label: string;
  provider: string;
  processingLocation: ProcessingLocation;
  keyless: boolean;
  key: { configured: boolean };
}

/** An analyst is ready when it needs no key or has one saved. Without a required key, it sends nothing to the provider. */
export const isReady = (model: DecisionModelView): boolean => model.keyless || model.key.configured;

/**
 * Offer installed analyst models with keys (design R6, slice 4). Keep the analyst's saved model visible even
 * if its key is missing so the panel can explain why it analyzes nothing.
 */
export function offeredModels(models: readonly DecisionModelView[], current: string | null): DecisionModelView[] {
  return models.filter((model) => isReady(model) || model.id === current);
}

/** This model sends call text outside the server. */
export const leavesServer = (model: DecisionModelView): boolean => model.processingLocation.kind !== "this-server";

/**
 * Ask for confirmation naming the provider (section 2.1) when an external model has no current confirmation,
 * whether new, changed, or never confirmed. The panel asks before saving and the route enforces the same
 * rule (`consentFor`).
 */
export function needsConfirmation(model: DecisionModelView, editing: Pick<Analyst, "decisionModel" | "providerConfirmedAt"> | null): boolean {
  if (!leavesServer(model)) return false;
  return editing === null || editing.decisionModel !== model.id || editing.providerConfirmedAt === null;
}

/**
 * Engines that deliver guidance to the agent (`VoiceSession.guide`, design R6, section 3.3). Gemini Live
 * does not deliver it in v1. Add an engine when it implements `guide`. For unlisted engines, the panel
 * explains that the analyst measures but sends no guidance.
 */
export const GUIDED_ENGINES: readonly string[] = ["openai-realtime", "simulated"];
