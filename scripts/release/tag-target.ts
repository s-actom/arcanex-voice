/**
 * Identify the main commit that introduced the latest changelog version.
 * Only a same-repository release PR that consumed fragments can create the tag.
 * First-parent history selects the same commit for merges, squashes, rebases, and reruns.
 */
import { execFileSync } from "node:child_process";
import { latestVersion } from "./assemble";

export interface ReleaseHistory {
  /** Latest changelog version at the commit, or null. */
  versionAt(commit: string): string | null;
  /** First-parent changelog commits from newest to oldest starting at head. */
  changelogCommits(head: string): string[];
  /** First parent, or null for a root commit. */
  firstParent(commit: string): string | null;
  /** Number of release fragments removed relative to the first parent. */
  deletedFragments(commit: string): number;
  tagExists(version: string): boolean;
  /** Head branches of same-repository pull requests associated with the commit. */
  pullRequestBranches(commit: string): string[];
}

export type TagDecision =
  /** A notice appears in the run summary as well as the log. */
  | { action: "skip"; reason: string; notice?: true }
  | { action: "tag"; version: string; commit: string }
  | { action: "refuse"; reason: string };

/** First-parent main commit that introduced the version. */
function commitThatIntroduced(history: ReleaseHistory, head: string, version: string): string | null {
  for (const commit of history.changelogCommits(head)) {
    const parent = history.firstParent(commit);
    if ((parent === null ? null : history.versionAt(parent)) !== version) return commit;
  }
  return null;
}

export function decideTag(history: ReleaseHistory, head: string): TagDecision {
  const version = history.versionAt(head);
  if (version === null) return { action: "skip", reason: "CHANGELOG.md has no version to tag." };
  if (history.tagExists(version)) return { action: "skip", reason: `Tag v${version} already exists.` };

  const commit = commitThatIntroduced(history, head, version);
  if (commit === null) return { action: "refuse", reason: `CHANGELOG.md lists ${version}, but no commit on main introduced it. Check whether the clone has shallow history.` };

  const removed = history.deletedFragments(commit);
  if (removed === 0) {
    return { action: "skip", reason: `CHANGELOG.md lists untagged version ${version}, but the commit that added it (${commit}) did not consume any release fragments.`, notice: true };
  }
  const branches = history.pullRequestBranches(commit);
  if (!branches.includes(`release/${version}`)) {
    return {
      action: "refuse",
      reason: `Commit ${commit} removed ${removed} fragment(s) and introduced ${version}, but did not come from a release/${version} PR in this repository (head branches: ${branches.join(" ") || "none"}). To release, revert commit ${commit} to restore the fragments and remove the changelog version, then run the release workflow.`,
    };
  }
  return { action: "tag", version, commit };
}

/** Read history from a checkout. CI supplies the pull request branches through the GitHub API. */
export function gitHistory(root: string, pullRequestBranches: (commit: string) => string[]): ReleaseHistory {
  const git = (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  /** Resolve the ref or return null if it is missing. */
  const resolve = (ref: string): string | null => {
    try {
      return execFileSync("git", ["-C", root, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  const firstParent = (commit: string): string | null => resolve(`${commit}^1`);
  return {
    versionAt: (commit) => (resolve(`${commit}:CHANGELOG.md`) === null ? null : latestVersion(git("show", `${commit}:CHANGELOG.md`))),
    changelogCommits: (head) => git("log", "--first-parent", "--format=%H", head, "--", "CHANGELOG.md").split("\n").filter(Boolean),
    firstParent,
    deletedFragments: (commit) => {
      const parent = firstParent(commit);
      if (parent === null) return 0;
      return git("diff", "--diff-filter=D", "--name-only", parent, commit, "--", ".changes/")
        .split("\n")
        .filter((file) => file.endsWith(".md") && file !== ".changes/README.md").length;
    },
    tagExists: (version) => resolve(`refs/tags/v${version}`) !== null,
    pullRequestBranches,
  };
}
