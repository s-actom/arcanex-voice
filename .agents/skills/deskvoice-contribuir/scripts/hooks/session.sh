#!/usr/bin/env bash
# Claude Code and Codex session reminder for contributor checkouts.
# Prints once per day per checkout. Maintainers only see the legacy hook warning.
# Always exits successfully so a reminder cannot interrupt the session.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
git_dir="$(git rev-parse --absolute-git-dir 2>/dev/null || true)"
[ -n "$git_dir" ] || exit 0

marker="$git_dir/deskvoice-session-hint"
today="$(date +%Y-%m-%d)"
[ "$(cat "$marker" 2>/dev/null || true)" = "$today" ] && exit 0

who="$(bash "$here/../who-am-i.sh" --short 2>/dev/null || echo contribuidor)"
echo "$today" > "$marker" 2>/dev/null || true

# Recognize the current copy and the legacy relative path, which tracks the active branch.
arm="bash .agents/skills/deskvoice-contribuir/scripts/arm-hooks.sh"
dest="$(cd "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd)/deskvoice-hooks"
current="$(git config --get core.hooksPath 2>/dev/null || true)"
# Normalize equivalent spellings, including Git Bash paths and trailing slashes.
cur_abs="$( [ -n "$current" ] && cd "$current" 2>/dev/null && pwd || true )"
hooks="not installed ($arm)"
legacy_armed=0
if [ "$current" = "$dest" ] || [ "$cur_abs" = "$dest" ]; then
  hooks="installed"
elif [ "$current" = ".agents/skills/deskvoice-contribuir/scripts/hooks" ]; then
  hooks="installed at the legacy path; reinstall them ($arm)"
  legacy_armed=1
fi

if [ "$who" != "contribuidor" ]; then
  [ "$legacy_armed" = 1 ] && echo "[Arcanex Voice] Git hooks: $hooks."
  exit 0
fi

cat <<TXT
[Arcanex Voice] Contributor checkout. Load deskvoice-contribuir before editing or committing
to run the checks reviewers use. Git hooks: $hooks.
Other skills: deskvoice-doutrina, deskvoice-sistema-vivo, deskvoice-ferramenta, deskvoice-motor-de-voz, deskvoice-instalar, deskvoice-operar, deskvoice-metricas, deskvoice-agente-de-voz.
TXT
exit 0
