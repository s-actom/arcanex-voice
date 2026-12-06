#!/usr/bin/env bash
# Check the proposed PR against the rules that review and CI will apply.
#
# This read-only script always exits with 0. It reports the result and the command you can use to
# confirm it.
#
# Usage: bash .agents/skills/deskvoice-contribuir/scripts/preflight.sh
# Run `git fetch upstream` in a fork or `git fetch origin` in a direct clone to update the local copy
# of the project repository's main branch before comparing.
set -uo pipefail

root="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [ -z "$root" ]; then
  echo "NOT MEASURED: run this command from an Arcanex Voice checkout."
  exit 0
fi
cd "$root" || exit 0

ok()   { printf '  ok      %s\n' "$1"; }
warn() { printf '  WARNING %s\n' "$1"; }
info() { printf '  -       %s\n' "$1"; }
cmd()  { printf '          $ %s\n' "$1"; }

echo "Arcanex Voice preflight report (read-only)"
echo

# In a fork, the contributor's `origin/main` may be behind. Use `upstream/main` when available. A
# direct clone uses `origin/main`.
if git rev-parse -q --verify upstream/main >/dev/null 2>&1; then main_ref=upstream/main; else main_ref=origin/main; fi
if ! git rev-parse -q --verify "$main_ref" >/dev/null 2>&1; then
  echo "NOT MEASURED: missing $main_ref in this checkout. Run: git fetch ${main_ref%%/*}"
  exit 0
fi
base="$(git merge-base "$main_ref" HEAD 2>/dev/null || true)"
if [ -z "$base" ]; then
  echo "NOT MEASURED: this branch has no common ancestor with $main_ref."
  exit 0
fi
# The proposed PR includes branch commits and current uncommitted changes.
changed="$(git diff --name-only "$base" -- ; git ls-files --others --exclude-standard)"
changed="$(printf '%s\n' "$changed" | sort -u | sed '/^$/d')"
added_lines() { git diff "$base" -U0 -- "$@" | grep -E '^\+[^+]' || true; }

echo "1. Branch"
branch="$(git branch --show-current)"
behind="$(git rev-list --count "$base..$main_ref")"
ahead="$(git rev-list --count "$base..HEAD")"
case "$branch" in
  main | master) warn "current branch is '$branch'. Create a named branch for the PR: git switch -c fix/describe-the-fix" ;;
  *) ok "branch '$branch' has $ahead commit(s) of its own" ;;
esac
if [ "$behind" -gt 0 ]; then
  warn "$behind commit(s) behind $main_ref. Merge the latest main: git merge $main_ref (avoid reset --hard and push --force)"
  overlap="$(comm -12 <(git diff --name-only "$base" $main_ref | sort) <(printf '%s\n' "$changed"))"
  [ -n "$overlap" ] && warn "files also changed on main may conflict: $(echo "$overlap" | tr '\n' ' ')"
else
  ok "up to date with $main_ref"
fi
cmd "git rev-list --count \$(git merge-base ${main_ref} HEAD)..${main_ref}"
echo

echo "2. Secrets in the diff"
env_files="$(printf '%s\n' "$changed" | grep -E '(^|/)\.env(\.|$)' | grep -v '\.env\.example$' || true)"
# The basic scan covers branch commits and current uncommitted changes.
secrets="$(added_lines . ':(exclude)fences/__fixtures__' | grep -Ec -e '-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|sk-[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|xox[baprs]-[A-Za-z0-9-]{20,}' || true)"
if [ "${secrets:-0}" -gt 0 ]; then warn "$secrets new line(s) match a secret format. Revoke any real key before proceeding"; else ok "the basic scan found no known secret formats in added lines"; fi
# CI uses Gitleaks to scan committed changes.
if command -v gitleaks >/dev/null 2>&1; then
  if gitleaks git --no-banner --redact --log-opts="$base..HEAD" . >/dev/null 2>&1; then ok "Gitleaks found no secrets in branch commits"; else warn "Gitleaks found a match in branch commits: the CI secrets job will fail. Run the command below for details"; fi
  cmd "gitleaks git --redact --log-opts=\"\$(git merge-base ${main_ref} HEAD)..HEAD\" ."
else
  info "Gitleaks is unavailable locally. CI runs the full scan on commits"
fi
[ -n "$env_files" ] && warn "environment file in the diff: $(echo "$env_files" | tr '\n' ' ')"
echo

echo "3. console.log"
logs="$(added_lines '*.ts' '*.tsx' ':(exclude)fences/__fixtures__' | grep -Ec 'console\.(log|debug|info)\(' || true)"
if [ "${logs:-0}" -gt 0 ]; then warn "$logs new line(s) use console.*: lint will fail. Use recordEvent for call activity and process.stdout.write for CLI output"; else ok "no new console.* calls"; fi
cmd "pnpm lint"
echo

echo "4. New environment variables"
envs="$(added_lines 'packages/*' 'apps/*' | grep -oE '\benv(\?\.|\.|\[["'"'"'])[A-Z][A-Z0-9_]+' | grep -oE '[A-Z][A-Z0-9_]+$' | sort -u || true)"
new_envs=""
for name in $envs; do
  grep -Eq "^\s+${name}:" fences/env-allowlist.ts 2>/dev/null || new_envs="$new_envs $name"
done
if [ -n "$new_envs" ]; then
  warn "variable(s) missing from fences/env-allowlist.ts:$new_envs"
  info "Put operator settings in settings and expose them in the panel"
else
  ok "no new environment variables"
fi
cmd "pnpm vitest run --project fences fences/env-vars-have-defaults.test.ts"
echo

echo "5. Migration"
migrations="$(printf '%s\n' "$changed" | grep -E '^db/migrations/' || true)"
if [ -z "$migrations" ]; then
  info "the diff leaves db/migrations unchanged"
else
  for file in $migrations; do
    if git cat-file -e "$main_ref:$file" 2>/dev/null; then
      warn "$file is already published on main. Keep the published migration and add a forward migration"
    elif ! echo "$file" | grep -Eq '^db/migrations/[0-9]{8}T[0-9]{6}_[a-z0-9]+(_[a-z0-9]+)*\.sql$'; then
      warn "$file does not match YYYYMMDDTHHMMSS_slug.sql"
    elif git ls-tree -r --name-only $main_ref -- db/migrations/ | grep -q "/$(basename "$file" | cut -d_ -f1)_"; then
      warn "$file uses a timestamp already on main. Generate a new one with date -u +%Y%m%dT%H%M%S"
    else
      ok "$file (name and timestamp are available on main. Maintainers handle collisions with open PRs)"
    fi
  done
  info "new tables require organization_id. Run pnpm test:db with Docker"
fi
cmd "pnpm fences && pnpm test:db"
echo

echo "6. Release notes"
if printf '%s\n' "$changed" | grep -qx 'CHANGELOG.md'; then
  warn "CHANGELOG.md is generated from release fragments. Revert the manual edit and write a fragment in .changes/"
else
  ok "CHANGELOG.md is unchanged"
fi
fragments="$(printf '%s\n' "$changed" | grep -E '^\.changes/.+\.md$' | grep -v 'README.md' || true)"
if [ -n "$fragments" ]; then
  ok "fragment found: $(echo "$fragments" | tr '\n' ' ')"
elif printf '%s\n' "$changed" | grep -Eq '^(packages|apps|db|install|deploy)/'; then
  warn "the diff changes the product and has no fragment in .changes/. Add one for operator-visible changes and see .changes/README.md for the format. Maintainers can add it if you are unsure"
else
  info "the diff leaves the product unchanged and needs no fragment"
fi
cmd "pnpm release:check"
echo

echo "7. Skills"
if printf '%s\n' "$changed" | grep -q '^\.claude/skills/' && ! printf '%s\n' "$changed" | grep -q '^\.agents/skills/'; then
  warn ".claude/skills is generated. Edit .agents/skills and run pnpm skills:sync"
elif printf '%s\n' "$changed" | grep -q '^\.agents/skills/'; then
  info "skill changed. Run pnpm skills:sync before committing"
else
  info "the diff leaves skills unchanged"
fi
echo

echo "Run pnpm verify, plus pnpm test:db for database changes"
exit 0
