// Server-render the agent tests page (slice 7c). Check expected and actual output side by side, a statement
// of test limitations, cost copy before the first click, a disabled button with a reason for engines lacking
// `textMode`, and no button for read-only users.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import en from "../../../../../i18n/en/agent-tests";
import es from "../../../../../i18n/es/agent-tests";
import ptBR from "../../../../../i18n/pt-BR/agent-tests";
import { TestEditor, problemText } from "./editor";
import { blankTest, blankTool, toDraft } from "./form";
import { RunControls, RunResult, TestRow, type ListedTest, type RunDetail } from "./view";

const noop = (): void => undefined;
const TURNS: ListedTest["turns"] = [
  { user: "Quero remarcar para sexta.", expect: { tools: [{ tool: "create_task", args: { title: { contains: "Marina" } }, result: { ok: true, message: "Pendência aberta." } }] } },
  { user: "Era só isso.", expect: { tools: [{ tool: "end_call", result: { ok: true } }] } },
];
const failedRun: RunDetail = {
  id: "r1",
  testId: "t1",
  engine: "openai-realtime",
  status: "failed",
  errorCode: null,
  configHash: "h1",
  startedAt: "2026-11-23T12:00:00.000Z",
  finishedAt: "2026-11-23T12:00:05.000Z",
  turns: [
    {
      user: "Quero remarcar para sexta.",
      says: "Vou anotar para a recepção.",
      tools: [{ name: "create_task", args: { title: "Remarcar limpeza" }, result: { ok: true, message: "Pendência aberta." } }],
      verdict: {
        passed: false,
        failures: [{ reason: "args_mismatch", detail: { expected: { tool: "create_task", args: { title: { contains: "Marina" } } }, got: { tool: "create_task", args: { title: "Remarcar limpeza" } } } }],
      },
    },
  ],
};
const test = (overrides: Partial<ListedTest> = {}): ListedTest => ({
  id: "t1",
  name: "Remarcação",
  turns: TURNS,
  updatedAt: "2026-11-23T11:00:00.000Z",
  lastRun: { id: "r1", status: "failed", errorCode: null, configHash: "h1", startedAt: "2026-11-23T12:00:00.000Z", finishedAt: "2026-11-23T12:00:05.000Z" },
  stale: false,
  ...overrides,
});
const text = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((match) => text(match[1] ?? "").trim());

describe("o resultado da rodada", () => {
  it("A failed test shows the verdict, the coverage note, and expected and actual values side by side", () => {
    const html = renderToStaticMarkup(createElement(RunResult, { run: failedRun, testTurns: TURNS, t: ptBR }));
    const shown = text(html);
    expect(shown).toContain(ptBR.result.failed);
    expect(shown).toContain("O teste confere o que o agente decide, e não como ele ouve e fala.");
    expect(shown).toContain(ptBR.result.reasons.args_mismatch);
    // Expected and actual values appear side by side in the same grid.
    expect(html).toMatch(/md:grid-cols-2[^>]*><div[^>]*><span[^>]*>Esperado<\/span><pre[^>]*>[^<]*&quot;contains&quot;: &quot;Marina&quot;[\s\S]*?<\/pre><\/div><div[^>]*><span[^>]*>O que veio<\/span><pre[^>]*>[^<]*&quot;title&quot;: &quot;Remarcar limpeza&quot;/);
    // A turn missing from the run appears as not run.
    expect(shown).toContain("Era só isso.");
    expect(shown.split(ptBR.result.notReached)).toHaveLength(2);
  });

  it("Passed and errored tests show the coverage note. An error shows its reason, including a restart", () => {
    const passed = text(renderToStaticMarkup(createElement(RunResult, { run: { ...failedRun, status: "passed", turns: [] }, testTurns: [], t: ptBR })));
    expect(passed).toContain(ptBR.result.passed);
    expect(passed).toContain(ptBR.scope);
    const restarted = text(renderToStaticMarkup(createElement(RunResult, { run: { ...failedRun, status: "error", errorCode: "process_restarted", turns: [] }, testTurns: TURNS, t: ptBR })));
    expect(restarted).toContain(ptBR.result.errors.process_restarted);
    expect(restarted).toContain(ptBR.scope);
    expect(restarted.split(ptBR.result.notReached)).toHaveLength(3);
    const gaveUp = text(renderToStaticMarkup(createElement(RunResult, { run: { ...failedRun, status: "running", turns: [] }, testTurns: TURNS, t: ptBR, gaveUp: true })));
    expect(gaveUp).toContain(ptBR.result.gaveUp);
  });

  it("The coverage note is available in all three languages", () => {
    for (const t of [ptBR, en, es]) expect(text(renderToStaticMarkup(createElement(RunResult, { run: failedRun, testTurns: TURNS, t })))).toContain(t.scope);
  });
});

describe("Buttons and cost notice", () => {
  it("Shows the cost notice and enables the buttons before the first click", () => {
    const html = renderToStaticMarkup(createElement(RunControls, { t: ptBR, canConfigure: true, textMode: true, busy: false, hasTests: true, onNew: noop, onRunAll: noop }));
    expect(text(html)).toContain("Cada rodada usa o motor deste agente com a sua chave e entra no custo do mês. Nenhuma ferramenta roda de verdade.");
    expect(buttons(html)).toEqual([ptBR.newTest, ptBR.runAll]);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Rodar todos/);
  });

  it("For an engine without textMode, disables 'Rodar todos' and 'Rodar' and explains why", () => {
    const controls = renderToStaticMarkup(createElement(RunControls, { t: ptBR, canConfigure: true, textMode: false, busy: false, hasTests: true, onNew: noop, onRunAll: noop }));
    expect(text(controls)).toContain("Este motor ainda não roda testes.");
    expect(controls).toMatch(/<button[^>]*disabled=""[^>]*>Rodar todos<\/button>/);
    const row = renderToStaticMarkup(createElement(TestRow, { test: test(), t: ptBR, locale: "pt-BR", canConfigure: true, textMode: false, busy: false, open: false, onRun: noop, onEdit: noop, onDelete: noop, onToggle: noop }));
    expect(row).toMatch(/<button[^>]*disabled=""[^>]*title="Este motor ainda não roda testes."[^>]*>Rodar<\/button>/);
  });

  it("Read-only users see the result and notice without create, run, edit, or delete buttons", () => {
    expect(renderToStaticMarkup(createElement(RunControls, { t: ptBR, canConfigure: false, textMode: true, busy: false, hasTests: true, onNew: noop, onRunAll: noop }))).toBe("");
    const row = renderToStaticMarkup(createElement(TestRow, { test: test({ stale: true }), t: ptBR, locale: "pt-BR", canConfigure: false, textMode: true, busy: false, open: false, onRun: noop, onEdit: noop, onDelete: noop, onToggle: noop }));
    expect(buttons(row)).toEqual([ptBR.showResult]);
    expect(text(row)).toContain(ptBR.status.failed);
    expect(text(row)).toContain("Não rodado com a configuração atual");
  });

  it("Editors see all four row buttons. The warning appears only after a configuration change", () => {
    const row = renderToStaticMarkup(createElement(TestRow, { test: test(), t: ptBR, locale: "pt-BR", canConfigure: true, textMode: true, busy: false, open: true, onRun: noop, onEdit: noop, onDelete: noop, onToggle: noop }));
    expect(buttons(row)).toEqual([ptBR.hideResult, ptBR.run, ptBR.edit, ptBR.delete]);
    expect(text(row)).not.toContain(ptBR.stale);
    const never = renderToStaticMarkup(createElement(TestRow, { test: test({ lastRun: null }), t: ptBR, locale: "pt-BR", canConfigure: true, textMode: true, busy: false, open: false, onRun: noop, onEdit: noop, onDelete: noop, onToggle: noop }));
    expect(text(never)).toContain(ptBR.status.never);
  });
});

describe("o editor do teste", () => {
  it("Provides separate fields for speech, tool, field name, response, and excerpts, with no JSON input", () => {
    const draft = toDraft("Remarcação", TURNS);
    const html = renderToStaticMarkup(createElement(TestEditor, { draft, onChange: noop, t: ptBR, tools: ["create_task", "end_call"], isNew: false, problems: [], saving: false, error: "", onSave: noop, onCancel: noop }));
    const shown = text(html);
    for (const label of [ptBR.editor.name, ptBR.editor.user, ptBR.editor.tool, ptBR.editor.field, ptBR.editor.kind, ptBR.editor.answer, ptBR.editor.says, ptBR.editor.saysNot, ptBR.editor.onlyThese]) expect(shown).toContain(label);
    expect(html).toMatch(/<textarea[^>]*>Quero remarcar para sexta\.<\/textarea>/);
    expect(html).toMatch(/<option value="create_task" selected="">create_task<\/option>/);
    expect(html).toContain('value="title"');
    expect(html).toMatch(/<option value="contains" selected="">contém o trecho<\/option>/);
    expect(html).toContain('value="Pendência aberta."');
    // No field displays raw JSON, including its keys or brackets.
    expect(html).not.toMatch(/value="[{[]/);
    expect(html).not.toMatch(/<textarea[^>]*>[{[]/);
  });

  it("shows the issues in place and numbers them from 1", () => {
    const html = renderToStaticMarkup(
      createElement(TestEditor, { draft: { ...blankTest(), turns: [{ ...blankTest().turns[0]!, tools: [blankTool()] }] }, onChange: noop, t: ptBR, tools: [], isNew: true, problems: [{ problem: "toolMissing", turn: 0, tool: 0 }], saving: false, error: "", onSave: noop, onCancel: noop }),
    );
    expect(text(html)).toContain("Escolha a ferramenta 1 do turno 1.");
    expect(problemText({ problem: "nameMissing" }, en)).toBe("Give the test a name.");
  });
});
