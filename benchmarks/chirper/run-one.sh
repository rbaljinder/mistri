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

# Never reuse a previous summary after k6 fails or emits an incomplete file.
SAMPLES="$OUTDIR/samples.partial.json.gz"
rm -f "$OUTDIR/analysis.json" "$OUTDIR/analysis.json.tmp" "$OUTDIR/contention.json" "$SAMPLES"

# Start resource monitor
"${SCRIPT_DIR}/monitor.sh" "$SERVER_PID" "$OUTDIR/proc.csv" &
MON_PID=$!
stop_monitor() {
  kill "$MON_PID" 2>/dev/null || true
  wait "$MON_PID" 2>/dev/null || true
}
trap stop_monitor EXIT

K6_CMD=("$K6")
if [[ "${CHIRPER_CONTENTION:-0}" == 1 ]]; then
  K6_CMD=(env "CHIRPER_K6_BIN=$K6" "$NODE" "${SCRIPT_DIR}/with-contention.mjs")
fi

# Keep both k6 and the optional PostgreSQL clients on the load generator CPU.
if command -v taskset >/dev/null 2>&1; then
  K6_CMD=(taskset -c 1 "${K6_CMD[@]}")
fi

BENCH_SCRIPT="${BENCH_SCRIPT:-bench.js}"

"${K6_CMD[@]}" run \
  -e BASE_URL="$BASE_URL" \
  -e TARGET="$TARGET" \
  -e TOKEN="$TOKEN" \
  -e PROFILE="$PROFILE" \
  -e CHIRPER_PREALLOCATED_VUS="${CHIRPER_PREALLOCATED_VUS-200}" \
  -e CHIRPER_TIMING="${CHIRPER_TIMING:-0}" \
  -e START_RPS="$START_RPS" \
  -e END_RPS="$END_RPS" \
  -e DURATION="$DURATION" \
  -e ENCODING="$ENCODING" \
  --out "json=${SAMPLES}" \
  "${SCRIPT_DIR}/${BENCH_SCRIPT}" \
  > "$OUTDIR/k6-summary.txt" 2>&1 || {
    status=$?
    echo "k6 failed. See $OUTDIR/k6-summary.txt" >&2
    exit "$status"
  }

stop_monitor
trap - EXIT

echo "--- Summary (${NAME} ${PROFILE}) ---"
"$NODE" "${SCRIPT_DIR}/analyze.mjs" "$SAMPLES" "$OUTDIR/proc.csv" > "$OUTDIR/analysis.json.tmp"
mv "$SAMPLES" "$OUTDIR/samples.json.gz"
mv "$OUTDIR/analysis.json.tmp" "$OUTDIR/analysis.json"
cat "$OUTDIR/analysis.json"
