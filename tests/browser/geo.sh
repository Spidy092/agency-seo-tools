set -e
: "${PG_CLUSTER_CONF_ROOT:?Run with pg_virtualenv -t}"
createdb evidence_test
export DATABASE_URL="postgresql://${PGUSER}:${PGPASSWORD}@${PGHOST}:${PGPORT}/evidence_test"
export APP_URL=http://127.0.0.1:4216 PORT=4216 HOST=127.0.0.1 WORKER_ENABLED=false NODE_ENV=development
node index.js >/tmp/geo-app.log 2>&1 &
app_pid=$!
trap 'kill "$app_pid" 2>/dev/null || true' EXIT
for i in $(seq 1 30); do curl -fsS http://127.0.0.1:4216/login >/dev/null 2>&1 && break; sleep 1; done
node tests/browser/geo.cjs
