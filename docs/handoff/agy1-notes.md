# Agy 1 Handoff Notes

## Summary of Implemented Changes

1. **Safe Default Listen Bindings**
   - `hub-go/cmd/aegis-hub/main.go`: Changed default `-grpc-addr` from `:9090` to `127.0.0.1:9090` and default `-http-addr` from `:8080` to `127.0.0.1:8080`. Both remain configurable via flags and `AEGIS_GRPC_ADDR` / `AEGIS_HTTP_ADDR`.
   - `deploy/docker-compose.yml`: Restricted host port publishing on `aegis-hub` to `"127.0.0.1:8080:8080"` and `"127.0.0.1:9090:9090"` (container-internal flags remain `-grpc-addr :9090 -http-addr :8080` so `aegisd` can connect over the Docker network).

2. **Go Toolchain Consistency**
   - `hub-go/go.mod` declares `go 1.27.4` (required by dependencies including `google.golang.org/grpc v1.85.0` and `golang.org/x/net v0.60.0` which specify `go 1.26.0`, and verified locally with `go1.27.4`).
   - Updated `deploy/docker-compose.yml` from `golang:1.24-bookworm` to `golang:1.27.4-bookworm`.
   - `.github/workflows/ci.yml` uses `actions/setup-go@v5` with `go-version-file: hub-go/go.mod`, so CI automatically tracks `1.27.4`.

3. **Chaos & Proxy Route Input Validation (`hub-go/internal/reconciler` & `hub-go/internal/httpapi`)**
   - Added validation in `hub-go/internal/reconciler/validate.go`, enforced in `Engine.UpsertProxyRoute` and pre-checked in `httpapi` (`PUT/POST /api/v1/nodes/{nodeID}/routes`, `POST /api/v1/nodes/{nodeID}/chaos`), returning HTTP `400 Bad Request` with `{"error": "..."}`:
     - Fault probabilities (`latency.probability`, `drop.probability`, `http_fault.probability`): finite and within `[0, 1]`.
     - Negative `delay_ms` / `jitter_ms` / `ttl_ms` / `duration_ms`: rejected (JSON negative `uint32` rejected by `protojson`; negative TTLs rejected explicitly).
     - Maximum delay/jitter: `MaxChaosDelayMs = 60_000` (60s), `MaxChaosJitterMs = 60_000` (60s).
     - HTTP fault status code: must be in `[100, 599]`.
     - `listen_addr` and `upstream_addr`: non-empty, no whitespace/`/`, valid `host:port` via `net.SplitHostPort` with port in `1..65535`.
     - Chaos TTL: non-negative and `<= 24h` (`MaxChaosTTL = 24 * time.Hour`).
     - Maximum routes per node: `MaxRoutesPerNode = 64` (updating an existing route at capacity remains allowed).

4. **Optional Bearer-Token Authentication**
   - Added optional auth across `aegis-hub`, `aegisctl`, and `aegisd`, **OFF by default** (empty token = current unauthenticated behavior).

5. **WebSocket Origin Allowlist (`hub-go/internal/httpapi/ws.go`)**
   - Replaced `InsecureSkipVerify: true` in `websocket.AcceptOptions` with `OriginPatterns`.
   - Default allowed origins: same-host (`r.Host == origin.Host`, handled by `coder/websocket`) plus localhost patterns `localhost`, `localhost:*`, `127.0.0.1`, `127.0.0.1:*`, `\[::1\]`, `\[::1\]:*`. Non-browser clients without an `Origin` header (e.g. `aegisctl top`) are allowed.
   - Added `--allowed-origins` (`AEGIS_ALLOWED_ORIGINS`), comma-separated, to extend the default allowlist.

6. **Agent-Side Chaos Policy Expiry (`proto/aegis/v1/control.proto`, `hub-go/internal/reconciler`, `agent-rust/src/proxy`)**
   - Added `uint64 expires_at_unix_ms = 6;` to `ChaosPolicy` in `proto/aegis/v1/control.proto` (0 = no expiry) and regenerated Go (`hub-go/gen/aegis/v1/control.pb.go`) and Rust (`agent-rust/build.rs`) bindings.
   - `reconciler.Engine.UpsertProxyRoute` sets `Chaos.ExpiresAtUnixMs` before persisting and pushing `ApplyState` whenever `chaosTTL > 0` and `Chaos.Enabled == true` (and resets it to `0` when no TTL is given).
   - `aegisd` checks `active_chaos` (`enabled && (expires_at_unix_ms == 0 || now_unix_ms < expires_at_unix_ms)`) on L4 TCP (`drop`, `latency`, `throttle`) and L7 HTTP (`drop`, `latency`, `http_fault`) proxy paths and logs local expiry when the deadline elapses, stopping fault injection locally even if `aegis-hub` dies.

---

## Final Flag Names and Defaults

### `aegis-hub` (`hub-go/cmd/aegis-hub/main.go`)

| Flag | Env Var | Default | Description |
|---|---|---|---|
| `-grpc-addr` | `AEGIS_GRPC_ADDR` | `127.0.0.1:9090` | gRPC TCP listen address |
| `-uds-path` | `AEGIS_UDS_PATH` | `""` | Optional gRPC Unix domain socket path |
| `-http-addr` | `AEGIS_HTTP_ADDR` | `127.0.0.1:8080` | HTTP/WS/Prometheus listen address |
| `-data-dir` | `AEGIS_DATA_DIR` | `./data/aegis-hub` | BadgerDB storage directory |
| `-in-memory` | — | `false` | Run BadgerDB purely in memory |
| `-metrics-ttl` | — | `24h` | BadgerDB TTL for 1s metric rollups |
| `-flows-ttl` | — | `6h` | BadgerDB TTL for proxy flow events |
| `-gc-interval` | — | `5m` | BadgerDB `RunValueLogGC(0.5)` interval |
| `-auth-token` | `AEGIS_AUTH_TOKEN` | `""` | Optional bearer token for HTTP/WS and gRPC (empty = disabled) |
| `-allowed-origins` | `AEGIS_ALLOWED_ORIGINS` | `""` | Comma-separated extra WebSocket origins extending same-host/localhost defaults |

*(Note: Go's `flag` package accepts both single-dash `-flag` and double-dash `--flag` forms.)*

### `aegisctl` (`hub-go/internal/ctl/root.go`)

| Global Flag | Env Var | Default | Description |
|---|---|---|---|
| `--hub` | `AEGIS_HUB_ADDR` | `127.0.0.1:9090` | `aegis-hub` gRPC address |
| `--http-hub` | `AEGIS_HTTP_ADDR` | `http://127.0.0.1:8080` | `aegis-hub` HTTP/WebSocket address |
| `--token` | `AEGIS_AUTH_TOKEN` | `""` | Bearer auth token sent on gRPC, HTTP, and WebSocket calls |
| `-o`, `--output` | — | `table` | Output format (`table` or `json`) |
| `-n`, `--node` | — | `""` | Target agent node ID |

### `aegisd` (`agent-rust/src/config.rs`)

| Flag | Env Var | Default | Description |
|---|---|---|---|
| `--node-id` | `AEGIS_NODE_ID` | `None` (system hostname) | Unique node identifier |
| `--hub-endpoint` | `AEGIS_HUB_ENDPOINT` | `http://127.0.0.1:9090` | Control plane gRPC endpoint |
| `--interval-ms` | `AEGIS_INTERVAL_MS` | `100` | Telemetry collection interval (ms) |
| `--ring-capacity` | `AEGIS_RING_CAPACITY` | `64` | Offline TelemetryFrame ring capacity |
| `--max-processes` | `AEGIS_MAX_PROCESSES` | `64` | Max processes per TelemetryFrame |
| `--flow-ring-capacity` | `AEGIS_FLOW_RING_CAPACITY` | `256` | ProxyFlowEvent ring capacity |
| `--cgroup-root` | `AEGIS_CGROUP_ROOT` | `/sys/fs/cgroup/aegis` | Root cgroup v2 directory |
| `--run-secs` | `AEGIS_RUN_SECS` | `None` | Optional self-shutdown duration (secs) |
| `--auth-token` | `AEGIS_AUTH_TOKEN` | `None` | Optional bearer token sent on gRPC calls |

---

## Auth Contract

When `aegis-hub` is started with `--auth-token <token>` (or `AEGIS_AUTH_TOKEN=<token>`, non-empty):
- **Comparison**: All token checks use `crypto/subtle.ConstantTimeCompare`.
- **HTTP `/api/v1/*`**: Requires header `Authorization: Bearer <token>` (case-insensitive `Bearer ` scheme). Missing/invalid token returns `401 Unauthorized` with `WWW-Authenticate: Bearer` and JSON body `{"error":"unauthorized"}`. CORS `OPTIONS` preflight passes through before auth.
- **WebSocket `/ws`**: Requires either `Authorization: Bearer <token>` header OR `?token=<token>` query parameter (for browser WebSocket clients). Missing/invalid token returns `401 Unauthorized` before WebSocket upgrade. Origin check also runs during upgrade (`403 Forbidden` on disallowed `Origin`).
- **HTTP `/healthz` (and `/metrics`)**: Remains open without authentication.
- **gRPC (`OperatorService`, `ControlService`, `TelemetryService`)**: Unary and stream server interceptors (`hub-go/internal/grpcapi/auth.go`) require incoming metadata key `authorization` containing `Bearer <token>` (or `<token>`). Missing/invalid token returns `codes.Unauthenticated`.
- **Clients**:
  - `aegisctl --token <token>` attaches `Authorization: Bearer <token>` on HTTP/WS calls and `authorization: Bearer <token>` metadata via `grpc.WithPerRPCCredentials` (works over plaintext local gRPC as well as TLS).
  - `aegisd --auth-token <token>` attaches `authorization: Bearer <token>` metadata on `TelemetryService.StreamTelemetry` and `ControlService.ConnectControl` calls.

---

## Anything Agy 2 Should Document / Follow Up On

- **Protobuf TypeScript bindings**: `ChaosPolicy` now has `uint64 expires_at_unix_ms = 6;` in `proto/aegis/v1/control.proto`. `make proto-ts` was not run by Agy 1 because `ui/` is outside Agy 1's writable path allowlist; run `make proto-ts` whenever `@aegis/core` needs `expiresAtUnixMs`.
- **Chaos validation bounds**: Document exact limits (`probability` in `[0, 1]`, `delay_ms`/`jitter_ms` in `0..60000`, HTTP `status_code` in `100..599`, `ttl_ms` in `0..86400000` / 24h, `host:port` required for listen/upstream, max 64 routes per node) if not already detailed in API docs.
- **Go version requirement**: `hub-go/go.mod` and `deploy/docker-compose.yml` are aligned on Go `1.27.4` (`golang:1.27.4-bookworm`).
- **Default loopback binding**: `aegis-hub` and `deploy/docker-compose.yml` bind/publish to `127.0.0.1` by default; remote/LAN deployments must pass `-http-addr :8080 -grpc-addr :9090` (ideally alongside `--auth-token` and `--allowed-origins`).

---

## Skipped / Left Unchanged & Why

- **`make proto-ts` / `ui/`**: Skipped because `ui/` is outside Agy 1's allowed edit paths.
- **`.github/workflows/ci.yml`**: Left unchanged because `actions/setup-go@v5` already resolves Go from `go-version-file: hub-go/go.mod`, and all CI checks (`make proto-check`, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `go vet ./...`, `go test -race ./...`) pass locally after the final code changes.
- **`deploy/systemd/aegis-hub.service` & `scripts/aegis-up.sh`**: Left unchanged as they explicitly pass `-grpc-addr :9090 -http-addr :8080` and were outside the requested Task 1 files (`main.go` and `docker-compose.yml`).
