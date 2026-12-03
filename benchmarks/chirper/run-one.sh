#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

NAME="$1"
TARGET="$2"
BASE_URL="$3"
SERVER_PID="$4"
PROFILE="$5"       # steady | ramp
START_RPS="$6"
END_RPS="$7"
DURATION="$8"
TOKEN="${9:-}"
ENCODING="${10:-identity}"

OUTDIR="${SCRIPT_DIR}/results/${NAME}-${PROFILE}"
mkdir -p "$OUTDIR"

K6="${K6_BIN:-k6}"
NODE="${NODE_BIN:-node}"

echo "=== Running ${NAME} (${PROFILE}: ${START_RPS}->${END_RPS} RPS for ${DURATION}, encoding=${ENCODING}) ==="

# Start resource monitor
"${SCRIPT_DIR}/monitor.sh" "$SERVER_PID" "$OUTDIR/proc.csv" &
MON_PID=$!

# Pin k6 to CPU 1 while server is pinned to CPU 0 (when taskset is available)
if command -v taskset >/dev/null 2>&1; then
  K6_CMD=(taskset -c 1 "$K6")
else
  K6_CMD=("$K6")
fi

BENCH_SCRIPT="${BENCH_SCRIPT:-bench.js}"

"${K6_CMD[@]}" run \
  -e BASE_URL="$BASE_URL" \
  -e TARGET="$TARGET" \
  -e TOKEN="$TOKEN" \
  -e PROFILE="$PROFILE" \
  -e START_RPS="$START_RPS" \
  -e END_RPS="$END_RPS" \
  -e DURATION="$DURATION" \
  -e ENCODING="$ENCODING" \
  --out "json=${OUTDIR}/samples.json.gz" \
  "${SCRIPT_DIR}/${BENCH_SCRIPT}" \
  > "$OUTDIR/k6-summary.txt" 2>&1 || true

kill "$MON_PID" 2>/dev/null || true
wait "$MON_PID" 2>/dev/null || true

echo "--- Summary (${NAME} ${PROFILE}) ---"
"$NODE" "${SCRIPT_DIR}/analyze.mjs" "$OUTDIR/samples.json.gz" "$OUTDIR/proc.csv" | tee "$OUTDIR/analysis.json"
