// dono: Gonçalo Ferro
// motivo: An installation support session (`users.kind = 'support'`, R8 section 3.6) enters
//   the organization as `admin`. An unclassified write route would inherit admin capability and
//   could create an invitation, link, or credential that outlives the session.
// revisar em: 2027-05-17
import { describe, expect, it } from "vitest";
import { REPO_ROOT, expectClean, fixture, listFiles, read } from "./_lib";
import { SUPPORT_SESSION_ROUTES, type SupportSessionRoute } from "./support-session-routes";

const API = "apps/panel/src/app/api/v1/";
const WRITE_EXPORT = /^export\s+(?:const|async\s+function|function)\s+(POST|PUT|PATCH|DELETE)\b/gm;
const REEXPORT = /^export\s*\{([^}]*)\}/gm;
const SUPPORT_FALSE = /\bsupport\s*:\s*false\b/;
const MIN_REASON = 15;

/**
 * Remove comments because `// support: false` does not enforce the rule. Preserve URLs such as
 * `https://`.
 */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

interface WriteMethod {
  route: string;
  method: string;
  /** Read the method’s portion of the file from its `export` to the next `export`. */
  code: string;
}

/** Find every exported write method in a panel `route.ts` and the code that defines it. */
export function writeMethods(root: string): WriteMethod[] {
  const out: WriteMethod[] = [];
  for (const file of listFiles(root, API.slice(0, -1), (f) => f.endsWith("/route.ts"))) {
    const route = file.slice(API.length, -"/route.ts".length);
    const source = withoutComments(read(root, file));
    const starts = [...source.matchAll(/^export\b/gm)].map((m) => m.index);
    for (const match of source.matchAll(WRITE_EXPORT)) {
      const end = starts.find((start) => start > match.index) ?? source.length;
      out.push({ route, method: match[1] ?? "", code: source.slice(match.index, end) });
    }
    // With `export { POST } from "..."`, the method exists but its definition is in another file.
    for (const match of source.matchAll(REEXPORT)) {
      for (const name of (match[1] ?? "").split(",").map((part) => part.trim().split(/\s+as\s+/).pop() ?? "")) {
        if (/^(POST|PUT|PATCH|DELETE)$/.test(name)) out.push({ route, method: name, code: "" });
      }
    }
  }
  return out;
}

export function check(root: string, table: SupportSessionRoute[]): string[] {
  const violations: string[] = [];
  const key = (route: string, method: string): string => `${method} ${route}`;
  const rows = new Map<string, SupportSessionRoute>();
  for (const row of table) {
    const id = key(row.route, row.method);
    if (rows.has(id)) violations.push(`${id}: appears twice in the route table`);
    rows.set(id, row);
    if (row.reason.trim().length < MIN_REASON) violations.push(`${id}: the route entry has no sufficient reason`);
    if (row.rule === "allow" && /^team(\/|$)/.test(row.route)) violations.push(`${id}: every team/** route must use \`forbid\``);
  }
  const seen = new Set<string>();
  for (const { route, method, code } of writeMethods(root)) {
    const id = key(route, method);
    seen.add(id);
    const row = rows.get(id);
    const refuses = SUPPORT_FALSE.test(code);
    if (!row) violations.push(`${id}: write route missing from fences/support-session-routes.ts`);
    else if (row.rule === "forbid" && !refuses) violations.push(`${id}: the route uses \`forbid\` but the method omits \`support: false\``);
    else if (row.rule === "allow" && refuses) violations.push(`${id}: the route uses \`allow\` but the method sets \`support: false\``);
  }
  for (const id of rows.keys()) if (!seen.has(id)) violations.push(`${id}: route entry references a missing route`);
  return violations.sort();
}

describe("support-session-routes-are-classified", () => {
  it("classifies each dashboard write route and denies support sessions for forbidden routes", () => {
    expectClean(
      check(REPO_ROOT, SUPPORT_SESSION_ROUTES),
      "Add every panel POST, PUT, PATCH, and DELETE route to fences/support-session-routes.ts with its `forbid` or `allow` rule and a reason. Use `forbid` for credentials, invitations, or access that persist after the support session, for changes to the team or account, or when unsure. Pass `support: false` to `handle`, `handlePublic`, `handleInstallation`, or `requireRole` and note the classification in the PR.",
    );
  });

  it("includes the denials required by the design", () => {
    const forbidden = new Set(SUPPORT_SESSION_ROUTES.filter((row) => row.rule === "forbid").map((row) => `${row.method} ${row.route}`));
    for (const id of [
      "POST team/invites",
      "DELETE team/invites/[id]",
      "PATCH team/users/[id]",
      "DELETE team/users/[id]",
      "POST invites/[token]/accept",
      "POST installation/organizations/[id]/invite",
      "POST auth/password",
      "PATCH auth/me",
      "POST calls/[id]/share",
    ]) {
      expect(forbidden, id).toContain(id);
    }
  });

  it("rejects unlisted routes, unenforced denials, allow rules under team, empty reasons, and unused entries", () => {
    const root = fixture("support-session-routes-are-classified");
    const table: SupportSessionRoute[] = [
      { route: "team/invites", method: "POST", rule: "forbid", reason: "the invitation outlasts the support session" },
      { route: "team/members", method: "POST", rule: "allow", reason: "rota da equipe classificada como permitida" },
      { route: "calls/[id]/share", method: "POST", rule: "forbid", reason: "the public link outlasts the support session" },
      { route: "calls/[id]/share", method: "DELETE", rule: "allow", reason: "revokes the link without granting access" },
      { route: "auth/me", method: "PATCH", rule: "allow", reason: "x" },
      { route: "auth/me", method: "PATCH", rule: "allow", reason: "the same line appears twice in the table" },
      { route: "gone", method: "PUT", rule: "allow", reason: "route file is missing" },
    ];
    expect(check(root, table)).toEqual([
      "DELETE reexported: write route missing from fences/support-session-routes.ts",
      "PATCH auth/me: appears twice in the route table",
      "PATCH auth/me: the route entry has no sufficient reason",
      "PATCH auth/me: the route uses `allow` but the method sets `support: false`",
      "POST calls/[id]/share: the route uses `forbid` but the method omits `support: false`",
      "POST team/members: every team/** route must use `forbid`",
      "PUT brand-new: write route missing from fences/support-session-routes.ts",
      "PUT gone: route entry references a missing route",
    ]);
  });
});
