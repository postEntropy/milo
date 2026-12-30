#!/usr/bin/env bash
set -euo pipefail

# Offline fixture mimicking `milo run --json` without any provider calls.
# Behavior is controlled by FIXTURE_SCENARIO env var.
scenario="${FIXTURE_SCENARIO:-ok}"

case "$scenario" in
  ok)
    printf '{"type":"response-waiting"}\n'
    printf '{"type":"tool-start","id":"t1","name":"read","args":{"path":"README.md"}}\n'
    printf '{"type":"text-delta","delta":"Hello "}\n'
    printf '{"type":"text-delta","delta":"from "}\n'
    printf '{"type":"text-delta","delta":"fixture!"}\n'
    printf '{"type":"usage","inputTokens":10,"outputTokens":4}\n'
    printf '{"type":"done","finishReason":"stop"}\n'
    ;;
  no_trailing_newline)
    printf '{"type":"text-delta","delta":"No newline tail"}'
    ;;
  echo_args)
    printf '{"type":"text-delta","delta":"argv:'
    for a in "$@"; do
      escaped="${a//\\/\\\\}"
      escaped="${escaped//\"/\\\"}"
      printf ' [%s]' "$escaped"
    done
    printf '"}\n'
    printf '{"type":"done","finishReason":"stop"}\n'
    ;;
  error_event)
    printf '{"type":"text-delta","delta":"partial"}\n'
    printf '{"type":"error","message":"fixture backend failure"}\n'
    ;;
  aborted_event)
    printf '{"type":"text-delta","delta":"stopped"}\n'
    printf '{"type":"aborted"}\n'
    ;;
  verify_pass)
    printf '{"type":"text-delta","delta":"done"}\n'
    printf '{"type":"verification","ok":true,"text":"all checks green"}\n'
    printf '{"type":"done","finishReason":"stop"}\n'
    ;;
  verify_fail)
    printf '{"type":"text-delta","delta":"done"}\n'
    printf '{"type":"verification","ok":false,"text":"tests failed"}\n'
    printf '{"type":"done","finishReason":"stop"}\n'
    ;;
  malformed_json)
    printf '{"type":"text-delta","delta":"ok"}\n'
    printf '{broken json\n'
    ;;
  exit_42)
    printf 'fatal backend stderr\n' >&2
    exit 42
    ;;
  *)
    printf 'unknown FIXTURE_SCENARIO: %s\n' "$scenario" >&2
    exit 2
    ;;
esac
