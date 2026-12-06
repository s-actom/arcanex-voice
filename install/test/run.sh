#!/usr/bin/env bash
# Run installer tests against executable stubs and temporary directories.
# Any failure produces a nonzero exit.
#
#   bash install/test/run.sh            all tests
#   bash install/test/run.sh backup     files with "backup" in their names
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1

echo "bash ${BASH_VERSION}"
case "${BASH_VERSION%%.*}" in
  [0-3]) echo "Warning: Bash is older than version 4. The kit supports this shell, while the VPS uses Bash 5." ;;
esac

files=0; broken=0; passed=0; failed=0; broken_names=""
for test_file in [0-9]*.sh; do
  case "$test_file" in *"${1:-}"*) ;; *) continue ;; esac
  files=$((files + 1))
  output="$("$BASH" "$test_file" 2>&1 </dev/null)"; status=$?
  printf '%s\n' "$output"
  summary="$(printf '%s\n' "$output" | tail -n 1)"
  p="$(printf '%s' "$summary" | sed -n 's/.*: \([0-9]*\) passed, \([0-9]*\) failed$/\1/p')"
  f="$(printf '%s' "$summary" | sed -n 's/.*: \([0-9]*\) passed, \([0-9]*\) failed$/\2/p')"
  passed=$((passed + ${p:-0})); failed=$((failed + ${f:-0}))
  # A test that stops before its summary still counts as a failure.
  if [ "$status" != 0 ] || [ -z "$p" ]; then broken=$((broken + 1)); broken_names="$broken_names $test_file"; fi
done

echo
echo "Summary: $files test files, $passed assertions passed, $failed failed."
if [ "$files" = 0 ]; then echo "No tests found."; exit 1; fi
if [ "$broken" != 0 ]; then echo "Failed files:$broken_names"; exit 1; fi
echo "All tests passed."
