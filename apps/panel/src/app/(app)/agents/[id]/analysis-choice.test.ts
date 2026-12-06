import { describe, expect, it } from "vitest";
import { analysisPatch, analysisStatus, analysisView, modelRequired, toAnalysisDraft, type AnalysisDraft, type BrainModelOption, type BrainOption } from "./analysis-choice";

const brain: AnalysisDraft = { kind: "brain", brain: "anthropic", model: "claude-sonnet" };

describe("Call analysis choice on the agent page", () => {
  it.each([
    [null, { kind: "organization" }],
    [undefined, { kind: "organization" }],
    [{ kind: "engine" }, { kind: "engine" }],
    [{ kind: "brain", brain: "anthropic", model: "claude-sonnet" }, brain],
  ])("Reads %j as an explicit choice", (value, draft) => {
    expect(toAnalysisDraft(value)).toEqual(draft);
  });

  it.each([
    ["sem o kind", { brain: "anthropic", model: "claude-sonnet" }],
    ["um kind desconhecido", { kind: "organization" }],
    ["cérebro sem o modelo", { kind: "brain", brain: "anthropic" }],
    ["o motor com um campo a mais", { kind: "engine", brain: "anthropic" }],
    ["um texto solto", "engine"],
    ["uma lista", [null]],
  ])("Treats a malformed saved choice (%s) as invalid and does not inherit the organization setting", (_caso, value) => {
    expect(toAnalysisDraft(value)).toEqual({ kind: "invalid" });
  });

  it("Omits an unchanged choice from the request and leaves the column intact", () => {
    for (const saved of [{ kind: "organization" }, { kind: "engine" }, brain] as AnalysisDraft[]) expect(analysisPatch(saved, saved, false)).toEqual({});
    expect(analysisPatch({ ...brain }, brain, true)).toEqual({});
  });

  it("Omits a malformed saved choice from the request", () => {
    for (const saved of [{ kind: "invalid" }, { kind: "organization" }, { kind: "engine" }, brain] as AnalysisDraft[]) expect(analysisPatch({ kind: "invalid" }, saved, true)).toEqual({});
  });

  it("Sends a changed choice in API format and includes unpriced-model acceptance only with a brain", () => {
    expect(analysisPatch({ kind: "organization" }, brain, false)).toEqual({ analysisBrain: null });
    expect(analysisPatch({ kind: "engine" }, { kind: "organization" }, true)).toEqual({ analysisBrain: { kind: "engine" } });
    expect(analysisPatch(brain, { kind: "organization" }, false)).toEqual({ analysisBrain: { kind: "brain", brain: "anthropic", model: "claude-sonnet" } });
    expect(analysisPatch(brain, { kind: "invalid" }, true)).toEqual({ analysisBrain: { kind: "brain", brain: "anthropic", model: "claude-sonnet" }, acceptUnmeasured: true });
    expect(analysisPatch({ ...brain, model: "outro" }, brain, false)).toEqual({ analysisBrain: { kind: "brain", brain: "anthropic", model: "outro" } });
  });

  it("Blocks saving through the Model picker only when a brain has no model selected", () => {
    expect(modelRequired({ kind: "brain", brain: "anthropic", model: "" })).toBe(true);
    // The saved model disappeared from the list. An unchanged choice does not block saving and the save
    // omits that column.
    const gone: AnalysisDraft = { kind: "brain", brain: "anthropic", model: "modelo-que-sumiu" };
    expect(modelRequired(gone)).toBe(false);
    expect(analysisPatch(gone, gone, false)).toEqual({});
    for (const draft of [{ kind: "organization" }, { kind: "engine" }, { kind: "invalid" }] as AnalysisDraft[]) expect(modelRequired(draft)).toBe(false);
  });
});

describe("Call analysis warnings (analysisView)", () => {
  const anthropic: BrainOption = { id: "anthropic", label: "Anthropic", configured: true, keyCheck: { result: "accepted" } };
  const openai: BrainOption = { id: "openai", label: "OpenAI", configured: true, keyCheck: { result: "accepted" } };
  const priced: BrainModelOption = { id: "claude-sonnet", label: "Claude Sonnet", price: { input: 3, output: 15 } };
  const noPrice: BrainModelOption = { id: "claude-novo", label: "Claude Novo" };
  const brains = [anthropic, openai];
  const models = [priced, noPrice];
  const quiet = { keyGone: false, modelGone: false, unmeasured: false };

  it("Warns when the saved model leaves the list and still allows saving", () => {
    const view = analysisView({ analysis: { kind: "brain", brain: "anthropic", model: "modelo-que-sumiu" }, brains, models });
    expect(view).toMatchObject({ keyGone: false, modelGone: true, unmeasured: false, required: false, model: undefined });
  });

  it("Blocks saving when the selected brain has no model and shows no warning", () => {
    expect(analysisView({ analysis: { kind: "brain", brain: "anthropic", model: "" }, brains, models })).toMatchObject({ ...quiet, required: true });
    expect(analysisView({ analysis: { kind: "brain", brain: "anthropic", model: "" }, brains: undefined, models: undefined }).required).toBe(true);
  });

  it("A priced model from the list allows saving without warnings", () => {
    expect(analysisView({ analysis: brain, brains, models })).toMatchObject({ ...quiet, required: false, model: priced });
  });

  it.each([
    ["recusada", { ...anthropic, keyCheck: { result: "rejected" } }],
    ["nunca conferida", { ...anthropic, keyCheck: null }],
    ["sem configuração", { ...anthropic, configured: false }],
  ])("Shows only the warning for the %s key, with no model or missing-price warning", (_caso, option) => {
    // The model is also absent from the list, but only the missing-key warning appears.
    const gone = analysisView({ analysis: { kind: "brain", brain: "anthropic", model: "modelo-que-sumiu" }, brains: [option, openai], models });
    expect(gone).toMatchObject({ keyGone: true, modelGone: false, unmeasured: false });
    expect(gone.accepted).toEqual([openai]);
    const unpriced = analysisView({ analysis: { kind: "brain", brain: "anthropic", model: "claude-novo" }, brains: [option, openai], models });
    expect(unpriced).toMatchObject({ keyGone: true, modelGone: false, unmeasured: false });
  });

  it("Treats a brain that disappeared from the list as having a missing key", () => {
    expect(analysisView({ analysis: brain, brains: [openai], models }).keyGone).toBe(true);
  });

  it("Warns when the model has no price and sends acceptance when selected", () => {
    const view = analysisView({ analysis: { kind: "brain", brain: "anthropic", model: "claude-novo" }, brains, models });
    expect(view).toMatchObject({ keyGone: false, modelGone: false, unmeasured: true, required: false });
    expect(view.unmeasuredOf("claude-novo")).toBe(true);
    expect(view.unmeasuredOf("claude-sonnet")).toBe(false);
    expect(view.unmeasuredOf("fora-da-lista")).toBe(false);
  });

  it.each([
    ["as duas listas carregando", undefined, undefined],
    ["a lista de modelos carregando", brains, undefined],
    ["a lista de cérebros carregando", undefined, models],
  ])("Shows no false warnings with %s", (_caso, brainList, modelList) => {
    for (const analysis of [brain, { kind: "brain", brain: "anthropic", model: "modelo-que-sumiu" }] as AnalysisDraft[]) {
      const view = analysisView({ analysis, brains: brainList, models: modelList });
      expect(view.keyGone).toBe(false);
      // Without a model list, the model was never "saiu" from it.
      if (modelList === undefined) expect(view.modelGone).toBe(false);
      expect(view.unmeasured).toBe(false);
    }
  });

  it("Readers whose lists never load see no warnings for any choice", () => {
    for (const analysis of [{ kind: "organization" }, { kind: "engine" }, { kind: "invalid" }, brain, { kind: "brain", brain: "x", model: "" }] as AnalysisDraft[]) {
      expect(analysisView({ analysis, brains: undefined, models: undefined })).toMatchObject(quiet);
    }
  });

  it("Shows no warning or model for non-brain choices, even with the lists loaded", () => {
    for (const analysis of [{ kind: "organization" }, { kind: "engine" }, { kind: "invalid" }] as AnalysisDraft[]) {
      expect(analysisView({ analysis, brains: [], models })).toMatchObject({ ...quiet, required: false, brain: "", modelId: "" });
    }
  });

  it("the list supplies the label, and an unknown brain or loading list falls back to the ID", () => {
    expect(analysisView({ analysis: brain, brains, models }).labelOf("anthropic")).toBe("Anthropic");
    expect(analysisView({ analysis: brain, brains, models }).labelOf("desconhecido")).toBe("desconhecido");
    expect(analysisView({ analysis: brain, brains: undefined, models }).labelOf("anthropic")).toBe("anthropic");
  });

  it("Offers only configured brains with accepted keys", () => {
    const view = analysisView({ analysis: { kind: "organization" }, brains: [anthropic, { ...openai, keyCheck: { result: "rejected" } }, { ...openai, id: "x", configured: false }], models: undefined });
    expect(view.accepted).toEqual([anthropic]);
  });
});

describe("Saved choice for read-only users (analysisStatus, using the server-side analysisView rule)", () => {
  const accepted: BrainOption = { id: "anthropic", label: "Anthropic", configured: true, keyCheck: { result: "accepted" } };
  const refused: BrainOption = { ...accepted, keyCheck: { result: "invalid_key" } };
  const priced: BrainModelOption = { id: "claude-sonnet", label: "Claude Sonnet", price: { input: 3, output: 15 } };
  const noPrice: BrainModelOption = { id: "claude-sem-preco", label: "Claude sem preço" };
  const status = (analysis: AnalysisDraft, brains: BrainOption[] | undefined, models: BrainModelOption[] | undefined) => analysisStatus({ analysis, brains, models });

  it("A non-brain choice has no label, model, or warning", () => {
    for (const choice of ["organization", "engine", "invalid"] as const) {
      expect(status({ kind: choice } as AnalysisDraft, [refused], [noPrice])).toEqual({ choice, brainLabel: null, model: null, problems: [] });
    }
  });

  it("Shows the label without a warning for a brain with an accepted key and a priced model", () => {
    expect(status(brain, [accepted], [priced])).toEqual({ choice: "brain", brainLabel: "Anthropic", model: "claude-sonnet", problems: [] });
  });

  it("Names each analysisView warning", () => {
    expect(status(brain, [refused], [priced]).problems).toEqual(["key_gone"]);
    expect(status(brain, [{ ...accepted, configured: false }], [priced]).problems).toEqual(["key_gone"]);
    expect(status(brain, [accepted], [noPrice]).problems).toEqual(["model_gone"]);
    expect(status({ kind: "brain", brain: "anthropic", model: "claude-sem-preco" }, [accepted], [noPrice]).problems).toEqual(["unmeasured"]);
  });

  it("Shows only the key warning when the key is rejected and the model has left the list, as on the settings page", () => {
    expect(status(brain, [refused], [noPrice]).problems).toEqual(["key_gone"]);
    expect(analysisView({ analysis: brain, brains: [refused], models: [noPrice] })).toMatchObject({ keyGone: true, modelGone: false, unmeasured: false });
  });

  it("Shows a missing-key warning and uses the ID as the label for a brain that is no longer discovered", () => {
    expect(status({ kind: "brain", brain: "sumiu", model: "m" }, [accepted], undefined)).toEqual({ choice: "brain", brainLabel: "sumiu", model: "m", problems: ["key_gone"] });
  });
});
