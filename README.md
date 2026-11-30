# Aegis-Net

**Aegis-Net** is a distributed Linux telemetry collector, L4/L7 chaos reverse proxy, and namespace/`cgroups v2` process sandbox platform modeled after Cilium Hubble, Envoy, and Vector.

## Architecture

```text
+-------------------------------------------------------------------+
| Presentation Plane (ui/)                                          |
|   apps/web (React 19, React Flow, uPlot, @tanstack/react-virtual) |
|   apps/tui (React Ink keyboard dashboard)                         |
|   packages/core (@aegis/core WS client + Float64Array ring bufs)  |
+---------------------------------+---------------------------------+
                                  | WebSocket (binary Protobuf / JSON)
                                  v
+-------------------------------------------------------------------+
| Control Plane & CLI (hub-go/)                                     |
|   aegis-hub : gRPC ingestion, non-blocking pub/sub fan-out,       |
|               BadgerDB LSM hot/cold store, SHA-256 reconciler     |
|   aegisctl  : Cobra operator CLI                                  |
+---------------------------------+---------------------------------+
                                  | Bidirectional gRPC / UDS (tonic)
                                  v
+-------------------------------------------------------------------+
| Data Plane (agent-rust/)                                          |
|   aegisd    : <8 MB RSS daemon (tikv-jemallocator)                |
|               - /proc & PSI 100ms kernel collector                |
|               - L4/L7 Hyper/Tokio chaos proxy (RST/delay/503/BW)  |
|               - nix::sched::clone namespaces + cgroups v2 sandbox |
+-------------------------------------------------------------------+
```

## Repository Layout

- `proto/aegis/v1/` — Shared Protobuf v3 contracts (`telemetry.proto`, `control.proto`)
- `agent-rust/` — Rust Data Plane daemon (`aegisd`)
- `hub-go/` — Go Control Plane (`aegis-hub`) and Operator CLI (`aegisctl`)
- `ui/` — `pnpm` monorepo (`@aegis/core`, `apps/web`, `apps/tui`)
- `deploy/` — `systemd` units and Linux deployment manifests

## Quickstart

```bash
# Inspect all build targets
make help

# Validate Protobuf contracts
make proto-check

# Install Go protoc plugins (protoc-gen-go, protoc-gen-go-grpc)
make tools

# Generate language bindings
make proto

# Build & test all planes
make build
make test
```

## Project Status

- [x] **Task 0 / Phase 1:** Monorepo scaffold, [AGENT.md](AGENT.md) engineering spec, root `Makefile`, and `aegis.v1` Protobuf contracts.
- [ ] **Phase 2:** Rust `/proc` & PSI collector + `tonic` gRPC/UDS telemetry streamer (`aegisd`).
- [ ] **Phase 3:** Go gRPC ingestion hub + BadgerDB store + non-blocking WebSocket fan-out broker (`aegis-hub`).
- [ ] **Phase 4:** Rust L4/L7 chaos proxy + `cgroups v2` / namespace sandbox + Go reconciler.
- [ ] **Phase 5:** Go `aegisctl` CLI + `@aegis/core` + React Web Console + React Ink TUI.
