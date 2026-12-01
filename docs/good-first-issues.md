# Good First Issues

Looking to make your first contribution to **Aegis-Net**? Below are 5 well-scoped starter tasks grounded in the current codebase. Please check [CONTRIBUTING.md](../CONTRIBUTING.md) for build and test instructions before opening a PR.

---

## 1. Expand `/proc/net/tcp{,6}` parser unit tests (`agent-rust`)

- **Files:** `agent-rust/src/collector/proc_net.rs`
- **Context:** `proc_net.rs` currently has one unit test (`parses_loopback_ipv4_hex`) covering IPv4 loopback, `TcpState::Listen`, and `parse_socket_inode`. Functions like `parse_ipv6_hex`, `parse_queues`, `parse_addr_port`, and most `parse_tcp_state` variants (`0x01`–`0x0B`) have no unit tests yet.
- **Task:**
  1. Extract line parsing from `parse_proc_net_table` into a pure helper (e.g. `parse_proc_net_line`) so fixture lines can be tested without reading `/proc`.
  2. Add unit tests covering IPv6 hex decoding, queue hex parsing (`tx:rx`), all `TcpState` codes, and truncated/malformed input lines.
- **Verify:** `cd agent-rust && cargo test`

---

## 2. Add unit tests for web formatting and latency helpers (`ui/apps/web`)

- **Files:** `ui/apps/web/src/utils.js`, `ui/apps/web/src/utils.test.mjs`
- **Context:** `ui/apps/web/src/utils.test.mjs` currently only checks that component source files exist on disk. Pure functions in `utils.js` (`formatBytes`, `formatDurationNs`, `formatUptime`, `p95LatencyNs`, `computeRouteRps`, `faultBadgeText`) have no assertions yet.
- **Task:**
  1. Add `node:test` cases in `ui/apps/web/src/utils.test.mjs` covering edge cases (`0`, `NaN`, `undefined`, large byte counts, empty flow lists) for each helper in `utils.js`.
  2. Verify `p95LatencyNs` and `computeRouteRps` filter accurately by `routeId`.
- **Verify:** `cd ui && pnpm --filter @aegis/web test` (can be run on Linux, macOS, or Windows).

---

## 3. Add a `--watch` flag to `aegisctl nodes ls` (`hub-go`)

- **Files:** `hub-go/internal/ctl/nodes.go`, `hub-go/internal/ctl/ctl_test.go`
- **Context:** `newNodesListCmd` in `hub-go/internal/ctl/nodes.go` queries `OperatorService.ListNodes` once and exits.
- **Task:**
  1. Add a `--watch` (`-w`) boolean flag and `--interval` duration flag (default `2s`) to `aegisctl nodes ls` so operators can poll node status continuously until Ctrl+C (`cmd.Context().Done()`).
  2. Reuse the existing `newTabWriter` formatting (and support `--output json` newline-delimited frames).
  3. Add a unit test in `hub-go/internal/ctl/ctl_test.go` verifying flag parsing and clean cancellation on context cancel.
- **Verify:** `cd hub-go && go test -race ./internal/ctl/...`

---

## 4. Improve gRPC `InvalidArgument` error messages in `aegisctl` (`hub-go`)

- **Files:** `hub-go/internal/ctl/chaos.go`, `hub-go/internal/ctl/sandbox.go`, `hub-go/internal/ctl/ctl_test.go`
- **Context:** When `aegis-hub` rejects invalid chaos or sandbox parameters (e.g. out-of-range probability or malformed `host:port`), `aegisctl` currently surfaces the raw gRPC error string (`rpc error: code = InvalidArgument desc = ...`).
- **Task:**
  1. Add a small helper in `hub-go/internal/ctl/` using `google.golang.org/grpc/status` to extract `st.Message()` for `codes.InvalidArgument`, `codes.Unauthenticated`, and `codes.NotFound`, and add actionable hints (e.g. pointing to `--token` on `Unauthenticated`).
  2. Add unit tests in `hub-go/internal/ctl/ctl_test.go` asserting clean, user-friendly error formatting.
- **Verify:** `cd hub-go && go test -race ./internal/ctl/...`

---

## 5. Add edge-case unit tests for `Float64RingBuffer` & `TelemetryRingSet` (`ui/packages/core`)

- **Files:** `ui/packages/core/src/buffers/ring.ts`, `ui/packages/core/src/core.test.ts`
- **Context:** `ui/packages/core/src/core.test.ts` tests basic ring wrapping and frame ingestion, leaving `Float64RingBuffer.stats()`, `clear()`, `get()` out-of-bounds behavior, and missing-host frames in `TelemetryRingSet.pushFrame()` untested.
- **Task:**
  1. Add tests for `Float64RingBuffer` constructor validation (`RangeError` on `<= 0` or non-integer capacity), `get()` returning `NaN` out of bounds, `clear()` resetting length/stats, and `stats()` min/max/avg/last calculations.
  2. Add tests for `TelemetryRingSet.pushFrame()` when `frame.host` is `undefined` or `memAvailableBytes > memTotalBytes`.
- **Verify:** `cd ui && pnpm --filter @aegis/core build && pnpm --filter @aegis/core test`
