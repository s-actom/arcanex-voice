#!/usr/bin/env bash
# Create or update the default branch ruleset. Run after publishing the repository.
# The GitHub CLI must be authenticated as a repository administrator.
#
#   bash scripts/github/apply-ruleset.sh --dry-run   print the personal-owner JSON without calling GitHub
#   bash scripts/github/apply-ruleset.sh             apply to s-actom/arcanex-voice
#   bash scripts/github/apply-ruleset.sh --repo owner/repo
#   bash scripts/github/apply-ruleset.sh --repo org/repo --organization --dry-run
#
# Both variants require pull requests, an approving review, CODEOWNER review on managed
# paths, and the ready check. They prohibit force pushes and branch deletion.
# The personal-owner variant requires branches to be up to date before merging.
# The organization variant retains the merge queue and the organization administrator's
# pull-request-only bypass. Select it only for an explicitly named organization-owned repo.
set -euo pipefail

repo="s-actom/arcanex-voice"
dry_run=false
organization=false
explicit_repo=false
name="main"

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=true ;;
    --organization) organization=true ;;
    --repo)
      repo="${2:?--repo requires owner/repository}"
      explicit_repo=true
      shift
      ;;
    *)
      echo "Usage: $0 [--dry-run] [--repo owner/repository [--organization]]" >&2
      exit 2
      ;;
  esac
  shift
done

strict=true
bypass=""
merge_queue=""
if [ "$organization" = true ]; then
  [ "$explicit_repo" = true ] || { echo "--organization requires an explicit --repo." >&2; exit 2; }
  strict=false
  bypass='"bypass_actors": [
    { "actor_id": 1, "actor_type": "OrganizationAdmin", "bypass_mode": "pull_request" }
  ],'
  merge_queue=',{
      "type": "merge_queue",
      "parameters": {
        "merge_method": "SQUASH",
        "grouping_strategy": "ALLGREEN",
        "max_entries_to_build": 5,
        "min_entries_to_merge": 1,
        "max_entries_to_merge": 5,
        "min_entries_to_merge_wait_minutes": 1,
        "check_response_timeout_minutes": 60
      }
    }'
fi

payload="$(cat <<JSON
{
  "name": "${name}",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  ${bypass}
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 1,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": true,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": ${strict},
        "required_status_checks": [{ "context": "ready" }]
      }
    }${merge_queue}
  ]
}
JSON
)"

if [ "${dry_run}" = true ]; then
  printf '%s\n' "${payload}"
  exit 0
fi

command -v gh >/dev/null 2>&1 || { echo "This script requires the GitHub CLI (https://cli.github.com)." >&2; exit 1; }

# Update the existing ruleset if present.
existing="$(gh api "repos/${repo}/rulesets" --jq ".[] | select(.name == \"${name}\") | .id" | head -n 1)"
if [ -n "${existing}" ]; then
  printf '%s' "${payload}" | gh api --method PUT "repos/${repo}/rulesets/${existing}" --input - --jq '"Ruleset updated: \(.name) (id \(.id), \(.enforcement))"'
else
  printf '%s' "${payload}" | gh api --method POST "repos/${repo}/rulesets" --input - --jq '"Ruleset created: \(.name) (id \(.id), \(.enforcement))"'
fi
echo "Review at https://github.com/${repo}/settings/rules"
