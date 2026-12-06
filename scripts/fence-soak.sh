#!/usr/bin/env bash
# Run repository checks repeatedly under load and save each failed run's output.
#
# On November 13, 2026, `pnpm fences` failed twice in a 57-test run without code changes after a heavy
# command in the same shell. The missing logs left the failing check unidentified. A flaky check can
# block an unrelated PR (AGENTS.md antipattern 3). This script records the test, exit code, and
# complete verbose output on the next failure.
#
# Usage: bash scripts/fence-soak.sh [runs] [load-command]
# bash scripts/fence-soak.sh                       # 40 runs under pnpm typecheck
# bash scripts/fence-soak.sh 120                   # more runs for rarer failures
# bash scripts/fence-soak.sh 40 "pnpm build"       # a different load command
#
# Each run uses `pnpm vitest run --project fences --reporter=verbose`, equivalent to the CI repository
# checks with test names printed. It measures the duration and counts worktree changes. A failure saves
# the full output under <output>/falhas/rodada-N.log and host and worktree details under
# rodada-N.ambiente.txt. A concurrent loop runs the load command throughout to reproduce CPU and disk
# contention.
#
# Artifacts stay outside the repository so repository checks do not read a previous failure's log as
# source. Whole-tree checks include `no-conflict-markers`, `partner-address-has-one-spelling`, and
# `docs-point-to-existing-files`.
# <output>/rodada-N.log: per-run output.
# <output>/falhas/rodada-N.log: full output for failing runs, suitable for an issue.
# <output>/falhas/rodada-N.ambiente.txt: host and worktree state for that run.
# <output>/carga.log: concurrent load command output.
# <output>/resumo.txt: runs, failures, timing and environment.
# Default: ${TMPDIR:-/tmp}/fence-soak/<timestamp>. Override it with FENCE_SOAK_OUT=/path/to/artifacts
# bash scripts/fence-soak.sh.
#
# Run this locally to investigate rare failures. Forty rounds take minutes of CPU time. CI runs the
# repository checks once via `pnpm verify`.
#
# Exit 0 when all runs pass, or 1 when any run fails. The logs identify failed tests.
set -u

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RODADAS="${1:-${FENCE_SOAK_ROUNDS:-40}}"
CARGA="${2:-${FENCE_SOAK_LOAD:-pnpm typecheck}}"
CARIMBO="$(date -u +%Y%m%dT%H%M%SZ)"
BASE="${FENCE_SOAK_OUT:-${TMPDIR:-/tmp}/fence-soak}"
SAIDA="$BASE/$CARIMBO"
FALHAS="$SAIDA/falhas"

if [ ! -d "$RAIZ/fences" ]; then
  echo "Error: $RAIZ has no fences/ directory. Run this script from an Arcanex Voice checkout." >&2
  exit 2
fi
if [ ! -d "$RAIZ/node_modules" ]; then
  echo "Error: node_modules is missing. Run 'pnpm install' first." >&2
  exit 2
fi

mkdir -p "$FALHAS"

# Run one load loop from start to finish. `setsid` gives it a new process group. The trap stops the
# group, including child pnpm, tsc, and Node processes, so load does not continue after the script
# exits.
setsid bash -c '
  cd "$1" || exit 0
  while :; do
    bash -c "$2" >>"$3/carga.log" 2>&1
    sleep 1
  done
' _ "$RAIZ" "$CARGA" "$SAIDA" &
CARGA_PID=$!
trap 'kill -TERM -"$CARGA_PID" 2>/dev/null; sleep 1; kill -KILL -"$CARGA_PID" 2>/dev/null' EXIT INT TERM

HEAD_INICIAL=$(git -C "$RAIZ" rev-parse --short HEAD 2>/dev/null || echo "?")
SUJOS_INICIAIS=$(git -C "$RAIZ" status --porcelain 2>/dev/null | wc -l | tr -d ' ')
echo "fence-soak: $RODADAS runs of 'vitest run --project fences' with '$CARGA' running in parallel"
echo "fence-soak: HEAD $HEAD_INICIAL, $SUJOS_INICIAIS changed files. Output in $SAIDA"

FALHOU=0
TEMPOS=""
for i in $(seq 1 "$RODADAS"); do
  LOG="$SAIDA/rodada-$i.log"
  INICIO=$(date +%s%N)
  ( cd "$RAIZ" && pnpm vitest run --project fences --reporter=verbose ) >"$LOG" 2>&1
  RC=$?
  FIM=$(date +%s%N)
  MS=$(( (FIM - INICIO) / 1000000 ))
  TEMPOS="$TEMPOS $MS"
  RESUMO=$(grep -E '^ +Tests +' "$LOG" | tail -1 | sed 's/^ *//')
  SUJOS=$(git -C "$RAIZ" status --porcelain 2>/dev/null | wc -l | tr -d ' ')
  if [ "$RC" -ne 0 ]; then
    FALHOU=$((FALHOU + 1))
    cp "$LOG" "$FALHAS/rodada-$i.log"
    {
      echo "run: $i"
      echo "exit_code: $RC"
      echo "duration_ms: $MS"
      echo "command: pnpm vitest run --project fences --reporter=verbose"
      echo "parallel_load: $CARGA"
      echo "date: $(date -u +%FT%TZ)"
      echo "head: $(git -C "$RAIZ" rev-parse HEAD 2>/dev/null)"
      echo "loadavg: $(cat /proc/loadavg)"
      echo "--- worktree changes (git status --porcelain) ---"
      git -C "$RAIZ" status --porcelain 2>/dev/null | head -40
      echo "--- memory ---"
      free -m
      echo "--- processes using the most CPU ---"
      ps -eo pid,pcpu,pmem,comm --sort=-pcpu | head -8
      echo "--- failed tests (verbose reporter) ---"
      grep -E '^ +(×|FAIL)|AssertionError|Error:' "$LOG" | head -40
    } >"$FALHAS/rodada-$i.ambiente.txt"
    echo "  run $i: FAILED (exit $RC, ${MS} ms). ${RESUMO:-No test summary}. Output in falhas/rodada-$i.log"
    grep -E '^ +(×|FAIL)|ENOENT' "$LOG" | head -5 | sed 's/^/    /'
  else
    echo "  run $i: passed (${MS} ms, $SUJOS changed files) ${RESUMO}"
  fi
done

# Report minimum, median, and maximum run times in milliseconds.
ESTAT=$(printf '%s\n' "$TEMPOS" | tr ' ' '\n' | grep -E '^[0-9]+$' | sort -n | awk '
  { v[NR] = $1 } END {
    if (NR == 0) { print "0 0 0"; exit }
    median = (NR % 2) ? v[(NR + 1) / 2] : int((v[NR / 2] + v[NR / 2 + 1]) / 2)
    print v[1], median, v[NR]
  }')
MIN=$(echo "$ESTAT" | cut -d' ' -f1)
MED=$(echo "$ESTAT" | cut -d' ' -f2)
MAX=$(echo "$ESTAT" | cut -d' ' -f3)

{
  echo "runs: $RODADAS"
  echo "failures: $FALHOU"
  echo "duration_ms: min=$MIN median=$MED max=$MAX"
  echo "parallel_load: $CARGA"
  echo "run_command: pnpm vitest run --project fences --reporter=verbose"
  echo "ci_command: pnpm vitest run --project fences (part of pnpm verify)"
  echo "head: $HEAD_INICIAL"
  echo "initial_changed_files: $SUJOS_INICIAIS"
  echo "cpu: $(nproc) vCPU"
  echo "final_loadavg: $(cat /proc/loadavg)"
  echo "date: $(date -u +%FT%TZ)"
  if [ "$FALHOU" -gt 0 ]; then
    echo "failed_runs: $(ls "$FALHAS"/rodada-*.log 2>/dev/null | tr '\n' ' ')"
    echo "next_step: attach falhas/rodada-N.log and its .ambiente.txt file to the issue. The log names the failing repository check."
  fi
} >"$SAIDA/resumo.txt"

echo "fence-soak: $RODADAS runs, $FALHOU failures. Duration: min ${MIN} ms, median ${MED} ms, max ${MAX} ms"
echo "fence-soak: summary in $SAIDA/resumo.txt"
[ "$FALHOU" -eq 0 ] && exit 0 || exit 1
