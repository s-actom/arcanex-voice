// dono: Gonçalo Ferro
// motivo: Installation support accounts (`users.kind = 'support'`, R8 section 3.6) share the
//   `users` table with team members. A people query that omits `kind = 'member'` may include support
//   accounts in owner counts, assign them work, or send them summaries.
// revisar em: 2027-05-17
import { describe, it, expect } from "vitest";
import { REPO_ROOT, expectClean, fixture, isSource, isTest, listFiles, read } from "./_lib";
import { PEOPLE_QUERIES_ALLOWLIST, type PeopleQueryException } from "./people-queries-allowlist";

// `accounts.ts` creates and reads memberships of any `kind` by design.
const EXEMPT = new Set(["packages/core/src/accounts.ts"]);
// Exclude tests and helpers under a package’s root `test/` or `testing/` folders because they
// create full organizations. `isTest` still reads a production route such as
// `api/v1/whatsapp/test/route.ts` because `test/` is nested there.
const isTestSupport = (file: string): boolean => isTest(file) || /(^|\/)testing\//.test(file);

// Words immediately following `users` that are not table aliases.
const NOT_ALIAS = new Set([
  "where", "on", "using", "order", "group", "limit", "offset", "for", "join", "left", "right", "inner", "full", "cross",
  "natural", "union", "returning", "set", "having", "window", "except", "intersect", "and", "or", "fetch",
]);
const READS_USERS = /\b(?:from|join)\s+(?:public\.)?"?users"?(?![\w.])(?:\s+(?:as\s+)?([a-z_]\w*))?/gi;

/** Read text from single-quoted, double-quoted, and template literals. Ignore comments. */
export function stringLiterals(source: string): string[] {
  const out: string[] = [];
  let i = 0;
  let last = ""; // Last significant character outside a literal, used to distinguish regex literals from division.
  const n = source.length;

  const readQuoted = (quote: string): string => {
    let text = "";
    i++;
    while (i < n && source[i] !== quote) {
      if (source[i] === "\\") {
        // Unescape the quote and slash so the literal matches the SQL the database receives.
        text += /["'\\]/.test(source[i + 1] ?? "") ? source[i + 1] : source.slice(i, i + 2);
        i += 2;
      } else {
        text += source[i++];
      }
    }
    i++;
    return text;
  };

  const readTemplate = (): string => {
    let text = "";
    i++;
    while (i < n && source[i] !== "`") {
      if (source[i] === "\\") {
        text += source.slice(i, i + 2);
        i += 2;
      } else if (source[i] === "$" && source[i + 1] === "{") {
        // Keep interpolated expressions in the text as `${...}` and extract literals within them as
        // well.
        const start = i;
        i += 2;
        scan(1);
        text += source.slice(start, i);
      } else {
        text += source[i++];
      }
    }
    i++;
    return text;
  };

  // Scan code until `depth` braces close, or to the end of the file at depth 0.
  const scan = (depth: number): void => {
    while (i < n) {
      const c = source.charAt(i);
      const next = source.charAt(i + 1);
      if (c === "/" && next === "/") {
        while (i < n && source[i] !== "\n") i++;
      } else if (c === "/" && next === "*") {
        const end = source.indexOf("*/", i + 2);
        i = end === -1 ? n : end + 2;
      } else if (c === "'" || c === '"') {
        out.push(readQuoted(c));
        last = c;
      } else if (c === "`") {
        out.push(readTemplate());
        last = "`";
      } else if (c === "/" && (last === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(last) || /\breturn$/.test(source.slice(Math.max(0, i - 8), i).trimEnd()))) {
        // Skip the regex to its closing slash outside character classes.
        let inClass = false;
        i++;
        while (i < n && (source[i] !== "/" || inClass) && source[i] !== "\n") {
          if (source[i] === "\\") i++;
          else if (source[i] === "[") inClass = true;
          else if (source[i] === "]") inClass = false;
          i++;
        }
        i++;
        last = "/";
      } else {
        if (c === "{" && depth > 0) depth++;
        if (c === "}" && depth > 0 && --depth === 0) {
          i++;
          return;
        }
        if (!/\s/.test(c)) last = c;
        i++;
      }
    }
  };

  scan(0);
  return out;
}

/**
 * Return `users` aliases in the literal that lack `kind = 'member'`. Use `null` for an unaliased
 * table.
 */
export function unfilteredReads(sql: string): Array<string | null> {
  const missing: Array<string | null> = [];
  for (const match of sql.matchAll(READS_USERS)) {
    const word = match[1]?.toLowerCase();
    const alias = word && !NOT_ALIAS.has(word) ? word : null;
    const bare = /(?<![\w.])kind\s*=\s*'member'/i.test(sql);
    const qualified = alias !== null && new RegExp(`\\b${alias}\\.kind\\s*=\\s*'member'`, "i").test(sql);
    if (!bare && !qualified) missing.push(alias);
  }
  return missing;
}

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim();

function check(root: string, allowlist: PeopleQueryException[]): string[] {
  const violations: string[] = [];
  const used = new Set<PeopleQueryException>();
  const files = [...listFiles(root, "packages", isSource), ...listFiles(root, "apps", isSource)].filter(
    (file) => !EXEMPT.has(file) && !isTestSupport(file),
  );
  for (const file of files) {
    for (const literal of stringLiterals(read(root, file))) {
      if (unfilteredReads(literal).length === 0) continue;
      const sql = normalize(literal);
      const allowed = allowlist.filter((entry) => entry.file === file && sql.includes(normalize(entry.query)));
      if (allowed.length === 0) violations.push(`${file}: reads \`users\` without \`kind = 'member'\`: ${sql.slice(0, 120)}`);
      for (const entry of allowed) used.add(entry);
    }
  }
  for (const entry of allowlist) {
    if (!used.has(entry)) violations.push(`${entry.file}: the exception "${entry.query}" no longer matches an unfiltered query. Remove the entry.`);
    if (entry.reason.trim().length < 15) violations.push(`${entry.file}: the reason for exception "${entry.query}" is too short`);
  }
  return violations.sort();
}

describe("people-queries-filter-kind", () => {
  it("requires each users query to filter for members or have a documented exception", () => {
    expectClean(
      check(REPO_ROOT, PEOPLE_QUERIES_ALLOWLIST),
      "Queries that select, count, list, or notify organization members must filter `kind = 'member'` in the same query. Never use installation support memberships (`kind = 'support'`) as recipients, assignees, or owners. If a query only displays the name of someone who already acted or reads the current session, document the exception and its reason in fences/people-queries-allowlist.ts and in the PR.",
    );
  });

  it("rejects missing filters, stale exceptions, and short reasons, and accepts a filtered query", () => {
    const root = fixture("people-queries-filter-kind");
    const listed: PeopleQueryException = { file: "apps/panel/src/server/names.ts", query: "select u.name from users u where u.id = $1", reason: "shows the name of the person who acted" };
    expect(check(root, [listed])).toEqual([
      "apps/panel/src/app/api/v1/leak/route.ts: reads `users` without `kind = 'member'`: select c.id from users c join users m on m.organization_id = c.organization_id where m.kind = 'member'",
      "apps/panel/src/app/api/v1/leak/route.ts: reads `users` without `kind = 'member'`: select id from users where disabled_at is null",
      "apps/panel/src/app/api/v1/leak/route.ts: reads `users` without `kind = 'member'`: select name from users where id in (select actor_id from call_events where kind = 'follow_up_created')",
      "apps/panel/src/app/api/v1/whatsapp/test/route.ts: reads `users` without `kind = 'member'`: select whatsapp_e164 from users where role = 'owner'",
      "apps/panel/src/server/names.ts: reads `users` without `kind = 'member'`: select whatsapp_e164 from users where organization_id = $1",
      "packages/tools/src/leak.ts: reads `users` without `kind = 'member'`: select whatsapp_e164 from users where organization_id = $1",
    ]);
    expect(check(root, [{ ...listed, reason: "nome" }, { file: "apps/voice/src/gone.ts", query: "from users", reason: "file that no longer exists" }])).toEqual([
      "apps/panel/src/app/api/v1/leak/route.ts: reads `users` without `kind = 'member'`: select c.id from users c join users m on m.organization_id = c.organization_id where m.kind = 'member'",
      "apps/panel/src/app/api/v1/leak/route.ts: reads `users` without `kind = 'member'`: select id from users where disabled_at is null",
      "apps/panel/src/app/api/v1/leak/route.ts: reads `users` without `kind = 'member'`: select name from users where id in (select actor_id from call_events where kind = 'follow_up_created')",
      "apps/panel/src/app/api/v1/whatsapp/test/route.ts: reads `users` without `kind = 'member'`: select whatsapp_e164 from users where role = 'owner'",
      "apps/panel/src/server/names.ts: reads `users` without `kind = 'member'`: select whatsapp_e164 from users where organization_id = $1",
      "apps/panel/src/server/names.ts: the reason for exception \"select u.name from users u where u.id = $1\" is too short",
      "apps/voice/src/gone.ts: the exception \"from users\" no longer matches an unfiltered query. Remove the entry.",
      "packages/tools/src/leak.ts: reads `users` without `kind = 'member'`: select whatsapp_e164 from users where organization_id = $1",
    ]);
  });

  it("finds quoted and interpolated multiline strings while ignoring comments and regex literals", () => {
    const source = [
      "// select id from users",
      "/* from users */",
      "const re = /'/g;",
      "const a = 'select 1 from users where id = $1';",
      'const b = "it\\"s from users";',
      "const c = `select ${cols} from",
      "   users u where u.kind = 'member' and ${`inner from users`}`;",
    ].join("\n");
    expect(stringLiterals(source)).toEqual([
      "select 1 from users where id = $1",
      'it"s from users',
      "inner from users",
      "select ${cols} from\n   users u where u.kind = 'member' and ${`inner from users`}",
    ]);
    expect(unfilteredReads("select id from users u where u.kind = 'member'")).toEqual([]);
    expect(unfilteredReads("select id from users where kind = 'member'")).toEqual([]);
    expect(unfilteredReads("select id from users u where x.kind = 'member'")).toEqual(["u"]);
    expect(unfilteredReads("select id from users where role = 'owner'")).toEqual([null]);
    expect(unfilteredReads("select id from users_view")).toEqual([]);
  });
});
