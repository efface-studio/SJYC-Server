#!/usr/bin/env bash
set -euo pipefail

# The workflow passes the IDs of this job's two disposable service containers.
db_container=${1:?missing CI PostgreSQL container}
cache_container=${2:?missing CI Redis container}
: "${DATABASE_URL_TEST:?missing test database}" "${REDIS_URL_TEST:?missing test cache}"
[[ "$DATABASE_URL_TEST" == *"/sjyc_test" && "$REDIS_URL_TEST" == *"/15" ]]
export DATABASE_URL="$DATABASE_URL_TEST" REDIS_URL="$REDIS_URL_TEST"
export NODE_ENV=production MAIL_DELIVERY=disabled LISTEN_HOST=127.0.0.1 PORT=4193
body=$(mktemp)
log=$(mktemp)
node dist/main.js >"$log" 2>&1 &
pid=$!
stopped=''
cleanup() {
  if [[ -n "$stopped" ]]; then docker start "$stopped" >/dev/null || true; fi
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  rm -f "$body" "$log"
}
trap cleanup EXIT

expect_health() {
  local state=$1 code
  for ((attempt=0; attempt<25; attempt++)); do
    if ! kill -0 "$pid" 2>/dev/null; then echo "API exited during $state check" >&2; return 1; fi
    code=$(curl -s --max-time 4 -o "$body" -w '%{http_code}' "http://127.0.0.1:$PORT/api/v1/health") || code=000
    if [[ "$state" == ready && "$code" == 200 ]] && jq -e '.success == true and .data.status == "ok"' "$body" >/dev/null; then return 0; fi
    if [[ "$state" == unavailable && "$code" == 5?? ]] && jq -e '.success == false and (.error.code | type == "string")' "$body" >/dev/null; then return 0; fi
    sleep 1
  done
  echo "API did not reach $state (last HTTP status $code)" >&2
  return 1
}

expect_health ready
for service in "$cache_container" "$db_container"; do
  docker stop -t 5 "$service" >/dev/null
  stopped=$service
  expect_health unavailable
  docker start "$service" >/dev/null
  stopped=''
  expect_health ready
done
echo 'PostgreSQL and Redis recovered with the original API process.'
