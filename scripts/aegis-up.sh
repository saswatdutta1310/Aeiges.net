#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

BACKEND_ONLY="${AEGIS_BACKEND_ONLY:-0}"
UI_ONLY="${AEGIS_UI_ONLY:-0}"
FORCE_BUILD=0
PERSIST=0
USE_SUDO=0
PREVIEW_MODE=0
HTTP_PORT="${AEGIS_HTTP_PORT:-8080}"
GRPC_PORT="${AEGIS_GRPC_PORT:-9090}"
UI_PORT="${AEGIS_UI_PORT:-5173}"
HUB_URL="${AEGIS_HUB_URL:-http://127.0.0.1:${HTTP_PORT}}"

for arg in "$@"; do
  case "$arg" in
    --backend-only) BACKEND_ONLY=1 ;;
    --ui-only) UI_ONLY=1 ;;
    --build) FORCE_BUILD=1 ;;
    --persist) PERSIST=1 ;;
    --sudo) USE_SUDO=1 ;;
    --preview) PREVIEW_MODE=1 ;;
    -h|--help)
      cat <<EOF
Usage: $(basename "$0") [options]

Starts Aegis-Net planes cleanly in one command and tears down all child processes on Ctrl+C.

Options:
  --backend-only   Start only aegis-hub + aegisd (for separate UI deployment)
  --ui-only        Start only @aegis/web standalone UI
  --build          Force rebuild before starting
  --persist        Persist BadgerDB under ./data/aegis-hub (default: --in-memory)
  --sudo           Run aegisd with sudo for root cgroup2/namespace sandboxing
  --preview        Serve built production UI bundle via vite preview
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

resolve_pnpm_path() {
  if command -v pnpm >/dev/null 2>&1; then
    return 0
  fi
  local candidate
  for candidate in "$HOME"/.hermes/tools/pnpm-*/pnpm; do
    if [ -x "$candidate" ]; then
      export PATH="$(dirname "$candidate"):$PATH"
      return 0
    fi
  done
  echo "error: pnpm not found in PATH or ~/.hermes/tools/pnpm-*" >&2
  exit 1
}

PIDS=()
cleanup() {
  local code=$?
  trap - INT TERM EXIT
  if [ "${#PIDS[@]}" -gt 0 ]; then
    echo ""
    echo "==> Stopping Aegis-Net processes..."
    for pid in "${PIDS[@]}"; do
      pkill -P "$pid" 2>/dev/null || true
      kill "$pid" 2>/dev/null || true
    done
    for pid in "${PIDS[@]}"; do
      wait "$pid" 2>/dev/null || true
    done
  fi
  exit "$code"
}
trap cleanup INT TERM EXIT

prefix_stream() {
  local tag="$1"
  while IFS= read -r line; do
    printf '[%s] %s\n' "$tag" "$line"
  done
}

HUB_BIN="$ROOT_DIR/hub-go/bin/aegis-hub"
CTL_BIN="$ROOT_DIR/hub-go/bin/aegisctl"
AGENT_BIN="$ROOT_DIR/agent-rust/target/release/aegisd"

if [ "$UI_ONLY" -ne 1 ]; then
  if [ "$FORCE_BUILD" -eq 1 ] || [ ! -x "$HUB_BIN" ] || [ ! -x "$CTL_BIN" ]; then
    echo "==> Building Go control plane & CLI..."
    (cd "$ROOT_DIR/hub-go" && go build -trimpath -o bin/aegis-hub ./cmd/aegis-hub && go build -trimpath -o bin/aegisctl ./cmd/aegisctl)
  fi
  if [ "$FORCE_BUILD" -eq 1 ] || [ ! -x "$AGENT_BIN" ]; then
    echo "==> Building Rust data plane (aegisd)..."
    (cd "$ROOT_DIR/agent-rust" && cargo build --release)
  fi
fi

if [ "$BACKEND_ONLY" -ne 1 ]; then
  resolve_pnpm_path
  if [ "$FORCE_BUILD" -eq 1 ] || [ ! -d "$ROOT_DIR/ui/packages/core/dist" ]; then
    echo "==> Building @aegis/core..."
    (cd "$ROOT_DIR/ui" && pnpm --filter @aegis/core build)
  fi
  if [ "$PREVIEW_MODE" -eq 1 ] && { [ "$FORCE_BUILD" -eq 1 ] || [ ! -d "$ROOT_DIR/ui/apps/web/dist" ]; }; then
    echo "==> Building @aegis/web production bundle..."
    (cd "$ROOT_DIR/ui" && pnpm --filter @aegis/web build)
  fi
fi

if [ "$UI_ONLY" -ne 1 ]; then
  HUB_ARGS=(-grpc-addr ":${GRPC_PORT}" -http-addr ":${HTTP_PORT}")
  if [ "$PERSIST" -eq 1 ]; then
    HUB_ARGS+=(-data-dir "$ROOT_DIR/data/aegis-hub")
  else
    HUB_ARGS+=(-in-memory)
  fi

  echo "==> Starting aegis-hub (HTTP :${HTTP_PORT}, gRPC :${GRPC_PORT})..."
  "$HUB_BIN" "${HUB_ARGS[@]}" > >(prefix_stream hub) 2> >(prefix_stream hub >&2) &
  PIDS+=("$!")

  echo "==> Waiting for aegis-hub /healthz..."
  for _ in $(seq 1 40); do
    if curl -sf "http://127.0.0.1:${HTTP_PORT}/healthz" >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done

  echo "==> Starting aegisd -> http://127.0.0.1:${GRPC_PORT}..."
  if [ "$USE_SUDO" -eq 1 ]; then
    sudo "$AGENT_BIN" --hub-endpoint "http://127.0.0.1:${GRPC_PORT}" > >(prefix_stream agent) 2> >(prefix_stream agent >&2) &
  else
    "$AGENT_BIN" --hub-endpoint "http://127.0.0.1:${GRPC_PORT}" > >(prefix_stream agent) 2> >(prefix_stream agent >&2) &
  fi
  PIDS+=("$!")
fi

if [ "$BACKEND_ONLY" -ne 1 ]; then
  echo "==> Starting @aegis/web UI on http://127.0.0.1:${UI_PORT}..."
  (
    cd "$ROOT_DIR/ui/apps/web"
    export VITE_AEGIS_HUB_URL="${AEGIS_HUB_URL:-http://127.0.0.1:${HTTP_PORT}}"
    if [ "$PREVIEW_MODE" -eq 1 ]; then
      exec pnpm exec vite preview --host 0.0.0.0 --port "$UI_PORT"
    else
      exec pnpm exec vite --host 0.0.0.0 --port "$UI_PORT"
    fi
  ) > >(prefix_stream ui) 2> >(prefix_stream ui >&2) &
  PIDS+=("$!")
fi

echo ""
echo "================================================================="
echo "  Aegis-Net is running (Ctrl+C stops all processes)"
if [ "$UI_ONLY" -ne 1 ]; then
  echo "  Hub API / WS : http://127.0.0.1:${HTTP_PORT}"
  echo "  Hub gRPC     : 127.0.0.1:${GRPC_PORT}"
  echo "  Operator CLI : ./hub-go/bin/aegisctl nodes ls"
fi
if [ "$BACKEND_ONLY" -ne 1 ]; then
  echo "  Web Console  : http://localhost:${UI_PORT}"
fi
echo "================================================================="
echo ""

wait -n "${PIDS[@]}"
