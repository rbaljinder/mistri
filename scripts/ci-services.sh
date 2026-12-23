#!/usr/bin/env bash
# Actions service containers pull before any step can recover from a registry outage.
# Only public images from the checked-in Compose file are used here.
set -euo pipefail
case "${1:-}" in node|e2e|multi-db) ;; *) exit 2 ;; esac
project="mistri-$1-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
compose=(docker compose -p "$project" -f .github/ci-services.yml --profile "$1")
case "${2:-}" in
  down) exec "${compose[@]}" down --volumes ;;
  up) ;;
  *) exit 2 ;;
esac

images=$("${compose[@]}" config --images)
scratch=$(mktemp -d)
mkdir "$scratch/anonymous"
trap 'rm -rf "$scratch"' EXIT
while IFS= read -r image; do
  if ! docker pull "$image" 2>"$scratch/error"; then
    cat "$scratch/error" >&2
    grep -Eiq 'unauthorized|incorrect username or password|too many failed login attempts' "$scratch/error" || exit 1
    echo "::warning::Runner authentication failed for $image. Retrying this public image anonymously."
    docker --config "$scratch/anonymous" pull "$image"
  fi
done <<< "$images"
"${compose[@]}" up --pull never --wait --wait-timeout 150
if [[ $1 == node ]]; then
  curl --fail --silent --show-error --retry 15 --retry-connrefused --retry-delay 1 --max-time 5 http://127.0.0.1:8108/health
fi
