#!/usr/bin/env bash
# Samples total CPU% (of 1 core = 100%) and total RSS (MiB) for a PID and its children every 1s.
PID="$1"
OUT="$2"
echo "ts,cpu_pct,rss_mb" > "$OUT"
CLK_TCK=$(getconf CLK_TCK)

read_stats() {
  local root="$1"
  local pids="$root $(pgrep -P "$root" 2>/dev/null | tr '\n' ' ')"
  local ticks=0
  local rss_kb=0
  for p in $pids; do
    if [ -r "/proc/$p/stat" ] && [ -r "/proc/$p/status" ]; then
      local stat_line
      stat_line=$(cat "/proc/$p/stat" 2>/dev/null) || continue
      # Remove comm field in parens safely
      local after="${stat_line#*) }"
      local utime stime
      utime=$(echo "$after" | awk '{print $12}')
      stime=$(echo "$after" | awk '{print $13}')
      ticks=$((ticks + utime + stime))
      local r
      r=$(awk '/^VmRSS:/ {print $2}' "/proc/$p/status" 2>/dev/null)
      rss_kb=$((rss_kb + ${r:-0}))
    fi
  done
  echo "$ticks $rss_kb"
}

read -r prev_ticks _ < <(read_stats "$PID")
prev_ns=$(date +%s%N)

while kill -0 "$PID" 2>/dev/null; do
  sleep 1
  kill -0 "$PID" 2>/dev/null || break
  now_ns=$(date +%s%N)
  read -r cur_ticks cur_rss_kb < <(read_stats "$PID")
  dt_ns=$((now_ns - prev_ns))
  dt_ticks=$((cur_ticks - prev_ticks))
  cpu_pct=$(awk -v dt="$dt_ticks" -v dns="$dt_ns" -v hz="$CLK_TCK" 'BEGIN { if (dns > 0) printf "%.2f", (dt / hz) / (dns / 1e9) * 100; else print "0.00" }')
  rss_mb=$(awk -v kb="$cur_rss_kb" 'BEGIN { printf "%.2f", kb / 1024 }')
  echo "$(date +%s),$cpu_pct,$rss_mb" >> "$OUT"
  prev_ticks=$cur_ticks
  prev_ns=$now_ns
done
