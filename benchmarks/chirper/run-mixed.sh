#!/usr/bin/env bash
# Disposable local Chirper fixtures only. Run after the PostgreSQL setup in README.md.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
suite=benchmarks/chirper
rate=${1:-750}
seconds=${2:-120}
ramp=${3:-0}
if ! [[ $rate =~ ^[1-9][0-9]{1,4}$ && $seconds =~ ^[1-9][0-9]{1,4}$ && $ramp =~ ^(0|[1-9][0-9]{0,3})$ ]]; then
  echo "Usage: bash run-mixed.sh RPS SECONDS [RAMP_SECONDS]" >&2
  exit 2
fi
command -v "${K6_BIN:-k6}" >/dev/null || { echo 'Set K6_BIN or install k6.' >&2; exit 2; }
test -s "$suite/mistri-token.txt" || { echo 'Run setup-mistri.mjs first.' >&2; exit 2; }
export MISTRI_OPEN=0 MISTRI_WORKERS=1 BETTER_AUTH_SECRET=bench-chirper-secret-at-least-thirty-two-characters-long
export GOMAXPROCS=1 GOGC=300
dir=$(mktemp -d)
servers=()
clients=()
cleanup() {
  for pid in "${clients[@]}" "${servers[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait || true
  rm -rf -- "$dir"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
fixtures=(mistri mistri-public mistri-session mistri-ssr mistri-ssr-dynamic)
targets=(mistri-api mistri-run mistri-run mistri-ssr mistri-ssr)
scripts=(bench.js bench.js bench-session.js bench-ssr.js bench-ssr.js)
weights=(10 5 5 8 2)
for i in 0 1 2 3 4; do
  f=${fixtures[i]}
  config=${f/mistri-session/mistri-public}
  port=$((25450+i))
  node -e 'const c = require(process.argv[1]); const p = c.connections[0].pool; p.prewarmReaders = p.read; console.log(JSON.stringify(c))' \
    "./$suite/$config/mistri.json" > "$dir/$i.json"
  XDG_CONFIG_HOME="$dir/config-$i" taskset -c "${CHIRPER_APP_CPUS:-0,2}" node --max-semi-space-size=32 --conditions=mistri-built \
    packages/mistri/dist/server/index.js --app "$suite/$f/app" --config "$dir/$i.json" --host 127.0.0.1 --port "$port" >"$dir/$i.log" 2>&1 &
  servers+=("$!")
  for attempt in {1..90}; do
    sleep 1
    kill -0 "${servers[i]}" || { echo "$f could not start on $port" >&2; exit 1; }
    if grep -q "Listening on .*:$port" "$dir/$i.log" && curl --max-time 2 -fs "http://127.0.0.1:$port/readyz" >/dev/null; then break; fi
    if (( attempt == 90 )); then echo "$f failed readiness" >&2; exit 1; fi
  done
done
for port in 25453 25454; do curl -fs "http://127.0.0.1:$port/" >/dev/null; done

# k6 summaries include setup data (including the signed-in session).
# Keep them private and print only the numeric validation report.
export CHIRPER_START_MS=$(( ($(date +%s) + 35) * 1000 )) CHIRPER_RAMP_SECONDS="$ramp"
for i in 0 1 2 3 4; do
  token=''
  if (( i == 0 )); then token=$(cat "$suite/mistri-token.txt"); fi
  TOKEN="$token" BASE_URL="http://127.0.0.1:$((25450+i))" TARGET="${targets[i]}" CHIRPER_WEIGHT="${weights[i]}" \
    START_RPS=50 END_RPS="$rate" DURATION="${seconds}s" ENCODING=identity \
    taskset -c "${CHIRPER_CLIENT_CPUS:-1}" "${K6_BIN:-k6}" run --quiet --address "" --no-usage-report \
    --summary-export "$dir/result-$i.json" --summary-trend-stats 'med,p(95),p(99),max' "$suite/${scripts[i]}" >"$dir/client-$i.log" 2>&1 &
  clients+=("$!")
done
rc=0
for i in 0 1 2 3 4; do
  wait "${clients[i]}" || {
    status=$?
    if (( status != 99 )); then echo "${fixtures[i]} k6 failed with exit $status" >&2; fi
    rc=1
  }
done
clients=()
node "$suite/mixed-report.mjs" "$dir" "$rate" "$seconds" "$ramp" "${weights[@]}"
exit "$rc"
