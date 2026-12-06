/**
 * The agent draft's call analysis choice (R4, slice 5). `organization` means the null column inherits
 * `calls.analysis_brain`. `engine` and `brain` are the variants of `AgentAnalysisBrain`. `invalid` is a
 * malformed saved value that the panel shows and leaves untouched.
 */
export type AnalysisDraft = { kind: "organization" } | { kind: "engine" } | { kind: "brain"; brain: string; model: string } | { kind: "invalid" };

const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** Initialize the draft with the `analysisBrain` from the API. Null or absent inherits the organization setting. */
export function toAnalysisDraft(value: unknown): AnalysisDraft {
  if (value === null || value === undefined) return { kind: "organization" };
  if (typeof value !== "object" || Array.isArray(value)) return { kind: "invalid" };
  const choice = value as Record<string, unknown>;
  const keys = Object.keys(choice).sort().join(",");
  if (choice.kind === "engine" && keys === "kind") return { kind: "engine" };
  if (choice.kind === "brain" && keys === "brain,kind,model" && isText(choice.brain) && isText(choice.model)) return { kind: "brain", brain: choice.brain, model: choice.model };
  return { kind: "invalid" };
}

const sameChoice = (a: AnalysisDraft, b: AnalysisDraft): boolean =>
  a.kind === b.kind && (a.kind !== "brain" || (b.kind === "brain" && a.brain === b.brain && a.model === b.model));

/**
 * Omit unchanged or malformed analysis choices from the save request. Saving a different field leaves the
 * column intact and skips revalidation if the brain's key was later removed. Send `acceptUnmeasured` only
 * for a newly chosen brain model whose missing-price warning is visible.
 */
export function analysisPatch(
  draft: AnalysisDraft,
  saved: AnalysisDraft,
  acceptUnmeasured: boolean,
): { analysisBrain: { kind: "engine" } | { kind: "brain"; brain: string; model: string } | null; acceptUnmeasured?: true } | Record<string, never> {
  if (draft.kind === "invalid" || sameChoice(draft, saved)) return {};
  if (draft.kind === "organization") return { analysisBrain: null };
  if (draft.kind === "engine") return { analysisBrain: { kind: "engine" } };
  return { analysisBrain: { kind: "brain", brain: draft.brain, model: draft.model }, ...(acceptUnmeasured && { acceptUnmeasured: true as const }) };
}

/**
 * The Model picker blocks saving only if a brain is selected without a model. A saved model that drops out
 * of the list keeps its warning but other fields can still be saved because `analysisPatch` omits that
 * choice.
 */
export function modelRequired(draft: AnalysisDraft): boolean {
  return draft.kind === "brain" && draft.model === "";
}

/** The Brains list describes each brain. Only those with accepted keys can be selected. */
export interface BrainOption {
  id: string;
  label: string;
  configured: boolean;
  keyCheck: { result: string } | null;
}

export interface BrainModelOption {
  id: string;
  label: string;
  price?: unknown;
}

/** Calculate the visible call analysis state here so the tests can cover each rule. */
export interface AnalysisView {
  /** Selected brain, or `""` when the choice is not a brain. */
  brain: string;
  /** Selected model, or `""`. */
  modelId: string;
  /** The picker offers configured brains with accepted keys. */
  accepted: BrainOption[];
  /** The selected brain's models, empty while its list loads. */
  models: BrainModelOption[];
  /** Selected model if it is in the brain's model list. */
  model: BrainModelOption | undefined;
  /** The selected brain has no accepted key. This applies only once the brains list loads. */
  keyGone: boolean;
  /** The selected model left the brain's list. This requires a loaded model list and an accepted key. */
  modelGone: boolean;
  /** Show the missing-price warning when the selected model is listed without a price and its key still exists. */
  unmeasured: boolean;
  /** The Model picker prevents saving (see `modelRequired`). */
  required: boolean;
  /** Get the brain label from the list. Use the ID if the brain is absent or the list is still loading. */
  labelOf(id: string): string;
  /** Whether selecting this model now shows the missing-price warning (the `acceptUnmeasured` of `onChange`). */
  unmeasuredOf(id: string): boolean;
}

/**
 * Call analysis warnings. `brains` and `models` arrive as `undefined` while loading and for read-only users.
 * An unavailable list cannot trigger a warning. A brain without an accepted key or with a model that left
 * the list cannot analyze this agent's calls. The routine neither inherits the organization choice nor falls
 * back to the engine.
 */
export function analysisView({
  analysis,
  brains,
  models,
}: {
  analysis: AnalysisDraft;
  brains: BrainOption[] | undefined;
  models: BrainModelOption[] | undefined;
}): AnalysisView {
  const brain = analysis.kind === "brain" ? analysis.brain : "";
  const modelId = analysis.kind === "brain" ? analysis.model : "";
  const accepted = (brains ?? []).filter((option) => option.configured && option.keyCheck?.result === "accepted");
  const list = models ?? [];
  const model = list.find((item) => item.id === modelId);
  const keyGone = brain !== "" && brains !== undefined && !accepted.some((option) => option.id === brain);
  const modelGone = brain !== "" && !keyGone && modelId !== "" && models !== undefined && model === undefined;
  return {
    brain,
    modelId,
    accepted,
    models: list,
    model,
    keyGone,
    modelGone,
    unmeasured: model !== undefined && model.price === undefined && !keyGone,
    required: modelRequired(analysis),
    labelOf: (id) => brains?.find((option) => option.id === id)?.label ?? id,
    unmeasuredOf: (id) => {
      const next = list.find((item) => item.id === id);
      return next !== undefined && next.price === undefined;
    },
  };
}

/** The named `analysisView` warnings for read-only users (`GET /agents/{id}/analysis-status`). */
export type AnalysisProblem = "key_gone" | "model_gone" | "unmeasured";

export interface AnalysisStatus {
  choice: AnalysisDraft["kind"];
  /** The selected brain's label or its ID if unlisted. Use `null` for other choice types. */
  brainLabel: string | null;
  model: string | null;
  problems: AnalysisProblem[];
}

/**
 * Read-only users see the saved choice and named warnings from the `analysisView` rules. `brains` and
 * `models` are already loaded on the server. Keep the key, raw test result, and model list on the server.
 */
export function analysisStatus(input: { analysis: AnalysisDraft; brains: BrainOption[] | undefined; models: BrainModelOption[] | undefined }): AnalysisStatus {
  const { analysis } = input;
  if (analysis.kind !== "brain") return { choice: analysis.kind, brainLabel: null, model: null, problems: [] };
  const view = analysisView(input);
  const problems: AnalysisProblem[] = [];
  if (view.keyGone) problems.push("key_gone");
  if (view.modelGone) problems.push("model_gone");
  if (view.unmeasured) problems.push("unmeasured");
  return { choice: "brain", brainLabel: view.labelOf(analysis.brain), model: analysis.model, problems };
}
