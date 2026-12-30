#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$DIR/milo-blood"
FIXTURE="$DIR/tests/fixture_backend.sh"

pass=0
fail=0

assert_eq() {
  local name="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    printf 'FAIL: %s\n  expected: %q\n  actual:   %q\n' "$name" "$expected" "$actual" >&2
  fi
}

assert_contains() {
  local name="$1" needle="$2" haystack="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    printf 'FAIL: %s\n  expected to contain: %q\n  actual:              %q\n' "$name" "$needle" "$haystack" >&2
  fi
}

run_case() {
  local out_file err_file
  out_file="$(mktemp)"
  err_file="$(mktemp)"
  set +e
  "$@" >"$out_file" 2>"$err_file"
  LAST_CODE=$?
  set -e
  LAST_OUT="$(cat "$out_file")"
  LAST_ERR="$(cat "$err_file")"
  rm -f "$out_file" "$err_file"
}

# 1. Help & version
run_case "$BIN" --help
assert_eq "help exit code" 0 "$LAST_CODE"
assert_contains "help mentions run" "milo-blood run" "$LAST_OUT"
assert_contains "help mentions MILO_BACKEND" "MILO_BACKEND" "$LAST_OUT"

run_case "$BIN" run --help
assert_eq "run --help exit code" 0 "$LAST_CODE"
assert_contains "run --help mentions --json" "--json" "$LAST_OUT"

run_case "$BIN" --version
assert_eq "version exit code" 0 "$LAST_CODE"
assert_eq "version output" "milo-blood 0.1.0" "$LAST_OUT"

# 2. Validation errors
run_case "$BIN" unknown-cmd
assert_eq "unknown command exit code" 1 "$LAST_CODE"
assert_contains "unknown command names valid" "Valid commands" "$LAST_ERR"

run_case "$BIN" run --bogus "hi"
assert_eq "unknown flag exit code" 1 "$LAST_CODE"
assert_contains "unknown flag names valid" "Valid flags" "$LAST_ERR"

run_case "$BIN" run </dev/null
assert_eq "missing prompt exit code" 1 "$LAST_CODE"
assert_contains "missing prompt message" "Nothing to do" "$LAST_ERR"

# 3. Missing MILO_BACKEND executable
run_case env MILO_BACKEND="/nonexistent/milo-binary-xyz" "$BIN" run "hello"
assert_eq "missing backend exit code" 1 "$LAST_CODE"
assert_contains "missing backend message" "was not found" "$LAST_ERR"

# 4. Streaming text-delta chunks
run_case env MILO_BACKEND="$FIXTURE" FIXTURE_SCENARIO=ok "$BIN" run "hello"
assert_eq "streaming ok exit code" 0 "$LAST_CODE"
assert_eq "streaming ok stdout" "Hello from fixture!" "$LAST_OUT"
assert_eq "streaming ok stderr" "" "$LAST_ERR"

# 5. Trailing line without newline
run_case env MILO_BACKEND="$FIXTURE" FIXTURE_SCENARIO=no_trailing_newline "$BIN" run "hello"
assert_eq "no newline exit code" 0 "$LAST_CODE"
assert_eq "no newline stdout" "No newline tail" "$LAST_OUT"

# 6. Argument forwarding + stdin prompt
run_case bash -c 'printf "piped prompt\n" | MILO_BACKEND="$1" FIXTURE_SCENARIO=echo_args "$2" run --yolo --session s1 -m gpt-5' _ "$FIXTURE" "$BIN"
assert_eq "echo_args exit code" 0 "$LAST_CODE"
assert_eq "echo_args stdout" "argv: [run] [--json] [--yolo] [--session] [s1] [--model] [gpt-5] [piped prompt]" "$LAST_OUT"

# 7. --json passthrough
run_case env MILO_BACKEND="$FIXTURE" FIXTURE_SCENARIO=ok "$BIN" run --json "hello"
assert_eq "json mode exit code" 0 "$LAST_CODE"
assert_contains "json mode includes event" '{"type":"text-delta","delta":"Hello "}' "$LAST_OUT"

# 8. Error event
run_case env MILO_BACKEND="$FIXTURE" FIXTURE_SCENARIO=error_event "$BIN" run "hello"
assert_eq "error event exit code" 1 "$LAST_CODE"
assert_contains "error event stdout" "partial" "$LAST_OUT"
assert_contains "error event stderr" "fixture backend failure" "$LAST_ERR"

# 9. Aborted event
run_case env MILO_BACKEND="$FIXTURE" FIXTURE_SCENARIO=aborted_event "$BIN" run "hello"
assert_eq "aborted event exit code" 1 "$LAST_CODE"

# 10. Verification pass / fail
run_case env MILO_BACKEND="$FIXTURE" FIXTURE_SCENARIO=verify_pass "$BIN" run "hello"
assert_eq "verify_pass exit code" 0 "$LAST_CODE"
assert_eq "verify_pass stdout" "done" "$LAST_OUT"
assert_contains "verify_pass stderr" "all checks green" "$LAST_ERR"

run_case env MILO_BACKEND="$FIXTURE" FIXTURE_SCENARIO=verify_fail "$BIN" run "hello"
assert_eq "verify_fail exit code" 1 "$LAST_CODE"
assert_eq "verify_fail stdout" "done" "$LAST_OUT"
assert_contains "verify_fail stderr" "tests failed" "$LAST_ERR"

# 11. Malformed JSON
run_case env MILO_BACKEND="$FIXTURE" FIXTURE_SCENARIO=malformed_json "$BIN" run "hello"
assert_eq "malformed json exit code" 1 "$LAST_CODE"
assert_contains "malformed json stderr" "Invalid JSON event" "$LAST_ERR"

# 12. Non-zero backend exit code
run_case env MILO_BACKEND="$FIXTURE" FIXTURE_SCENARIO=exit_42 "$BIN" run "hello"
assert_eq "exit_42 exit code" 42 "$LAST_CODE"
assert_contains "exit_42 stderr" "fatal backend stderr" "$LAST_ERR"

printf 'integration tests: %d passed, %d failed\n' "$pass" "$fail"
[[ "$fail" -eq 0 ]]
