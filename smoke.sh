#!/usr/bin/env bash
# Smoke test a deployed Unbreak. Usage: ./smoke.sh [URL]
set -uo pipefail
URL=${1:-https://unbreak-802161411368.asia-southeast1.run.app}
OBJ='Shimano bike chain, chain slipped off rear sprocket'
fail=0
check() { if [ "$2" = ok ]; then echo "PASS $1"; else echo "FAIL $1: $3"; fail=1; fi; }

code=$(curl -s -o /tmp/u_index -w '%{http_code}' "$URL/")
grep -q Unbreak /tmp/u_index && [ "$code" = 200 ] && check "page loads" ok || check "page loads" no "http $code"

h=$(curl -s "$URL/health"); echo "  healthz: $h"
echo "$h" | grep -q '"key":true' && check "server has Gemini key" ok || check "server has Gemini key" no "$h"

s=$(curl -s -X POST "$URL/session" -H 'content-type: application/json' -d '{}')
echo "$s" | grep -q '"token"' && check "/session mints ephemeral Live token" ok || check "/session mints ephemeral Live token" no "${s:0:200}"
echo "$s" | grep -q 'AIza' && check "/session does not leak API key" no "raw key in response" || check "/session does not leak API key" ok

for mode in fast managed; do
  t0=$(date +%s)
  a=$(curl -s -m 130 -X POST "$URL/agents" -H 'content-type: application/json' -d "{\"object\":\"$OBJ\",\"mode\":\"$mode\"}")
  dt=$(( $(date +%s) - t0 ))
  echo "  agents($mode) ${dt}s: ${a:0:600}"
  echo "$a" | grep -q "\"manual\"" && echo "$a" | grep -q "\"part\"" && ! echo "$a" | grep -q "\"error\"" && check "/agents $mode returns manual + part" ok || check "/agents $mode returns manual + part" no "${a:0:200}"
done
exit $fail
