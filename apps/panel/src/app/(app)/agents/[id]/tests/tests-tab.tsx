"use client";

// Agent tests (item 7 from the Vapi research, slice 7c, section 5.6 of
// docs/specs/2026-11-21-testes-do-agente.md). Agent editors can create, edit, delete, and run tests.
// Read-only users see test definitions and results without those buttons. Running requires a click. Saving
// instructions does not run tests, and "não rodado com a configuração atual" reminds the user. Since tab
// slice 1 (design 2026-11-26), tests live on the agent's Tests tab, and the previous address (`page.tsx`
// alongside this file) redirects there.
import { useEffect, useRef, useState } from "react";
import en from "../../../../../i18n/en/agent-tests";
import es from "../../../../../i18n/es/agent-tests";
import { fill } from "../../../../../i18n/locales";
import ptBR from "../../../../../i18n/pt-BR/agent-tests";
import { useDict, useLocale } from "../../../../../i18n/provider";
import { api, useApi } from "../../../../../ui/api";
import { useErrorText } from "../../../../../ui/errors";
import { Button, EmptyState, Notice, Panel, Skeleton } from "../../../../../ui/kit";
import { useCanConfigure } from "../../../../../ui/me";
import type { Agent } from "../../../../../ui/types";
import { TestEditor } from "./editor";
import { blankTest, draftProblems, toDraft, toolChoices, toTurns, type DraftProblem, type TestDraft } from "./form";
import { pollRun } from "./poll";
import { refusalText } from "./refusal";
import { RunControls, RunResult, TestRow, type ListedTest, type RunDetail, type TestsList } from "./view";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Editing {
  testId: string | null;
  draft: TestDraft;
}

/** The Tests tab uses the agent page's heading, back action, and read-only notice. */
export function AgentTestsTab({ id }: { id: string }) {
  const t = useDict(ptBR, en, es);
  const locale = useLocale();
  const canConfigure = useCanConfigure();
  const errorText = useErrorText();
  const agent = useApi<Agent>(`/agents/${id}`);
  const list = useApi<TestsList>(`/agents/${id}/tests`);

  const [editing, setEditing] = useState<Editing | null>(null);
  const [problems, setProblems] = useState<DraftProblem[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [runs, setRuns] = useState<Record<string, { run: RunDetail; gaveUp: boolean }>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [deleting, setDeleting] = useState<ListedTest | null>(null);
  // Stop polling the run when the page unmounts.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** Follow a run to completion, display each response, and return the final state. */
  const follow = async (testId: string, runId: string): Promise<void> => {
    setOpen((current) => ({ ...current, [testId]: true }));
    const outcome = await pollRun(
      async () => {
        const run = await api<RunDetail>(`/agents/${id}/tests/${testId}/runs/${runId}`);
        if (alive.current) setRuns((current) => ({ ...current, [testId]: { run, gaveUp: false } }));
        return run;
      },
      { sleep, cancelled: () => !alive.current },
    );
    const last = outcome.run;
    if (!outcome.finished && outcome.reason === "gave_up" && last && alive.current) setRuns((current) => ({ ...current, [testId]: { run: last, gaveUp: true } }));
  };

  const runOne = async (test: ListedTest): Promise<void> => {
    const { runId } = await api<{ runId: string }>(`/agents/${id}/tests/${test.id}/run`, { method: "POST" });
    await follow(test.id, runId);
  };

  /** Runs tests one at a time. Stop the queue at the first refusal, such as the monthly cap. */
  const run = async (tests: ListedTest[]): Promise<void> => {
    setBusy(true);
    setActionError("");
    try {
      for (const test of tests) {
        if (!alive.current) return;
        await runOne(test);
      }
    } catch (error) {
      setActionError(refusalText(error, t, errorText));
    } finally {
      setBusy(false);
      list.reload();
    }
  };

  const toggle = (test: ListedTest): void => {
    const next = !open[test.id];
    setOpen((current) => ({ ...current, [test.id]: next }));
    // Load the latest run when opening the tab. Follow any run in progress, even if it started in another
    // tab.
    if (next && test.lastRun && runs[test.id]?.run.id !== test.lastRun.id) {
      follow(test.id, test.lastRun.id).catch((error: unknown) => setActionError(refusalText(error, t, errorText)));
    }
  };

  const save = async (): Promise<void> => {
    if (!editing) return;
    const found = draftProblems(editing.draft);
    setProblems(found);
    setSaveError("");
    if (found.length > 0) return;
    setSaving(true);
    try {
      const body = { name: editing.draft.name.trim(), turns: toTurns(editing.draft) };
      if (editing.testId === null) await api(`/agents/${id}/tests`, { method: "POST", body });
      else await api(`/agents/${id}/tests/${editing.testId}`, { method: "PATCH", body });
      setEditing(null);
      setProblems([]);
      list.reload();
    } catch (error) {
      setSaveError(refusalText(error, t, errorText));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (test: ListedTest): Promise<void> => {
    setBusy(true);
    setActionError("");
    try {
      await api(`/agents/${id}/tests/${test.id}`, { method: "DELETE" });
      setDeleting(null);
      setRuns(({ [test.id]: _gone, ...rest }) => rest);
      list.reload();
    } catch (error) {
      setActionError(refusalText(error, t, errorText));
    } finally {
      setBusy(false);
    }
  };

  if ((agent.error && !agent.data) || (list.error && !list.data)) {
    const error = agent.error ?? list.error;
    return <Notice tone="fail">{error?.code === "not_found" ? t.notFound : errorText(error)}</Notice>;
  }
  if (!agent.data || !list.data) {
    return <Skeleton lines={6} />;
  }

  const tests = list.data.tests;
  const handoff = (agent.data.agentHandoffTargets ?? []).length > 0;
  return (
    <div className="grid gap-6">
      <div className="grid max-w-[64ch] gap-1">
        <h2 className="text-[1.25rem] leading-snug font-bold">{t.tabTitle}</h2>
        <p className="text-muted">{t.lead}</p>
      </div>
      <RunControls
        t={t}
        canConfigure={canConfigure}
        textMode={list.data.textMode}
        busy={busy || editing !== null}
        hasTests={tests.length > 0}
        onNew={() => {
          setEditing({ testId: null, draft: blankTest() });
          setProblems([]);
          setSaveError("");
        }}
        onRunAll={() => void run(tests)}
      />
      {list.data.textMode === null ? <Notice tone="warn">{t.voiceUnavailable}</Notice> : null}
      {actionError ? <Notice tone="fail">{actionError}</Notice> : null}

      {editing && canConfigure ? (
        <TestEditor
          draft={editing.draft}
          onChange={(draft) => setEditing({ ...editing, draft })}
          t={t}
          tools={toolChoices(agent.data.tools, handoff, editing.draft)}
          isNew={editing.testId === null}
          problems={problems}
          saving={saving}
          error={saveError}
          onSave={() => void save()}
          onCancel={() => setEditing(null)}
        />
      ) : null}

      {deleting ? (
        <Notice tone="warn">
          <span className="grid gap-3">
            <span>{fill(t.deleteConfirm, { name: deleting.name })}</span>
            <span className="flex flex-wrap gap-2">
              <Button type="button" variant="danger" busy={busy} onClick={() => void remove(deleting)}>
                {t.deleteYes}
              </Button>
              <Button type="button" variant="ghost" onClick={() => setDeleting(null)} disabled={busy}>
                {t.cancel}
              </Button>
            </span>
          </span>
        </Notice>
      ) : null}

      <Panel>
        {tests.length === 0 ? (
          <EmptyState icon={null} title={t.empty}>
            {t.emptyBody}
          </EmptyState>
        ) : (
          <ul className="grid">
            {tests.map((test) => {
              const shown = runs[test.id];
              return (
                <TestRow
                  key={test.id}
                  test={test}
                  t={t}
                  locale={locale}
                  canConfigure={canConfigure}
                  textMode={list.data?.textMode ?? null}
                  busy={busy || editing !== null}
                  open={open[test.id] === true}
                  onRun={() => void run([test])}
                  onEdit={() => {
                    setEditing({ testId: test.id, draft: toDraft(test.name, test.turns) });
                    setProblems([]);
                    setSaveError("");
                  }}
                  onDelete={() => setDeleting(test)}
                  onToggle={() => toggle(test)}
                >
                  {open[test.id] && shown ? <RunResult run={shown.run} testTurns={test.turns} t={t} gaveUp={shown.gaveUp} /> : null}
                </TestRow>
              );
            })}
          </ul>
        )}
      </Panel>
    </div>
  );
}
