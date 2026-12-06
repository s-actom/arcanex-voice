// Server-render "Cérebros deste agente" with fixed `useApi` responses. The Model `required` comes from
// `modelRequired` (gap (a) of DESA-195). Read-only users see the saved choice label and warnings from
// `GET /agents/{id}/analysis-status` without a selector (slice 5b adjustment).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ptBR from "../../../../i18n/pt-BR/agents";
import { fill } from "../../../../i18n/locales";
import type { AnalysisDraft, AnalysisStatus, BrainModelOption, BrainOption } from "./analysis-choice";

const responses = new Map<string, unknown>();
const asked: string[] = [];

vi.mock("../../../../ui/api", () => ({
  useApi: (path: string | null) => {
    if (path !== null) asked.push(path);
    return { data: path === null ? undefined : responses.get(path), error: undefined, reload: () => undefined };
  },
}));

const { AgentBrains } = await import("./brains");

const AGENT = "11111111-1111-4111-8111-111111111111";
const STATUS = `/agents/${AGENT}/analysis-status`;
const accepted: BrainOption = { id: "anthropic", label: "Anthropic", configured: true, keyCheck: { result: "accepted" } };
const models: BrainModelOption[] = [
  { id: "claude-sonnet", label: "Claude Sonnet", price: { input: 3, output: 15 } },
  { id: "claude-sem-preco", label: "Claude sem preço" },
];

const render = (analysis: AnalysisDraft, canConfigure: boolean): string =>
  renderToStaticMarkup(
    createElement(AgentBrains, { agentId: AGENT, t: ptBR, engineLabel: "Simulado", analysis, onChange: () => undefined, costCeilingCents: 500, analyst: null, canConfigure }),
  );

const modelSelect = (html: string): string | undefined => /<select[^>]*aria-label="Modelo"[^>]*>/.exec(html)?.[0];

beforeEach(() => {
  responses.clear();
  asked.length = 0;
  responses.set("/settings/calls.analysis_brain", { key: "calls.analysis_brain", value: null });
});

describe("Model picker for users who configure agents", () => {
  beforeEach(() => {
    responses.set("/brains", [accepted]);
    responses.set("/brains/anthropic/models", { models });
  });

  it("(a) Selecting a brain without a model sets `required`", () => {
    const select = modelSelect(render({ kind: "brain", brain: "anthropic", model: "" }, true));
    expect(select).toBeDefined();
    expect(select).toMatch(/\brequired=""/);
  });

  it("(a) A saved model that has left the list leaves `required` unset and shows a warning", () => {
    const html = render({ kind: "brain", brain: "anthropic", model: "claude-velho" }, true);
    const select = modelSelect(html);
    expect(select).toBeDefined();
    expect(select).not.toMatch(/\brequired/);
    expect(html).toContain(fill(ptBR.readModelGone, { model: "claude-velho" }));
  });

  it("Selecting a listed model leaves `required` unset", () => {
    expect(modelSelect(render({ kind: "brain", brain: "anthropic", model: "claude-sonnet" }, true))).not.toMatch(/\brequired/);
  });

  it("Skips analysis-status and shows the wording for users who can change the choice", () => {
    responses.set("/brains", [{ ...accepted, keyCheck: { result: "invalid_key" } }]);
    const html = render({ kind: "brain", brain: "anthropic", model: "claude-sonnet" }, true);
    expect(asked).not.toContain(STATUS);
    expect(html).toContain(fill(ptBR.readKeyGone, { brain: "Anthropic" }));
    expect(html).not.toContain(fill(ptBR.readKeyGoneAsk, { brain: "Anthropic" }));
  });
});

describe("Labels and warnings for read-only operators", () => {
  const brain: AnalysisDraft = { kind: "brain", brain: "anthropic", model: "claude-sem-preco" };
  const status = (problems: AnalysisStatus["problems"]): AnalysisStatus => ({ choice: "brain", brainLabel: "Anthropic", model: "claude-sem-preco", problems });

  it("Reads analysis-status without requesting /brains or the model list", () => {
    responses.set(STATUS, status([]));
    render(brain, false);
    expect(asked).toContain(STATUS);
    expect(asked.some((path) => path.startsWith("/brains"))).toBe(false);
  });

  it("Shows the brain label in place of its ID and omits <select>", () => {
    responses.set(STATUS, status([]));
    const html = render(brain, false);
    expect(html).toContain("Anthropic · claude-sem-preco");
    expect(html).not.toContain("anthropic · claude-sem-preco");
    expect(html).not.toContain("<select");
  });

  it("Shows the rejected key and asks the operator to contact someone who can configure it", () => {
    responses.set(STATUS, status(["key_gone"]));
    const html = render(brain, false);
    expect(html).toContain(fill(ptBR.readKeyGoneAsk, { brain: "Anthropic" }));
    // Operator copy begins with the configuration copy. Check that the common portion does not appear alone.
    expect(html).not.toContain(`${fill(ptBR.readKeyGone, { brain: "Anthropic" })}</div>`);
    expect(html).not.toContain("<select");
  });

  it("Shows warnings for models outside the list and models without prices", () => {
    responses.set(STATUS, status(["model_gone"]));
    let html = render(brain, false);
    expect(html).toContain(fill(ptBR.readModelGoneAsk, { model: "claude-sem-preco" }));
    expect(html).not.toContain(ptBR.readUnmeasured);

    responses.set(STATUS, status(["unmeasured"]));
    html = render(brain, false);
    expect(html).toContain(ptBR.readUnmeasured);
    expect(html).not.toContain("<select");
  });

  it("Shows no warning before a response arrives and sends no request for a new agent", () => {
    const html = render(brain, false);
    expect(html).not.toContain(ptBR.readUnmeasured);
    asked.length = 0;
    renderToStaticMarkup(
      createElement(AgentBrains, { agentId: null, t: ptBR, engineLabel: "Simulado", analysis: { kind: "organization" }, onChange: () => undefined, costCeilingCents: 0, analyst: null, canConfigure: false }),
    );
    expect(asked.some((path) => path.includes("analysis-status"))).toBe(false);
  });
});
