#!/usr/bin/env bash
# Quality gate. Runs every step, prints a results table, fails if any step fails.
#   scripts/verify.sh                 run everything
#   scripts/verify.sh --fingerprint   print a hash of the files the gate covers, and exit
# Logs go to .verify/logs/. A pass is recorded in .verify/pass for the Stop hook.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
SEMGREP=${SEMGREP_BIN:-semgrep}
OUT=.verify
results='' failed=0

# Contents and names of every tracked or untracked file that isn't ignored. Markdown is left out:
# it can't change what the gate checks.
fingerprint() {
  git ls-files -z --cached --others --exclude-standard | sort -zu |
    while IFS= read -r -d '' file; do
      case "$file" in *.md) continue ;; esac
      [ -f "$file" ] || continue
      if [ -x "$file" ]; then printf 'x '; fi
      printf '%s %s\n' "$(git hash-object --no-filters -- "$file")" "$file"
    done | shasum -a 256 | cut -d ' ' -f 1
}

case "${1:-}" in
  "") ;;
  --fingerprint) fingerprint; exit ;;
  *) echo "Usage: scripts/verify.sh [--fingerprint]" >&2; exit 2 ;;
esac

git rev-parse --git-dir >/dev/null || exit 1
rm -rf "$OUT/logs"
mkdir -p "$OUT/logs"
before=$(fingerprint)
rm -f "$OUT/pass"

# Steps don't depend on each other, so they run at the same time. Each writes only its own log.
names=() pids=()
TIMEFORMAT='took %Rs'
step() {
  local name=$1; shift
  { time "$@"; } >"$OUT/logs/${name%% *}.log" 2>&1 &
  names+=("$name") pids+=("$!")
}
skip() { names+=("$1 ($2)") pids+=(skip); }
collect() {
  local i name log
  for i in "${!names[@]}"; do
    name=${names[$i]} log="$OUT/logs/${names[$i]%% *}.log"
    if [ "${pids[$i]}" = skip ]; then
      results+="SKIP  $name"$'\n'
    elif wait "${pids[$i]}"; then
      results+="PASS  $name"$'\n'
    else
      results+="FAIL  $name"$'\n' failed=1
      echo "== $name"; cat "$log"
    fi
  done
}
scan() { "$SEMGREP" scan --metrics=off --error --quiet "$@" .; }

node_tests() { node --disable-warning=ExperimentalWarning --test "$@"; }
unit=(tests/transcript.test.ts tests/time.test.ts tests/report.test.ts tests/mapping.test.ts tests/push.test.ts)

step "lint" npm run --silent lint
step "types" npm run --silent typecheck
step "syntax" bash -n scripts/verify.sh
if command -v shellcheck >/dev/null; then
  step "shellcheck" shellcheck scripts/verify.sh
else
  skip "shellcheck" "not installed"
fi
if command -v claude >/dev/null; then
  step "plugin manifest" claude plugin validate .
else
  skip "plugin manifest" "claude not on the PATH"
fi
step "unit" node_tests "${unit[@]}"
step "integration" node_tests tests/ingest.test.ts
step "end-to-end" node_tests tests/e2e.test.ts tests/push-e2e.test.ts
step "coverage (95% lines, 90% branches)" node_tests --experimental-test-coverage \
  --test-coverage-include='src/**' --test-coverage-lines=95 --test-coverage-branches=90 \
  "${unit[@]}" tests/ingest.test.ts tests/e2e.test.ts tests/push-e2e.test.ts
step "semgrep" scan --config p/default
step "secrets" scan --config p/secrets
step "dependency audit" npm audit
skip "production build" "Node runs the TypeScript directly; end-to-end tests use the real command"

collect
printf '\n%s' "$results"
if [ "$failed" -ne 0 ]; then echo "FAILED. Full logs: $OUT/logs/"; exit 1; fi
if [ "$(fingerprint)" != "$before" ]; then
  echo "Passed, but files changed during the run, so it doesn't count. Run it again."
  exit 1
fi
echo "$before" >"$OUT/pass"
echo "PASSED."
