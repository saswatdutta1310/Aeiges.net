# Aegis-Net

**Aegis-Net** is a distributed Linux telemetry collector, L4/L7 chaos reverse proxy, and namespace/`cgroups v2` process sandbox platform modeled after Cilium Hubble, Envoy, and Vector.

## Architecture

```text
+-------------------------------------------------------------------+
| Presentation Plane (ui/)                                          |
|   apps/web : React 19, Vite, @xyflow/react chaos topology,        |
|              imperative uPlot <canvas> charts, @tanstack/react-   |
|              virtual 60fps process table                          |
|   apps/tui : React Ink keyboard-driven terminal dashboard         |
|   packages/core (@aegis/core):                                    |
|              Auto-reconnecting binary Protobuf WS client +        |
|              zero-GC Float64Array ring buffers (600 samples)      |
+---------------------------------+---------------------------------+
                                  | WebSocket (/ws binary Protobuf or ?format=json)
                                  | + REST (/api/v1/*) + /metrics (Prometheus)
                                  v
+-------------------------------------------------------------------+
| Control Plane & CLI (hub-go/)                                     |
|   aegis-hub : Bidirectional gRPC ingestion (TelemetryService,     |
|               ControlService, OperatorService), lock-free         |
|               atomic.Pointer snapshot store + cap-64 pub/sub,     |
|               BadgerDB LSM tiered store (1s rollups, flows,       |
|               TTL + RunValueLogGC), SHA-256 reconciler + chaos TTL|
|   aegisctl  : Cobra operator CLI (nodes, top, chaos, sandbox)     |
+---------------------------------+---------------------------------+
                                  | Bidirectional gRPC / UDS (tonic)
                                  v
+-------------------------------------------------------------------+
| Data Plane (agent-rust/)                                          |
|   aegisd    : Release binary (<8 MiB RSS) with tikv-jemallocator  |
|               - 100ms /proc & PSI (/proc/pressure/*) collector    |
|               - Async L4 TCP splice & L7 Hyper chaos proxy        |
|                 (SO_LINGER TCP RST, jittered latency, 503, rate)  |
|               - nix::sched::clone namespaces + cgroups v2 sandbox |
+-------------------------------------------------------------------+
```

## Repository Layout

- `proto/aegis/v1/` — Shared Protobuf v3 contracts (`telemetry.proto`, `control.proto`)
- `agent-rust/` — Rust Data Plane daemon (`aegisd`)
- `hub-go/` — Go Control Plane (`aegis-hub`) and Operator CLI (`aegisctl`)
- `ui/` — `pnpm` monorepo (`@aegis/core`, `apps/web`, `apps/tui`)
- `deploy/` — `systemd` units (`Delegate=yes` for `cgroup2`) and `docker-compose.yml`
- `.github/workflows/ci.yml` — Automated Rust (`clippy` + `test` + release), Go (`vet` + `-race` + E2E), UI, and Protobuf CI

## Measured v1.0.0 Verification (Arch Linux `7.3.6-arch1-1`)

Verified live on Linux `7.3.6-arch1-1` (unified `cgroup2` + `/proc/pressure/*`) with release `aegisd` connected over Unix Domain Socket (`unix:///tmp/aegis-live-hub.sock`) to `aegis-hub`, and driven by `aegisctl` + `hub-go/tests/e2e_chaos_test.go`:

| Component / Metric | Measured Result | Notes |
| --- | --- | --- |
| `aegisd` RSS (10Hz UDS streaming idle) | **7.30–7.41 MiB** (`7,704,576 B`) | `tikv-jemallocator` (`thp:never`, `narenas:2`), 2-worker Tokio runtime |
| `aegisd` `VmRSS` under active HTTP proxy load | **7.84 MiB** (`8,032 KiB`) | `RssAnon: 2,300 KiB`, `RssFile: 5,732 KiB` (`<8 MiB` target met) |
| `aegisd` `VmRSS` after `cgroups v2` sandbox lifecycle | **7.56 MiB** (`7,740 KiB`) | `memory.max`, `cpu.max`, `pids.max` + `cgroup.kill` cleanup verified |
| E2E HTTP p95 (baseline) | **343.31 µs** | Measured across 20 requests through `aegisd` L7 Hyper proxy |
| E2E HTTP p95 (`100ms` latency fault via `aegisctl`) | **104.04 ms** | Within `100ms ± 15ms` SLA (`--ttl 1500ms`) |
| E2E HTTP p95 (post-TTL auto-revert) | **337.96 µs** | Automatic hub-side rollback verified |

## Quickstart

### 1. Build Binaries & Protobuf Bindings

```bash
# Install protoc Go plugins (once) and generate Go/Rust/TS bindings
make tools
make proto

# Build Rust agent, Go hub, Go CLI, and UI workspace
make build
```

### 2. Run Control Plane (`aegis-hub`) & Data Plane (`aegisd`)

```bash
# Terminal 1: Start Go Control Plane Hub (gRPC :9090, UDS, HTTP/WS/Metrics :8080)
./hub-go/bin/aegis-hub \
  -grpc-addr 127.0.0.1:9090 \
  -uds-path /tmp/aegis-hub.sock \
  -http-addr 127.0.0.1:8080 \
  -data-dir ./data/aegis-hub

# Terminal 2: Start Rust Data Plane Daemon (over UDS or TCP 127.0.0.1:9090)
./agent-rust/target/release/aegisd \
  --node-id node-1 \
  --hub-endpoint unix:///tmp/aegis-hub.sock \
  --interval-ms 100
```

### 3. Operator CLI (`aegisctl`)

```bash
# List connected nodes
./hub-go/bin/aegisctl --hub 127.0.0.1:9090 nodes ls

# Stream live 10Hz telemetry from hub WebSocket
./hub-go/bin/aegisctl --hub 127.0.0.1:9090 --http-hub http://127.0.0.1:8080 top node-1

# Inject a 100ms HTTP proxy latency fault with 60s auto-revert TTL
./hub-go/bin/aegisctl --hub 127.0.0.1:9090 chaos set \
  --node node-1 --route api --listen 127.0.0.1:18080 --upstream 127.0.0.1:8081 \
  --delay 100ms --ttl 60s

# Launch and manage a cgroups v2 + namespace sandbox
./hub-go/bin/aegisctl --hub 127.0.0.1:9090 sandbox create \
  --node node-1 --id worker-1 --mem 128M --cpu 50000 --isolate-pid -- /bin/sleep 60
./hub-go/bin/aegisctl --hub 127.0.0.1:9090 sandbox ls --node node-1
```

### 4. Launch Web Console (`@aegis/web`) & Terminal Dashboard (`@aegis/tui`)

```bash
# Web Console (Vite dev server on http://127.0.0.1:5173, proxying /api and /ws -> :8080)
cd ui && pnpm --filter @aegis/web dev

# Terminal UI (React Ink; keys: [1-4] tabs, [/] filter, [c] chaos modal, [q] quit)
node ui/apps/tui/dist/index.js --hub http://127.0.0.1:8080
```

## Production Deployment

### Systemd (`deploy/systemd/`)

`deploy/systemd/aegisd.service` sets `Delegate=yes`, `CPUAccounting=yes`, `MemoryAccounting=yes`, and `TasksAccounting=yes` so `aegisd` owns `/sys/fs/cgroup/aegis/*` under Linux unified `cgroup2`.

```bash
sudo install -m 0755 hub-go/bin/aegis-hub /usr/local/bin/aegis-hub
sudo install -m 0755 hub-go/bin/aegisctl /usr/local/bin/aegisctl
sudo install -m 0755 agent-rust/target/release/aegisd /usr/local/bin/aegisd
sudo useradd --system --no-create-home --shell /usr/sbin/nologin aegis || true
sudo cp deploy/systemd/aegis-hub.service deploy/systemd/aegisd.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now aegis-hub aegisd
```

### Docker Compose (`deploy/docker-compose.yml`)

```bash
docker compose -f deploy/docker-compose.yml up -d
```

- Web Console: `http://127.0.0.1:5173`
- Hub HTTP / WebSocket / Prometheus: `http://127.0.0.1:8080` (`/ws`, `/api/v1/*`, `/metrics`, `/healthz`)
- Hub gRPC Ingestion & Operator API: `127.0.0.1:9090`

## Verification

```bash
make proto-check
make test
```

## Project Status

- [x] **Phase 1:** Monorepo scaffold, [AGENT.md](AGENT.md) engineering spec, root `Makefile`, and `aegis.v1` Protobuf contracts.
- [x] **Phase 2:** Rust `/proc` & PSI collector + `tonic` gRPC/UDS telemetry streamer (`aegisd`).
- [x] **Phase 3:** Go gRPC ingestion hub + BadgerDB tiered store + non-blocking WebSocket fan-out broker (`aegis-hub`).
- [x] **Phase 4:** Rust L4/L7 chaos proxy + `cgroups v2` / namespace sandbox + Go SHA-256 reconciler & chaos TTL timers.
- [x] **Phase 5:** `aegisctl` operator CLI, `@aegis/core`, React Ink TUI (`apps/tui`), React 19 Web Console (`apps/web`), GitHub Actions CI, and `v1.0.0` release.
