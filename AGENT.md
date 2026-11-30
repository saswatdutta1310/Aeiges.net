# AGENT.md — Aegis-Net Master Engineering Specification

## 1. Project Identity & Environment
- **Project:** Aegis-Net — Distributed Linux Telemetry, L4/L7 Chaos Proxy, and Process Sandbox Platform.
- **Target Host:** Arch Linux (Kernel `7.3.6-arch1-1`, unified `cgroup2` at `/sys/fs/cgroup` with `nsdelegate,memory_recursiveprot`, `/proc/pressure/{cpu,io,irq,memory}` active).
- **Non-Negotiable Rule:** Zero toy abstractions, zero `TODO` stubs in core logic, zero unverified code. Every phase must compile cleanly, pass tests/linters, and be committed and pushed to GitHub before moving to the next task.

---

## 2. Strict Three-Plane Architecture

### Plane A: Data Plane (`agent-rust/` — Binary: `aegisd`)
- **Stack:** Rust (2021/2024 edition), `tokio`, `hyper`, `tonic`, `prost`, `nix`, `tikv-jemallocator`, `socket2`, `tracing`.
- **Memory Budget (<8 MB RSS):**
  - Use `tikv-jemallocator` configured with `background_thread:true,narenas:2,dirty_decay_ms:100,muzzy_decay_ms:100`.
  - Use a constrained Tokio runtime (2 worker threads for proxy I/O + dedicated timer/blocking handling for `/proc` scans).
  - Pre-allocate and reuse scratch `String` and `Vec<u8>` buffers (`File::read_to_string` into cleared buffers) for `/proc` reads. Never allocate per-PID on every 100ms tick.
- **Collectors (`src/collector/`):**
  - Parse `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, `/proc/pressure/{cpu,io,irq,memory}`, `/proc/net/tcp{,6}`, `/proc/self/statm`, and `/proc/[pid]/{stat,io,cmdline,cgroup}` at 100ms intervals.
  - Cache slow/immutable process metadata (`comm`, `cmdline`, `uid`, `sandbox_id`) keyed by `(pid, starttime_ticks)` so dead PIDs are evicted and live PIDs are not re-parsed unnecessarily.
- **Chaos Proxy (`src/proxy/`):**
  - Async L4 TCP splice and L7 Hyper HTTP/1.1+2 reverse proxy.
  - `DropFault` with `reset_connection = true` MUST use `socket2` `SO_LINGER { l_onoff: 1, l_linger: 0 }` to force an immediate kernel TCP `RST`.
  - Support header-targeted faults, probabilistic latency (`tokio::time::sleep` with jitter), HTTP status/body aborts, and async token-bucket rate limiting.
  - Emit `ProxyFlowEvent` into a bounded ring buffer and maintain compact latency histograms (`p50`, `p95`, `p99`) per route.
- **Process Sandbox (`src/sandbox/`):**
  - Create `/sys/fs/cgroup/aegis/<sandbox_id>/` and write `memory.max`, `memory.high`, `cpu.max`, and `pids.max` **before** spawning the child.
  - Use `nix::sched::clone` directly (NOT `tokio::process::Command` + `pre_exec` + `unshare(CLONE_NEWPID)`) with `CloneFlags` (`CLONE_NEWPID | CLONE_NEWUTS | CLONE_NEWIPC | CLONE_NEWNS`) and an `eventfd`/pipe synchronization barrier so `aegisd` writes the child PID into `cgroup.procs` **before** the child calls `execve()`.
  - Reap zombie grandchildren properly if acting as PID 1 supervisor.
- **Transport (`src/transport/`):**
  - Bounded offline `VecDeque<TelemetryFrame>` (capacity 64); drop oldest frame and increment `dropped_frames` when hub is unreachable.
  - Support both Unix Domain Sockets (`unix:///run/aegis/aegisd.sock`) and TCP gRPC (`tonic`).

### Plane B: Control Plane & CLI (`hub-go/` — Binaries: `aegis-hub`, `aegisctl`)
- **Stack:** Go 1.24+, `google.golang.org/grpc`, `github.com/dgraph-io/badger/v4`, `github.com/spf13/cobra`, `github.com/coder/websocket`.
- **Storage Hot/Cold Split (`internal/store/`):**
  - **Hot Path (RAM):** `atomic.Pointer[TelemetryFrame]` per node for zero-lock WebSocket snapshots and `aegisctl top`.
  - **Cold Path (BadgerDB):** Persist 1s host rollups, `ProxyFlowEvent` logs, `SandboxStatus` transitions, and `DesiredState` using big-endian `uint64` timestamp keys (`flow/<node>/<unix_ns_be>`), BadgerDB TTLs, and a background `RunValueLogGC(0.5)` ticker.
- **Non-Blocking Fan-Out Broker (`internal/broker/`):**
  - Each subscriber gets a bounded channel (`cap = 64`). Publish using non-blocking `select { case sub.ch <- msg: default: sub.dropped.Add(1) }`. Slow UI clients must NEVER backpressure `StreamTelemetry`.
- **Reconciler (`internal/reconciler/`):**
  - Sort `proxy_routes` and `sandboxes` canonically, compute SHA-256 `config_hash`, and increment `generation` only on actual state drift.
  - Support auto-reverting chaos rule TTLs (`expires_at_ns`) so injected faults automatically clean up after their duration expires.
  - Re-sync immediately if an agent connects with `applied_config_hash != desired.config_hash`.
- **HTTP/WS & Metrics (`internal/httpapi/`):**
  - Expose `/ws` (binary Protobuf frames by default, `?format=json` optional), `/api/v1/*`, `/metrics` (Prometheus text exposition), and `/healthz`.

### Plane C: Presentation Plane (`ui/` — `pnpm` Monorepo)
- **Stack:** `pnpm` workspaces, TypeScript/JavaScript, React 19, Vite, `@tanstack/react-virtual`, `uplot`, `@xyflow/react` (React Flow), `ink` (React Ink TUI).
- **Shared Core (`packages/core/` — `@aegis/core`):**
  - Auto-reconnecting WebSocket client with exponential backoff, binary Protobuf decoding, and pre-allocated `Float64Array` ring buffers (length 600 = 60s @ 10Hz) to eliminate GC pauses.
- **Web Console (`apps/web/`):**
  - Interactive service/chaos topology graph (React Flow) where clicking an edge opens a live chaos fault drawer.
  - Virtualized 60fps Linux process table (`@tanstack/react-virtual`).
  - High-frequency `<canvas>` charts (`uPlot`) updated imperatively via `setData()` without React re-render cascades.
- **Terminal UI (`apps/tui/`):**
  - Keyboard-driven terminal dashboard built with **React Ink**, reusing `@aegis/core` hooks (`Overview`, `Processes`, `Flows`, `Sandboxes` views).

---

## 3. Coding, Verification & Git Discipline
- **Error Handling:** `thiserror` / `anyhow` in Rust; wrapped errors (`fmt.Errorf("...: %w", err)`) and `context.Context` propagation in Go. Graceful `SIGTERM`/`SIGINT` shutdown across all binaries.
- **Git Workflow:** After completing every task, run formatting/linters/builds (`cargo check`, `go vet ./...`, `pnpm build`), update `README.md` or status if applicable, and execute:
  `git add -A && git commit -m "<conventional-commit>" && git push origin main`
