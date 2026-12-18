// dono: Gonçalo Ferro
// motivo: CI runs the root `pnpm typecheck`, but the root `tsconfig.json` excludes `apps/panel`.
//   `next build` uses `tsconfig.build.json`, which excludes tests. Consequently, main passed with a
//   type error in `apps/panel/src/ui/timeline-webhook.test.ts` (DESA-389). Checking the script text
//   alone also missed use of `tsc -p tsconfig.build.json`, substitution of `||` for `&&`, and a check
//   prefixed with `echo` (DESA-393). This check resolves the configs used by the root command and
//   verifies coverage of every package's `src/**/*.ts(x)`, including tests.
// revisar em: 2027-05-27
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect } from "vitest";
import { REPO_ROOT, asRecord, exists, expectClean, fixture, listFiles, read } from "./_lib";

const scriptsOf = (root: string, file: string): Record<string, unknown> => asRecord(asRecord(JSON.parse(read(root, file))).scripts);

const TSC = /^tsc(?: -p (\S+))?$/;
const FILTER = /^pnpm --filter \.\/((?:apps|packages)\/[^/\s]+) typecheck$/;

interface Steps {
  configs: string[];
  filtered: string[];
  bad: string[];
}

/**
 * Allow only `tsc -p <tsconfig>` and root commands `pnpm --filter ./<pacote> typecheck` linked with
 * `&&` in `typecheck`. Return other segments as `bad`, including `||`, `;`, `echo`, quoting, and
 * `tsc` with other options, because their coverage cannot be determined.
 */
function parseScript(script: string, allowFilter: boolean): Steps {
  const steps: Steps = { configs: [], filtered: [], bad: [] };
  for (const segment of script.split("&&").map((s) => s.trim())) {
    const tsc = TSC.exec(segment);
    const filter = allowFilter ? FILTER.exec(segment) : null;
    if (tsc) steps.configs.push(tsc[1] ?? "tsconfig.json");
    else if (filter?.[1]) steps.filtered.push(filter[1]);
    else steps.bad.push(segment);
  }
  return steps;
}

/** Arquivos que `tsc -p <config>` confere, relativos a `root`, com `include`, `exclude` e `extends` resolvidos. */
function filesOf(root: string, config: string): Set<string> | string {
  const abs = path.join(root, config);
  if (!exists(root, config)) return `${config} does not exist`;
  const parsed = ts.readConfigFile(abs, ts.sys.readFile);
  if (parsed.error) return `cannot open ${config}: ${ts.flattenDiagnosticMessageText(parsed.error.messageText, " ")}`;
  const content = ts.parseJsonConfigFileContent(parsed.config, ts.sys, path.dirname(abs), undefined, abs);
  return new Set(content.fileNames.map((f) => path.relative(root, f).split(path.sep).join("/")));
}

function check(root: string): string[] {
  const violations: string[] = [];
  const rootSteps = parseScript(String(scriptsOf(root, "package.json").typecheck ?? ""), true);
  for (const segment of rootSteps.bad) {
    violations.push(`root package.json: the segment \`${segment}\` in \`typecheck\` must be \`tsc -p <tsconfig>\` or \`pnpm --filter ./<package> typecheck\`. Chain commands with \`&&\` only, without \`||\`, \`;\`, \`echo\`, or quotes`);
  }

  const covered = new Set<string>();
  const addFiles = (config: string, who: string): void => {
    const files = filesOf(root, config);
    if (typeof files === "string") violations.push(`${who}: ${files}`);
    else for (const f of files) covered.add(f);
  };
  for (const config of rootSteps.configs) addFiles(config, "package.json da raiz");

  const workspaces = [...listFiles(root, "apps", (f) => /^apps\/[^/]+\/package\.json$/.test(f)), ...listFiles(root, "packages", (f) => /^packages\/[^/]+\/package\.json$/.test(f))].map((f) => f.replace(/\/package\.json$/, ""));
  const ownConfig = new Map<string, string[]>();
  for (const dir of rootSteps.filtered) {
    const own = scriptsOf(root, `${dir}/package.json`).typecheck;
    if (typeof own !== "string") {
      violations.push(`${dir}: the root \`typecheck\` calls \`pnpm --filter ./${dir} typecheck\`, but the package has no \`typecheck\` script`);
      continue;
    }
    const steps = parseScript(own, false);
    for (const segment of steps.bad) {
      violations.push(`${dir}: the segment \`${segment}\` in the package \`typecheck\` must be \`tsc -p <tsconfig>\`. Chain commands with \`&&\` only`);
    }
    const configs = steps.configs.map((c) => path.posix.join(dir, c));
    ownConfig.set(dir, configs);
    for (const config of configs) addFiles(config, dir);
  }

  for (const dir of workspaces) {
    const missing = listFiles(root, `${dir}/src`, (f) => /\.tsx?$/.test(f) && !f.endsWith(".d.ts")).filter((f) => !covered.has(f));
    if (missing.length === 0) continue;
    const tests = missing.filter((f) => /\.test\.tsx?$/.test(f));
    const sample = (tests[0] ?? missing[0]) as string;
    const what = tests.length > 0 ? `${missing.length} arquivo(s) de \`src\`, ${tests.length} de teste,` : `${missing.length} arquivo(s) de \`src\``;
    const configs = ownConfig.get(dir);
    const fix = configs
      ? `o \`typecheck\` do pacote usa ${configs.map((c) => `\`${c}\``).join(" e ")}, que deixa esses arquivos de fora: aponte o script para um tsconfig que inclua \`src\` com os testes (o \`tsconfig.build.json\` do painel exclui os testes)`
      : `inclua \`${dir}/src\` no tsconfig.json da raiz, ou acrescente \`&& pnpm --filter ./${dir} typecheck\` ao script \`typecheck\` da raiz, com um \`typecheck\` no pacote`;
    violations.push(`${dir}: ${what} fora do \`pnpm typecheck\` da raiz (ex.: \`${sample}\`); ${fix}`);
  }
  return violations;
}

/** Copy the valid fixture and replace one package.json `typecheck` script. */
function withScript(file: string, typecheck: string): string {
  const root = fixture("every-workspace-is-typechecked");
  const pkg = asRecord(JSON.parse(read(root, file)));
  fs.writeFileSync(path.join(root, file), JSON.stringify({ ...pkg, scripts: { ...asRecord(pkg.scripts), typecheck } }));
  return root;
}

describe("every-workspace-is-typechecked", () => {
  it("type-checks every package and its tests from the root", () => {
    expectClean(check(REPO_ROOT), "Cover every package’s `src/**/*.ts(x)` file, including tests, with a tsconfig checked by the root `pnpm typecheck`. Chain commands with `&&` only.");
  });

  it("accepts the valid fixture", () => {
    expect(check(fixture("every-workspace-is-typechecked"))).toEqual([]);
  });

  it("rejects dashboard type-checking through tsconfig.build.json because it excludes tests (Q8)", () => {
    expect(check(withScript("apps/panel/package.json", "tsc -p tsconfig.build.json"))).toEqual([
      "apps/panel: 1 arquivo(s) de `src`, 1 de teste, fora do `pnpm typecheck` da raiz (ex.: `apps/panel/src/page.test.tsx`); o `typecheck` do pacote usa `apps/panel/tsconfig.build.json`, que deixa esses arquivos de fora: aponte o script para um tsconfig que inclua `src` com os testes (o `tsconfig.build.json` do painel exclui os testes)",
    ]);
  });

  it("rejects || in place of && in the root script (Q9)", () => {
    const violations = check(withScript("package.json", "tsc -p tsconfig.json || pnpm --filter ./apps/panel typecheck"));
    expect(violations[0]).toMatch(/^root package\.json: the segment `tsc -p tsconfig\.json \|\| pnpm --filter \.\/apps\/panel typecheck`/);
    expect(violations.some((v) => v.startsWith("apps/panel: ") && v.includes("`&& pnpm --filter ./apps/panel typecheck`"))).toBe(true);
  });

  it("rejects a dashboard command inside echo (Q7)", () => {
    expect(check(withScript("package.json", "tsc -p tsconfig.json && echo pnpm --filter ./apps/panel typecheck"))).toEqual([
      "root package.json: the segment `echo pnpm --filter ./apps/panel typecheck` in `typecheck` must be `tsc -p <tsconfig>` or `pnpm --filter ./<package> typecheck`. Chain commands with `&&` only, without `||`, `;`, `echo`, or quotes",
      "apps/panel: 2 arquivo(s) de `src`, 1 de teste, fora do `pnpm typecheck` da raiz (ex.: `apps/panel/src/page.test.tsx`); inclua `apps/panel/src` no tsconfig.json da raiz, ou acrescente `&& pnpm --filter ./apps/panel typecheck` ao script `typecheck` da raiz, com um `typecheck` no pacote",
    ]);
  });

  it("rejects unchecked packages and package invocations without typecheck", () => {
    const root = withScript("package.json", "tsc -p tsconfig.json && pnpm --filter ./apps/panel typecheck && pnpm --filter ./apps/orphan typecheck");
    fs.mkdirSync(path.join(root, "apps/orphan/src"));
    fs.writeFileSync(path.join(root, "apps/orphan/src/main.ts"), "export const x = 1;\n");
    expect(check(root)).toEqual([
      "apps/orphan: the root `typecheck` calls `pnpm --filter ./apps/orphan typecheck`, but the package has no `typecheck` script",
      "apps/orphan: 1 arquivo(s) de `src` fora do `pnpm typecheck` da raiz (ex.: `apps/orphan/src/main.ts`); inclua `apps/orphan/src` no tsconfig.json da raiz, ou acrescente `&& pnpm --filter ./apps/orphan typecheck` ao script `typecheck` da raiz, com um `typecheck` no pacote",
    ]);
  });
});
