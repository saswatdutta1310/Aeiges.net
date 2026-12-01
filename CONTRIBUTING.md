# Contributing to Aegis-Net

Thank you for your interest in contributing to **Aegis-Net**! Whether you are fixing a `/proc` parser edge case, adding a test to `hub-go`, or improving the web/terminal UI, this guide covers how to build, test, and submit changes.

Looking for a starter task? Check [docs/good-first-issues.md](docs/good-first-issues.md).

## Prerequisites

- **Linux (for `agent-rust`):** Unified `cgroups v2` (`/sys/fs/cgroup`) and PSI (`/proc/pressure/*`). Contributors on macOS or Windows can still develop and test `ui/` (including `?demo=1` browser demo mode) and most `hub-go/` unit tests.
- **Rust:** Stable toolchain (`cargo`, `rustfmt`, `clippy`)
- **Go:** `1.27.4` (matching `hub-go/go.mod`)
- **Protobuf:** `protoc` (`protobuf-compiler`) plus Go codegen plugins (`make tools`)
- **UI:** Node.js `>= 20` (CI uses `22`) and `pnpm` (`10.x`)

## Repository Layout

- `proto/aegis/v1/` — Shared Protobuf v3 contracts (`telemetry.proto`, `control.proto`)
- `agent-rust/` — Rust data-plane daemon (`aegisd`)
- `hub-go/` — Go control-plane hub (`aegis-hub`) and operator CLI (`aegisctl`)
- `ui/` — `pnpm` monorepo (`packages/core`, `apps/web`, `apps/tui`)
- `deploy/` — `systemd` unit files and Docker Compose setup
- `docs/` — Documentation and starter task guide

## Building Each Component

### Protobuf Contracts

Validate `.proto` schemas and regenerate Go/TypeScript bindings when changing `proto/`:

```bash
make proto-check
make tools   # installs protoc-gen-go and protoc-gen-go-grpc (once)
make proto
```

### Rust Data Plane (`agent-rust`)

```bash
cd agent-rust
cargo build
# Release binary (also used by Go E2E tests):
cargo build --release
```

### Go Control Plane & CLI (`hub-go`)

```bash
cd hub-go
go build -trimpath -o bin/aegis-hub ./cmd/aegis-hub
go build -trimpath -o bin/aegisctl ./cmd/aegisctl
```

### Presentation Plane (`ui`)

```bash
cd ui
pnpm install --frozen-lockfile
pnpm -r build
```

To run the web dashboard locally without a Linux backend:

```bash
cd ui && pnpm --filter @aegis/web dev
# Open http://127.0.0.1:5173/?demo=1
```

## Running Tests & Linters

Run the same checks enforced by `.github/workflows/ci.yml`:

```bash
# Protobuf schema check
make proto-check

# Rust formatting, clippy, and tests
cd agent-rust
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test

# Go vet and race-enabled tests (build release aegisd first for E2E tests)
cd ../hub-go
go vet ./...
go test -race -v ./...

# UI build, typecheck, and tests
cd ../ui
pnpm -r build
pnpm -r typecheck
pnpm -r test
```

## Commit Style

We use Conventional Commits (`<type>(<scope>): <Subject>`):

- Types: `feat`, `fix`, `ref`, `perf`, `docs`, `test`, `build`, `ci`, `chore`
- Common scopes: `agent`, `hub`, `ctl`, `ui`, `ui-web`, `ui-tui`, `proto`, `docs`
- Keep the subject line imperative, capitalized, without a trailing period, and under 70 characters (e.g. `fix(agent): Handle missing PSI files gracefully`).

## Pull Request Checklist

Before opening a pull request, verify:

- [ ] Your changes build cleanly (`make build` or the affected component builds)
- [ ] All relevant tests pass (`cargo test`, `go test -race ./...`, `pnpm -r test`)
- [ ] Formatting and lint checks pass (`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `go vet ./...`, `pnpm -r typecheck`)
- [ ] Generated bindings (`make proto`) are updated if `proto/` was modified
- [ ] Documentation (`README.md` / flags / docs) is updated if CLI flags, env vars, or API behavior changed
- [ ] Each PR focuses on one well-scoped change with clear testing notes
