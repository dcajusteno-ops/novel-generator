#!/usr/bin/env bash
set -euo pipefail

DATA_ROOT="${DATA_DIR:-/data}"
mkdir -p "$DATA_ROOT/novel" "$DATA_ROOT/trae/data"

# Initialize Trae2api-cn .env on persistent volume if missing
if [ ! -f "$DATA_ROOT/trae/.env" ]; then
  cat > "$DATA_ROOT/trae/.env" <<EOF
TRAE_AUTH_SOURCE=${TRAE_AUTH_SOURCE:-web-login}
HOST=127.0.0.1
PORT=8000
RELAY_API_KEYS=${RELAY_API_KEYS:-change-me-please}
UPSTREAM_MODE=${UPSTREAM_MODE:-remote}
TRAE_TRUST_PROXY_HEADERS=1
EOF
fi

rm -rf /app/trae/data
ln -sfn "$DATA_ROOT/trae/data" /app/trae/data
rm -f /app/trae/.env
ln -sfn "$DATA_ROOT/trae/.env" /app/trae/.env

AUTH_USER="${AUTH_USER:-admin}"
AUTH_PASS="${AUTH_PASS:-}"

if [ -n "$AUTH_PASS" ]; then
  AUTH_HASH="$(caddy hash-password --plaintext "$AUTH_PASS")"
  export AUTH_USER AUTH_HASH
  cat > /tmp/Caddyfile <<'EOF'
{
  admin off
}

:8080 {
  basic_auth {
    {$AUTH_USER} {$AUTH_HASH}
  }
  reverse_proxy 127.0.0.1:3210
}

:8081 {
  @api path /v1/* /healthz
  handle @api {
    reverse_proxy 127.0.0.1:8000
  }
  handle {
    basic_auth {
      {$AUTH_USER} {$AUTH_HASH}
    }
    reverse_proxy 127.0.0.1:8000
  }
}
EOF
  echo "[entrypoint] Basic Auth enabled for Web UI (user: $AUTH_USER)"
else
  cat > /tmp/Caddyfile <<'EOF'
{
  admin off
}

:8080 {
  reverse_proxy 127.0.0.1:3210
}

:8081 {
  reverse_proxy 127.0.0.1:8000
}
EOF
  echo "[entrypoint] WARNING: AUTH_PASS is not set! Web UI is exposed without Basic Auth."
fi

caddy validate --config /tmp/Caddyfile --adapter caddyfile >/dev/null

# Start Trae2api-cn
(
  cd /app/trae
  exec /opt/trae-venv/bin/uvicorn src.main:app --host 127.0.0.1 --port 8000
) &
TRAE_PID=$!

# Start Novel Generator
(
  cd /app/novel
  export NOVEL_ROOT=/app/novel
  export NOVEL_DATA_DIR="$DATA_ROOT/novel"
  export NEXT_TELEMETRY_DISABLED=1
  export NODE_ENV=production
  exec /usr/local/bin/node /app/novel/node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3210
) &
NOVEL_PID=$!

# Start Caddy reverse proxy
caddy run --config /tmp/Caddyfile --adapter caddyfile &
CADDY_PID=$!

cleanup() {
  echo "[entrypoint] Shutting down services..."
  kill -TERM "$CADDY_PID" "$NOVEL_PID" "$TRAE_PID" 2>/dev/null || true
  wait "$NOVEL_PID" "$TRAE_PID" "$CADDY_PID" 2>/dev/null || true
}
trap cleanup SIGTERM SIGINT SIGHUP

# Exit if any child process terminates unexpectedly
wait -n "$TRAE_PID" "$NOVEL_PID" "$CADDY_PID"
EXIT_CODE=$?
echo "[entrypoint] A child process exited ($EXIT_CODE), stopping remaining services..."
cleanup
exit "$EXIT_CODE"
