/**
 * Calculate the version from the change impact. Operator action is a separate release
 * note field. A major bump requires an explicit --major request.
 */
import type { Fragment, Impact } from "./fragment";

export type Bump = "patch" | "minor" | "major";

/** Release bump by change impact. */
export const BUMP_BY_IMPACT = {
  nothing_changes: "patch",
  new_capability: "minor",
  operator_action: "minor",
} as const satisfies Record<Impact, Bump>;

export function computeBump(impacts: readonly Impact[], majorRequested = false): Bump {
  // A release requires at least one change fragment.
  if (impacts.length === 0) throw new Error("no fragments in `.changes/` to cut a release");
  if (majorRequested) return "major";
  return impacts.some((impact) => BUMP_BY_IMPACT[impact] === "minor") ? "minor" : "patch";
}

export function nextVersion(current: string, bump: Bump): string {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(current.trim());
  if (!match) throw new Error(`base version does not match X.Y.Z: \`${current}\``);
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function requiresOperatorAction(fragments: readonly Fragment[]): boolean {
  return fragments.some((fragment) => fragment.impact === "operator_action");
}
