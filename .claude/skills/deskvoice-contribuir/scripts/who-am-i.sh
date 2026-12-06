#!/usr/bin/env bash
# Report whether the current GitHub CLI account can write to Arcanex Voice.
# The role tokens `mantenedor` and `contribuidor` are consumed by existing callers.
# Pass --short for the role token only. The command always exits zero and never asks for sign-in.
set -uo pipefail

UPSTREAM="s-actom/arcanex-voice"
short=false
[ "${1:-}" = "--short" ] && short=true

answer() { # $1 is the role token, $2 is the explanation.
  if [ "$short" = true ]; then echo "$1"; else echo "$1: $2"; fi
  exit 0
}

root="$(git rev-parse --show-toplevel 2>/dev/null || true)"
[ -n "$root" ] || answer contribuidor "not in a Git checkout"

origin="$(git -C "$root" remote get-url origin 2>/dev/null || true)"
shopt -s nocasematch
case "$origin" in
  "") remote="no origin remote configured" ;;
  *github.com[:/]"$UPSTREAM"|*github.com[:/]"$UPSTREAM".git) remote="origin points to the upstream repository" ;;
  *) remote="origin points to a fork or copy ($origin)" ;;
esac
shopt -u nocasematch

if command -v gh >/dev/null 2>&1; then
  # When GitHub permissions cannot be checked, report contributor status.
  can_push="$(GH_PROMPT_DISABLED=1 gh api "repos/$UPSTREAM" --jq '.permissions.push' 2>/dev/null || true)"
  if [ "$can_push" = "true" ]; then
    answer mantenedor "the GitHub CLI account has write access to $UPSTREAM; $remote"
  fi
  answer contribuidor "the GitHub CLI account has no confirmed write access to $UPSTREAM; $remote"
fi
answer contribuidor "GitHub CLI is not installed; write access could not be checked; $remote"
