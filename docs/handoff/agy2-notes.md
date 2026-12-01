# Agy 2 Handoff Notes

## What Was Built

1. **MIT License (`LICENSE`)**
   - Added MIT License for Saswat Dutta (2026).

2. **In-Browser Demo Mode (`@aegis/core` & `@aegis/web`)**
   - Added `DemoTelemetrySource` in `ui/packages/core/src/demo/simulator.ts` producing 3 simulated Linux nodes (`edge-fra-01`, `compute-iad-02`, `ingress-sin-03`) at 10 Hz with smoothly wandering CPU, memory, load, and PSI metrics, process lists, TCP sockets, 2–3 proxy routes per node with live RPS/p95 flow events, and `cgroups v2` sandboxes (`agentHealth.rssBytes < 8 MiB`).
   - Integrated `demo` and `demoTickMs` options into `AegisTelemetryStore` (`ui/packages/core/src/store/telemetryStore.ts`), reusing existing `TelemetryRingSet` (`Float64Array`) and store APIs without changing real-hub behavior.
   - Pre-seeds 60 historical ticks on startup so charts and p95 latencies render immediately.
   - Supports live chaos injection (latency, jitter, HTTP abort, packet drop/RST, throttle), route upsert/delete, and sandbox create/signal/delete in demo mode. Injecting chaos spikes simulated latency/error flows immediately, turns the route red in `TopologyGraph`, and automatically reverts after the selected TTL.
   - Enabled via `?demo=1` (or `VITE_AEGIS_DEMO=1`), with a visible `DEMO MODE` banner in `ui/apps/web/src/App.jsx` and a one-click `Launch Browser Demo (?demo=1)` button in the stream error banner.

3. **Hub URL & Auth Token Support (`@aegis/core`, `@aegis/web`, `@aegis/tui`)**
   - Added `HubApiError` in `ui/packages/core/src/api/hubClient.ts` and `authToken` support in both `HubApiClient` (`Authorization: Bearer <token>`) and `AegisWsClient` / `buildWsUrl` (`?token=<token>`).
   - Added `reconfigure()` on `AegisTelemetryStore` and a **Hub ⚙** settings bar in `ui/apps/web/src/App.jsx` for Hub URL and optional Bearer auth token, persisted in `localStorage` wrapped in `try/catch`.
   - Added clear error banners for HTTP `401` (with quick `Configure Auth Token` action) and HTTP `400` validation errors in `TopologyGraph.jsx` (without silently clamping out-of-range chaos form inputs).
   - Added `--token` / `AEGIS_AUTH_TOKEN` support to `ui/apps/tui/src/index.tsx`.

4. **GitHub Pages Demo Deployment (`.github/workflows/pages.yml` & `vite.config.ts`)**
   - Added `VITE_BASE_PATH` support in `ui/apps/web/vite.config.ts` so Vite builds cleanly for repo sub-paths (e.g., `/Aeiges.net/`).
   - Added `.github/workflows/pages.yml` building `@aegis/core` and `@aegis/web` with `VITE_AEGIS_DEMO=1` and deploying to GitHub Pages.

5. **Documentation & Community Files**
   - Rewrote `README.md` with alpha warning box, browser demo instructions, Linux Quickstart, architecture diagram, feature list, verified CLI/env configuration tables (including `-auth-token` and `-allowed-origins`), security notes, honest single-machine Arch Linux benchmarks, and roadmap.
   - Added `CONTRIBUTING.md`, `SECURITY.md` (explicitly noting the sandbox is not a security boundary), `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/feature_request.yml`, and `docs/good-first-issues.md` (5 codebase-grounded starter tasks).

6. **Release Workflow (`.github/workflows/release.yml`)**
   - Added tag-triggered (`v*`) release workflow building `aegisd` (`linux/x86_64` and `linux/aarch64` via `gcc-aarch64-linux-gnu`), `aegis-hub` and `aegisctl` (`linux/amd64` and `linux/arm64` with `CGO_ENABLED=0`), and `aegis-web-<tag>.zip`, plus `SHA256SUMS.txt` attached to a GitHub Release.

## How to Run the Demo

- **Hosted (GitHub Pages):** Enable GitHub Pages from GitHub Actions in repository settings, then visit `https://saswatdutta1310.github.io/Aeiges.net/` (demo mode is on by default).
- **Local (no backend / macOS / Windows / Linux):**
  ```bash
  cd ui
  pnpm install
  pnpm --filter @aegis/web dev
  ```
  Open `http://127.0.0.1:5173/?demo=1`. Click **Try Chaos Injection** (or **Topology** tab) -> click any proxy route -> click **Apply Chaos** to see latency/errors spike, the route turn red, and automatic rollback after the TTL expires.

## Backend Notes for Agy 1

- **No blocking backend changes required:** `hub-go/internal/httpapi/server.go` already supports `Authorization: Bearer`, `/ws?token=`, `Access-Control-Allow-Headers: Content-Type, Authorization`, JSON HTTP 400 validation errors, and `--allowed-origins`.
- **Optional follow-up:** Commit `e5bf223` added `expires_at_unix_ms = 6` to `ChaosPolicy` in `proto/aegis/v1/control.proto`. Existing TS bindings decode frames cleanly without it, and `make proto-ts` can be run whenever we want `expiresAtUnixMs` exposed in `@aegis/core`.
