#!/usr/bin/env bash
set -euo pipefail

DATA_ROOT="${DATA_DIR:-/data}"
mkdir -p "$DATA_ROOT/novel" "$DATA_ROOT/trae/data"

# Restore persisted state from private HF Dataset if configured
if [ -n "${HF_DATASET_REPO:-}" ] && [ -n "${HF_TOKEN:-}" ]; then
  /opt/trae-venv/bin/python /app/hf_sync.py pull || true
fi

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
CADDY_AUTH_SNIPPET=""

if [ -n "$AUTH_PASS" ]; then
  AUTH_HASH="$(caddy hash-password --plaintext "$AUTH_PASS")"
  export AUTH_USER AUTH_HASH
  CADDY_AUTH_SNIPPET='  basic_auth {
    {$AUTH_USER} {$AUTH_HASH}
  }'
  echo "[entrypoint] Basic Auth enabled for Web UI (user: $AUTH_USER)"
else
  echo "[entrypoint] WARNING: AUTH_PASS is not set! Web UI is exposed without Basic Auth."
fi

write_unified_site() {
  local port="$1"
  cat <<EOF
:${port} {
  @trae_api path /v1 /v1/* /models /chat/completions /healthz /api/ide/* /api/agent/*
  handle @trae_api {
    reverse_proxy 127.0.0.1:8000
  }

  @trae_sub path /trae /trae/*
  handle @trae_sub {
${CADDY_AUTH_SNIPPET}
    uri strip_prefix /trae
    reverse_proxy 127.0.0.1:8000
  }

  @trae_ui path /web /web/* /authorize /api/overview /api/usage/* /api/model-test /api/web-auth /api/checkin/* /api/logout /api/accounts* /api/settings /api/reasoning-output /api/enterprise /api/auto-route /api/auto-checkin* /api/max-mode* /api/polling*
  handle @trae_ui {
${CADDY_AUTH_SNIPPET}
    reverse_proxy 127.0.0.1:8000
  }

  handle {
${CADDY_AUTH_SNIPPET}
    reverse_proxy 127.0.0.1:3210
  }
}
EOF
}

{
  echo '{'
  echo '  admin off'
  echo '}'
  echo ''
  write_unified_site "7860"
  if [ -z "${SPACE_ID:-}" ]; then
    echo ''
    cat <<EOF
:8080 {
${CADDY_AUTH_SNIPPET}
  reverse_proxy 127.0.0.1:3210
}

:8081 {
  @api path /v1 /v1/* /models /chat/completions /healthz
  handle @api {
    reverse_proxy 127.0.0.1:8000
  }
  handle {
${CADDY_AUTH_SNIPPET}
    reverse_proxy 127.0.0.1:8000
  }
}
EOF
  fi
} > /tmp/Caddyfile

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

# Start periodic HF Dataset sync if configured
SYNC_PID=""
if [ -n "${HF_DATASET_REPO:-}" ] && [ -n "${HF_TOKEN:-}" ]; then
  /opt/trae-venv/bin/python /app/hf_sync.py watch &
  SYNC_PID=$!
fi

cleanup() {
  echo "[entrypoint] Shutting down services..."
  kill -TERM "$CADDY_PID" "$NOVEL_PID" "$TRAE_PID" 2>/dev/null || true
  wait "$NOVEL_PID" "$TRAE_PID" "$CADDY_PID" 2>/dev/null || true
  if [ -n "$SYNC_PID" ]; then
    kill -TERM "$SYNC_PID" 2>/dev/null || true
    wait "$SYNC_PID" 2>/dev/null || true
  elif [ -n "${HF_DATASET_REPO:-}" ] && [ -n "${HF_TOKEN:-}" ]; then
    /opt/trae-venv/bin/python /app/hf_sync.py push || true
  fi
}
trap cleanup SIGTERM SIGINT SIGHUP

# Exit if any core service terminates unexpectedly
wait -n "$TRAE_PID" "$NOVEL_PID" "$CADDY_PID"
EXIT_CODE=$?
echo "[entrypoint] A child process exited ($EXIT_CODE), stopping remaining services..."
cleanup
exit "$EXIT_CODE"
