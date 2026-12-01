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
|   aegisctl  : Cobra operator CLI                                  |
+---------------------------------+---------------------------------+
                                  | Bidirectional gRPC / UDS (tonic)
                                  v
+-------------------------------------------------------------------+
| Data Plane (agent-rust/)                                          |
|   aegisd    : Release binary (~3.8 MiB) with tikv-jemallocator    |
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

## Measured v1.0 Benchmarks (Arch Linux `7.3.6-arch1-1`)

Measured locally with release `aegisd` (`--interval-ms 100`) and `aegis-hub` (BadgerDB disk-backed) wired over gRPC, driving 1,000 concurrent HTTP requests across 4 client threads through an `aegisd` L7 HTTP proxy route (`127.0.0.1:18088 -> 127.0.0.1:19001`):

| Component / Metric | Measured Result | Notes |
| --- | --- | --- |
| `aegisd` binary size (release) | **3.82 MiB** (4,002,768 B) | `tikv-jemallocator`, 2-thread Tokio runtime |
| `aegisd` RSS (startup / connected idle) | **5.72 MiB** / **6.81 MiB** | `VmRSS` / `agentRssBytes` under `<8 MiB` target |
| `aegisd` RSS & CPU under 2.6k RPS L7 load | **9.06 MiB** / **0.130s CPU** | 33.86% of 1 core during 0.384s burst |
| `aegisd` L7 HTTP proxy throughput | **2,604.3 req/s** (1000/1000 OK) | Live HTTP `503` chaos injection verified (`appliedGen=2`) |
| `aegis-hub` RSS (gRPC + HTTP/WS + BadgerDB) | **27.97 MiB** (28,640 KiB) | 0.00s CPU overhead during proxy burst |

## Quickstart

### 1. Build Binaries & Protobuf Bindings

```bash
# Install protoc Go plugins (once) and generate Go/TS bindings
make tools
make proto

# Build Rust agent, Go hub, and UI workspace
make build-agent
make build-hub
cd ui && pnpm install && pnpm -r build
```

### 2. Run Control Plane (`aegis-hub`) & Data Plane (`aegisd`)

```bash
# Terminal 1: Start Go Control Plane Hub (gRPC :9090, HTTP/WS/Metrics :8080)
./hub-go/bin/aegis-hub \
  -grpc-addr 127.0.0.1:9090 \
  -http-addr 127.0.0.1:8080 \
  -data-dir ./data/aegis-hub

# Terminal 2: Start Rust Data Plane Daemon (requires root/delegated cgroup2 for sandboxes)
./agent-rust/target/release/aegisd \
  --node-id node-1 \
  --hub-endpoint http://127.0.0.1:9090 \
  --interval-ms 100
```

### 3. Launch Web Console (`@aegis/web`) & Terminal Dashboard (`@aegis/tui`)

```bash
# Web Console (Vite dev server on http://127.0.0.1:5173, proxying /api and /ws -> :8080)
cd ui && pnpm --filter @aegis/web dev

# Terminal UI (React Ink; keys: [1-4] tabs, [/] filter, [c] chaos modal, [q] quit)
node ui/apps/tui/dist/index.js --hub http://127.0.0.1:8080
```

### 4. Operator CLI (`aegisctl`)

```bash
# Build & run operator CLI (when cmd/aegisctl is built)
make build-ctl
./hub-go/bin/aegisctl --hub 127.0.0.1:9090 nodes list
```

## Production Deployment

### Systemd (`deploy/systemd/`)

`deploy/systemd/aegisd.service` sets `Delegate=yes`, `CPUAccounting=yes`, `MemoryAccounting=yes`, and `TasksAccounting=yes` so `aegisd` owns `/sys/fs/cgroup/aegis/*` under Linux unified `cgroup2`.

```bash
sudo install -m 0755 hub-go/bin/aegis-hub /usr/local/bin/aegis-hub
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
make test-agent
make test-hub
cd ui && pnpm --filter @aegis/core test && pnpm --filter @aegis/tui test && pnpm --filter @aegis/web build
```

## Project Status

- [x] **Phase 1:** Monorepo scaffold, [AGENT.md](AGENT.md) engineering spec, root `Makefile`, and `aegis.v1` Protobuf contracts.
- [x] **Phase 2:** Rust `/proc` & PSI collector + `tonic` gRPC/UDS telemetry streamer (`aegisd`).
- [x] **Phase 3:** Go gRPC ingestion hub + BadgerDB tiered store + non-blocking WebSocket fan-out broker (`aegis-hub`).
- [x] **Phase 4:** Rust L4/L7 chaos proxy + `cgroups v2` / namespace sandbox + Go SHA-256 reconciler & chaos TTL timers.
- [x] **Phase 5:** `@aegis/core` binary WS/ring-buffer SDK, React Ink TUI (`apps/tui`), React 19 Web Console (`apps/web`), `systemd`/Docker deployments, and v1.0 benchmarks.
