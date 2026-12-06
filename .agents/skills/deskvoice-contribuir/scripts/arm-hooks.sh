#!/usr/bin/env bash
# Install contributor Git hooks once per clone.
#
# pre-commit: blocks recognized secret formats, .env files, and invalid or duplicate migration
# timestamps. Warns about commits with a machine email address (root@…, @vps…, @localhost).
# pre-push: blocks pushes to main and warns when the branch is behind.
#
# Git hooks are configured per checkout, so contributors need to install them locally.
#
# The script copies hooks from main (`upstream/main` when available, otherwise `origin/main`, as in
# preflight.sh) into the common Git directory (`<.git>/deskvoice-hooks`). `core.hooksPath` uses that
# absolute path. Every branch and worktree shares the same installed copy. When main changes the hooks,
# run `git fetch` and rerun this script.
#
# Uso: bash .agents/skills/deskvoice-contribuir/scripts/arm-hooks.sh [--disarm]
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"
src=".agents/skills/deskvoice-contribuir/scripts/hooks"
# Older versions of this script used a relative hooks path. Recognize it too.
legacy="$src"
dest="$(cd "$(git rev-parse --git-common-dir)" && pwd)/deskvoice-hooks"
current="$(git config --get core.hooksPath || true)"
# The same path may use a different spelling, such as `C:/...` versus `/c/...` in Git Bash or a
# trailing slash. Check the form returned by `cd` and `pwd` too. If the directory is missing, use only
# the literal path.
cur_abs="$( [ -n "$current" ] && cd "$current" 2>/dev/null && pwd || true )"
ours() { [ "$current" = "$legacy" ] || [ "$current" = "$dest" ] || [ "$cur_abs" = "$dest" ]; }

if [ "${1:-}" = "--disarm" ]; then
  if ours; then
    git config --unset core.hooksPath
    rm -rf "$dest"
    echo "ok: contributor hooks disabled."
  else
    echo "nothing to do. core.hooksPath=${current:-<empty>} does not point to the contributor hooks."
  fi
  exit 0
fi

if [ -n "$current" ] && ! ours; then
  echo "core.hooksPath already points to '$current'. This checkout's hooks were left in place." >&2
  echo "To replace them, run git config --unset core.hooksPath and rerun this script" >&2
  exit 2
fi

if git rev-parse -q --verify upstream/main >/dev/null 2>&1; then main_ref=upstream/main; else main_ref=origin/main; fi
# The pre-commit hook calls `$(dirname "$0")/warn-identity.sh`, so copy both. The assistant session
# hook session.sh stays in place.
hooks="pre-commit pre-push warn-identity.sh"
for hook in $hooks; do
  if ! git cat-file -e "$main_ref:$src/$hook" 2>/dev/null; then
    echo "could not install hooks. $src/$hook is missing from $main_ref in this checkout." >&2
    echo "The script copies hooks from main. Run git fetch ${main_ref%%/*} and rerun this script." >&2
    exit 3
  fi
done
mkdir -p "$dest"
for hook in $hooks; do
  git show "$main_ref:$src/$hook" > "$dest/$hook"
  chmod +x "$dest/$hook"
done
git config core.hooksPath "$dest"
echo "ok: core.hooksPath=$dest (hooks copied from $main_ref)"
echo "  pre-commit: blocks secrets, .env, and invalid migration names or timestamps. Warns about machine email addresses"
echo "  pre-push:   blocks direct pushes to main. Warns about branches behind main"
echo "The installed copy applies to all branches. When hooks change on main, run"
echo "git fetch ${main_ref%%/*} and rerun this script from any branch."
echo "To disable: bash .agents/skills/deskvoice-contribuir/scripts/arm-hooks.sh --disarm"
