// dono: Gonçalo Ferro
// motivo: Section 5.4 of docs/specs/2026-11-21-testes-do-agente.md promises that agent test runs
//   do not dispatch webhooks, notifications, or transfers. Retell invokes the production
//   endpoint when a tool has no mock. This executor leaves tool dispatch out of its imports.
//   Limit: checks tool imports and references to `runTool` in the executor. Review indirect imports.
// revisar em: 2027-05-21
import { describe, it, expect } from "vitest";
import { REPO_ROOT, exists, expectClean, fixture, read } from "./_lib";

const EXECUTOR = "apps/voice/src/agent-test.ts";
const RUNS_TOOLS = [
  { pattern: /\brunTool\b/, what: "usa `runTool`" },
  { pattern: /["'][^"']*run-tool(?:\.[jt]s)?["']/, what: "importa `run-tool`" },
];

/**
 * Ignore comments so mentioning `runTool` does not count as an import. The `[^:"']` guard preserves
 * `https://`.
 */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

function check(root: string): string[] {
  if (!exists(root, EXECUTOR)) return [`${EXECUTOR}: o executor do teste do agente sumiu; mudou de lugar? Atualize a cerca.`];
  const source = code(read(root, EXECUTOR));
  return RUNS_TOOLS.filter(({ pattern }) => pattern.test(source)).map(({ what }) => `${EXECUTOR}: ${what}`);
}

describe("agent-test-runs-no-tool", () => {
  it("keeps tool execution out of agent test runs", () => {
    expectClean(
      check(REPO_ROOT),
      "Return the test's `result` to the model without running a tool. Keep `runTool` and `@deskvoice/tools/run-tool` out of apps/voice/src/agent-test.ts.",
    );
  });

  it("rejects runTool and run-tool imports and allows mentions in comments", () => {
    expect(check(fixture("agent-test-runs-no-tool"))).toEqual([`${EXECUTOR}: usa \`runTool\``, `${EXECUTOR}: importa \`run-tool\``]);
  });
});
