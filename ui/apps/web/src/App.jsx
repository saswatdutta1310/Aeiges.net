import React, { useEffect, useState } from "react";
import { useAegisSelector, useAegisStore } from "@aegis/core";
import { FlowStream } from "./components/FlowStream";
import { ProcessTable } from "./components/ProcessTable";
import { SandboxPanel } from "./components/SandboxPanel";
import { TelemetryCharts } from "./components/TelemetryCharts";
import { TopologyGraph } from "./components/TopologyGraph";
import { formatBytes, formatRemainingTtl, formatUptime } from "./utils";

const TABS = [
  { id: "overview", label: "Observatory" },
  { id: "topology", label: "Topology" },
  { id: "processes", label: "Processes" },
  { id: "flows", label: "Flows" },
  { id: "sandboxes", label: "Sandboxes" },
];

const KpiStrip = React.memo(function KpiStrip() {
  const store = useAegisStore();
  const selectedNodeId = useAegisSelector((s) => s.selectedNodeId);
  const desiredState = useAegisSelector((s) =>
    s.selectedNodeId ? s.desiredByNode[s.selectedNodeId] : undefined,
  );
  const activeTTLs = useAegisSelector((s) => s.activeChaosTTLs);

  const [frame, setFrame] = useState(() => {
    const s = store.getSnapshot();
    return s.selectedNodeId ? s.framesByNode[s.selectedNodeId] : undefined;
  });

  useEffect(() => {
    const sync = () => {
      const s = store.getSnapshot();
      const id = selectedNodeId ?? s.selectedNodeId;
      setFrame(id ? s.framesByNode[id] : undefined);
    };
    sync();
    const id = window.setInterval(sync, 500);
    return () => window.clearInterval(id);
  }, [store, selectedNodeId, desiredState]);

  const host = frame?.host;
  const memTotal = Number(host?.memTotalBytes ?? "0");
  const memAvail = Number(host?.memAvailableBytes ?? "0");
  const memUsed = memTotal >= memAvail ? memTotal - memAvail : 0;
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;
  const cpuPct = host?.cpuUsagePercent ?? 0;

  const health = frame?.agentHealth;
  const rssBytes = Number(health?.rssBytes ?? "0");
  const rssBudgetPct = Math.min(100, (rssBytes / (8 * 1024 * 1024)) * 100);
  const rssOk = rssBytes <= 8 * 1024 * 1024;
  const psiCpu = host?.psiCpu?.someAvg10 ?? 0;
  const psiMem = host?.psiMemory?.someAvg10 ?? 0;
  const psiIo = host?.psiIo?.someAvg10 ?? 0;
  const nodeTTLs = activeTTLs.filter((t) => !selectedNodeId || t.node_id === selectedNodeId);
  const nextExpiryMs =
    nodeTTLs.length > 0 ? Math.min(...nodeTTLs.map((t) => Number(t.remaining_ms ?? 0))) : 0;

  const appliedGen = String(health?.appliedConfigGeneration ?? "0");
  const desiredGen = String(desiredState?.generation ?? "0");
  const isSynced = appliedGen === desiredGen;

  return (
    <section className="kpi-band" aria-label="Node health summary">
      <div className="container kpi-grid">
        <div className="kpi-card highlight">
          <div className="kpi-top">
            <span className="kpi-label">aegisd Footprint</span>
            <span className={`pill ${rssOk ? "ok" : "danger"}`} style={{ fontSize: 10, padding: "1px 7px" }}>
              {rssOk ? "< 8 MB OK" : "OVER 8 MB"}
            </span>
          </div>
          <div className="kpi-value" style={{ color: rssOk ? "var(--lime)" : "#FFB4B7" }}>
            {formatBytes(rssBytes)}
          </div>
          <div className="kpi-meter">
            <div
              className="kpi-meter-fill"
              style={{
                width: `${rssBudgetPct}%`,
                background: rssOk ? "var(--lime)" : "var(--coral)",
              }}
            />
          </div>
          <div className="kpi-sub">
            Scan {health?.collectionDurationUs ?? "0"} µs · Drops {health?.droppedFrames ?? "0"}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-top">
            <span className="kpi-label">Host CPU</span>
            <span className="kpi-sub" style={{ marginTop: 0 }}>
              {host?.numCpus ?? 0} cores
            </span>
          </div>
          <div className="kpi-value" style={{ color: cpuPct > 85 ? "var(--coral)" : undefined }}>
            {cpuPct.toFixed(1)}%
          </div>
          <div className="kpi-meter">
            <div
              className="kpi-meter-fill"
              style={{
                width: `${Math.min(100, cpuPct)}%`,
                background: cpuPct > 85 ? "var(--coral)" : cpuPct > 65 ? "var(--amber)" : "var(--lime-deep)",
              }}
            />
          </div>
          <div className="kpi-sub">
            Load {(host?.loadAvg1m ?? 0).toFixed(2)} / {(host?.loadAvg5m ?? 0).toFixed(2)} /{" "}
            {(host?.loadAvg15m ?? 0).toFixed(2)}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-top">
            <span className="kpi-label">Host Memory</span>
            <span className="kpi-sub" style={{ marginTop: 0 }}>
              RAM
            </span>
          </div>
          <div className="kpi-value">{memPct.toFixed(1)}%</div>
          <div className="kpi-meter">
            <div
              className="kpi-meter-fill"
              style={{
                width: `${Math.min(100, memPct)}%`,
                background: memPct > 88 ? "var(--coral)" : memPct > 72 ? "var(--amber)" : "var(--ink)",
              }}
            />
          </div>
          <div className="kpi-sub">
            {formatBytes(memUsed)} used of {formatBytes(memTotal)}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-top">
            <span className="kpi-label">PSI Stall Pressure</span>
            <span
              className={`pill ${psiCpu > 5 || psiMem > 5 ? "warn" : "info"}`}
              style={{ fontSize: 10, padding: "1px 7px" }}
            >
              {psiCpu > 5 || psiMem > 5 ? "Contended" : "Healthy"}
            </span>
          </div>
          <div className="kpi-value">{psiCpu.toFixed(2)}%</div>
          <div className="kpi-meter">
            <div
              className="kpi-meter-fill"
              style={{
                width: `${Math.min(100, psiCpu * 10)}%`,
                background: psiCpu > 5 ? "var(--coral)" : "var(--amber)",
              }}
            />
          </div>
          <div className="kpi-sub">
            Mem {psiMem.toFixed(2)}% · I/O {psiIo.toFixed(2)}% (10s avg)
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-top">
            <span className="kpi-label">Reconciler &amp; Chaos</span>
            <span
              className={`pill ${nodeTTLs.length > 0 ? "danger" : isSynced ? "ok" : "warn"}`}
              style={{ fontSize: 10, padding: "1px 7px" }}
            >
              {nodeTTLs.length > 0
                ? `${nodeTTLs.length} Active Fault`
                : isSynced
                  ? "Synced"
                  : "Reconciling"}
            </span>
          </div>
          <div className="kpi-value" style={{ color: nodeTTLs.length > 0 ? "var(--coral)" : undefined }}>
            Gen {appliedGen} / {desiredGen}
          </div>
          <div className="kpi-meter">
            <div
              className="kpi-meter-fill"
              style={{
                width: nodeTTLs.length > 0 ? "100%" : isSynced ? "100%" : "60%",
                background: nodeTTLs.length > 0 ? "var(--coral)" : "var(--lime-deep)",
              }}
            />
          </div>
          <div className="kpi-sub truncate">
            {nodeTTLs.length > 0
              ? `Next fault auto-reverts in ${formatRemainingTtl(nextExpiryMs)}`
              : `Up ${formatUptime(host?.uptimeSecs)} · ${frame?.kernelVersion || "kernel -"}`}
          </div>
        </div>
      </div>
    </section>
  );
});

export function App() {
  const store = useAegisStore();
  const nodes = useAegisSelector((s) => s.nodes);
  const selectedNodeId = useAegisSelector((s) => s.selectedNodeId);
  const connectionStatus = useAegisSelector((s) => s.connectionStatus);
  const lastError = useAegisSelector((s) => s.lastError);
  const isDemoMode = useAegisSelector((s) => s.isDemoMode);
  const hubUrl = useAegisSelector((s) => s.hubUrl);
  const authToken = useAegisSelector((s) => s.authToken);
  const authError = useAegisSelector((s) => s.authError);

  const [activeTab, setActiveTab] = useState("overview");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [hubUrlInput, setHubUrlInput] = useState(hubUrl);
  const [authTokenInput, setAuthTokenInput] = useState(authToken);
  const [showToken, setShowToken] = useState(false);
  const [settingsError, setSettingsError] = useState(undefined);

  useEffect(() => {
    setHubUrlInput(hubUrl);
  }, [hubUrl]);

  useEffect(() => {
    setAuthTokenInput(authToken);
  }, [authToken]);

  const saveStorage = (key, value) => {
    try {
      if (value) {
        window.localStorage.setItem(key, value);
      } else {
        window.localStorage.removeItem(key);
      }
    } catch {
      // ignore localStorage errors in restricted browser contexts
    }
  };

  const toggleDemoMode = (enableDemo) => {
    const u = new URL(window.location.href);
    u.searchParams.set("demo", enableDemo ? "1" : "0");
    window.history.replaceState(null, "", u.toString());
    store.reconfigure({ demo: enableDemo });
  };

  const handleSaveHubSettings = (e) => {
    e.preventDefault();
    const trimmedUrl = hubUrlInput.trim().replace(/\/+$/, "");
    if (!trimmedUrl) {
      setSettingsError("Hub URL is required (e.g. http://127.0.0.1:8080).");
      return;
    }
    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        setSettingsError("Hub URL must start with http:// or https://.");
        return;
      }
    } catch {
      setSettingsError("Hub URL must be a valid http:// or https:// URL.");
      return;
    }
    const trimmedToken = authTokenInput.trim();
    saveStorage("aegis.hubUrl", trimmedUrl);
    saveStorage("aegis.wsUrl", "");
    saveStorage("aegis.authToken", trimmedToken);
    setSettingsError(undefined);
    setSettingsOpen(false);
    store.reconfigure({ hubUrl: trimmedUrl, authToken: trimmedToken, demo: false });
  };

  const handleResetHubSettings = () => {
    saveStorage("aegis.hubUrl", "");
    saveStorage("aegis.wsUrl", "");
    saveStorage("aegis.authToken", "");
    const defaultUrl = (import.meta.env.VITE_AEGIS_HUB_URL || "").trim() || window.location.origin;
    setHubUrlInput(defaultUrl);
    setAuthTokenInput("");
    setSettingsError(undefined);
    setSettingsOpen(false);
    store.reconfigure({ hubUrl: defaultUrl, authToken: "", demo: false });
  };

  const statusTone =
    connectionStatus === "connected"
      ? "ok"
      : connectionStatus === "connecting" || connectionStatus === "reconnecting"
        ? "warn"
        : "danger";

  const selectedNode = nodes.find((n) => n.nodeId === selectedNodeId);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="container topbar-inner">
          <div className="brand">
            <div className="brand-mark" aria-hidden="true">
              <svg width="17" height="17" viewBox="0 0 16 16" fill="none">
                <path
                  d="M8 1.5L14 4.8V11.2L8 14.5L2 11.2V4.8L8 1.5Z"
                  stroke="currentColor"
                  strokeWidth="1.6"
                />
                <circle cx="8" cy="8" r="2.2" fill="currentColor" />
              </svg>
            </div>
            <div className="brand-copy">
              <span className="brand-title">AEGIS-NET</span>
              <span className="brand-sub">Kernel Observatory &amp; Chaos Control</span>
            </div>
            <span className={`pill ${statusTone}`}>
              {connectionStatus === "connected" && <span className="pulse-dot" />}
              {isDemoMode ? "DEMO LIVE" : connectionStatus.toUpperCase()}
            </span>
          </div>

          <nav className="tabs" aria-label="Primary plane navigation">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                className={`tab-btn ${activeTab === t.id ? "active" : ""}`}
                onClick={() => setActiveTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </nav>

          <div className="controls">
            <div className="node-picker">
              <label htmlFor="node-select">Node</label>
              <select
                id="node-select"
                aria-label="Target cluster node"
                value={selectedNodeId ?? ""}
                onChange={(e) => store.selectNode(e.target.value)}
                style={{ maxWidth: 190 }}
              >
                {nodes.length === 0 ? (
                  <option value="">No nodes connected</option>
                ) : (
                  nodes.map((n) => (
                    <option key={n.nodeId} value={n.nodeId}>
                      {n.connected ? "● " : "○ "}
                      {n.nodeId}
                    </option>
                  ))
                )}
              </select>
            </div>

            <button
              type="button"
              aria-expanded={settingsOpen}
              aria-label="Hub connection and token settings"
              className={`tab-btn outline ${settingsOpen || authError ? "active" : ""}`}
              onClick={() => setSettingsOpen((v) => !v)}
              title="Hub URL & Auth Token settings"
            >
              {authToken ? "Hub 🔒" : "Hub ⚙"}
            </button>

            <button
              type="button"
              className={`tab-btn outline ${isDemoMode ? "active" : ""}`}
              onClick={() => toggleDemoMode(!isDemoMode)}
            >
              {isDemoMode ? "Exit Demo" : "Demo"}
            </button>
          </div>
        </div>
      </header>

      {settingsOpen && (
        <div className="hub-settings-bar" role="region" aria-label="Hub connection settings">
          <form className="container hub-settings-form" onSubmit={handleSaveHubSettings}>
            <div className="form-field" style={{ flex: "1 1 260px" }}>
              <label htmlFor="hub-url-input">Hub Base URL</label>
              <input
                id="hub-url-input"
                type="url"
                placeholder="http://127.0.0.1:8080"
                value={hubUrlInput}
                onChange={(e) => setHubUrlInput(e.target.value)}
              />
            </div>
            <div className="form-field" style={{ flex: "1 1 220px" }}>
              <label htmlFor="hub-token-input">Auth Token (optional Bearer)</label>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  id="hub-token-input"
                  type={showToken ? "text" : "password"}
                  placeholder="AEGIS_AUTH_TOKEN"
                  value={authTokenInput}
                  onChange={(e) => setAuthTokenInput(e.target.value)}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button type="button" onClick={() => setShowToken((v) => !v)}>
                  {showToken ? "Hide" : "Show"}
                </button>
              </div>
            </div>
            <div className="hub-settings-actions">
              <button type="submit" className="primary">
                Save &amp; Connect
              </button>
              <button type="button" onClick={handleResetHubSettings}>
                Reset
              </button>
              <button type="button" onClick={() => setSettingsOpen(false)}>
                Close
              </button>
            </div>
            {settingsError && (
              <div className="form-error-banner" style={{ flexBasis: "100%" }} role="alert">
                {settingsError}
              </div>
            )}
          </form>
        </div>
      )}

      {isDemoMode && (
        <div className="demo-banner" role="status" aria-live="polite">
          <div className="container demo-banner__inner">
            <div className="demo-banner__copy">
              <span className="pill ok">DEMO MODE</span>
              <span>
                Simulating 3 Linux nodes at 10 Hz with live PSI pressure, L4/L7 proxy flows, and cgroups v2
                sandboxes right in your browser.
              </span>
            </div>
            <div className="demo-banner__actions">
              <button type="button" className="primary" onClick={() => setActiveTab("topology")}>
                Open Chaos Topology
              </button>
            </div>
          </div>
        </div>
      )}

      {(authError || (lastError && connectionStatus !== "connected")) && (
        <div className="notice-band">
          <div className="container">
            <div className={`notice-card ${authError ? "auth" : ""}`} role="alert">
              <div className="notice-copy">
                <strong>
                  {authError
                    ? "Authentication Required (HTTP 401)"
                    : `Cannot connect to aegis-hub (${hubUrl})`}
                </strong>
                <span className="notice-sub">
                  {authError
                    ? lastError
                    : "Start the local stack with `make up`, update Hub ⚙ settings, or explore immediately with Browser Demo."}
                  {!authError && lastError ? ` (${lastError})` : ""}
                </span>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className={authError ? "primary" : ""}
                  onClick={() => setSettingsOpen(true)}
                >
                  {authError ? "Configure Auth Token" : "Hub Settings"}
                </button>
                {!authError && (
                  <button type="button" onClick={() => void store.refreshMetadata()}>
                    Retry Now
                  </button>
                )}
                {!isDemoMode && (
                  <button
                    type="button"
                    className={authError ? "" : "primary"}
                    onClick={() => toggleDemoMode(true)}
                  >
                    Launch Browser Demo
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      <KpiStrip />

      <main className="workspace-main">
        {activeTab === "overview" && (
          <div className="dark-section" style={{ flex: 1 }}>
            <div className="container" style={{ display: "flex", flexDirection: "column", gap: 28 }}>
              <div>
                <div className="section-header">
                  <div>
                    <div className="section-kicker">01 // Live 10Hz Telemetry</div>
                    <h2 className="section-title">Host Signals &amp; Agent Footprint</h2>
                    <p className="section-desc">
                      Zero-GC ring buffers tracking host CPU, memory, kernel stall pressure, and agent memory
                      efficiency.
                    </p>
                  </div>
                  <span className="pill info">uPlot · 600-Sample Ring</span>
                </div>
                <TelemetryCharts />
              </div>

              <div>
                <div className="section-header">
                  <div>
                    <div className="section-kicker">02 // Interactive Chaos Proxy</div>
                    <h2 className="section-title">Service Mesh &amp; Fault Injection</h2>
                    <p className="section-desc">
                      Select any proxy route node or edge below to inject latency, HTTP aborts, TCP RST drops, or
                      bandwidth caps.
                    </p>
                  </div>
                  <span className="pill info">TCP RST · HTTP 503 · Latency · Throttle</span>
                </div>
                <TopologyGraph />
              </div>
            </div>
          </div>
        )}

        {activeTab === "topology" && (
          <section className="dark-section" style={{ flex: 1 }}>
            <div className="container">
              <div className="section-header">
                <div>
                  <div className="section-kicker">Chaos Control Plane</div>
                  <h2 className="section-title">Service Mesh &amp; Fault Injection</h2>
                  <p className="section-desc">
                    Create L4/L7 proxy routes and test resilience with auto-reverting TTL fault policies.
                  </p>
                </div>
                <span className="pill info">Click any route to configure chaos</span>
              </div>
              <TopologyGraph />
            </div>
          </section>
        )}

        {activeTab === "processes" && (
          <section className="light-section" style={{ flex: 1 }}>
            <div className="container">
              <div className="section-header">
                <div>
                  <div className="section-kicker">Kernel Telemetry</div>
                  <h2 className="section-title">Live Linux Process Inspector</h2>
                  <p className="section-desc">
                    Virtualized 60fps process list sampled from /proc/[pid] with CPU, RSS, I/O, and sandbox
                    cgroup mapping.
                  </p>
                </div>
                <span className="pill ok">Virtualized 60fps</span>
              </div>
              <ProcessTable />
            </div>
          </section>
        )}

        {activeTab === "flows" && (
          <section className="light-section" style={{ flex: 1 }}>
            <div className="container">
              <div className="section-header">
                <div>
                  <div className="section-kicker">Data-Plane Observability</div>
                  <h2 className="section-title">L4/L7 Proxy Flows &amp; Route Counters</h2>
                  <p className="section-desc">
                    Real-time stream of connections, HTTP status codes, injected faults, and end-to-end latencies.
                  </p>
                </div>
                <span className="pill info">Last 200 Flows / Node</span>
              </div>
              <FlowStream />
            </div>
          </section>
        )}

        {activeTab === "sandboxes" && (
          <section className="light-section" style={{ flex: 1 }}>
            <div className="container">
              <div className="section-header">
                <div>
                  <div className="section-kicker">Isolation Plane</div>
                  <h2 className="section-title">Namespaces &amp; cgroups v2 Sandboxes</h2>
                  <p className="section-desc">
                    Launch and signal isolated workloads with per-cgroup memory, CPU quota, and PID limits.
                  </p>
                </div>
                <span className="pill ok">nix::sched::clone + cgroup2</span>
              </div>
              <SandboxPanel />
            </div>
          </section>
        )}
      </main>

      <footer className="compact-footer">
        <div className="container compact-footer__inner">
          <span>
            AEGIS-NET // Node: <strong>{selectedNodeId || "-"}</strong>
            {selectedNode?.hostname ? ` (${selectedNode.hostname})` : ""} ·{" "}
            {isDemoMode ? "Simulated Browser Mode" : hubUrl}
          </span>
          <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
            {TABS.map((t) => (
              <button key={t.id} type="button" className="footer-link-btn" onClick={() => setActiveTab(t.id)}>
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </footer>
    </div>
  );
}
