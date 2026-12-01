import React, { useEffect, useState } from "react";
import { useAegisSelector, useAegisStore } from "@aegis/core";
import { FlowStream } from "./components/FlowStream";
import { ProcessTable } from "./components/ProcessTable";
import { SandboxPanel } from "./components/SandboxPanel";
import { TelemetryCharts } from "./components/TelemetryCharts";
import { TopologyGraph } from "./components/TopologyGraph";
import { formatBytes, formatUptime } from "./utils";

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
  const rssOk = rssBytes <= 8 * 1024 * 1024;
  const nodeTTLs = activeTTLs.filter((t) => !selectedNodeId || t.node_id === selectedNodeId);

  return (
    <section className="kpi-band">
      <div className="container kpi-grid">
        <div className="kpi-card highlight">
          <div className="kpi-label">aegisd Footprint</div>
          <div className="kpi-value" style={{ color: rssOk ? "var(--lime)" : "#FFB4B7" }}>
            {formatBytes(rssBytes)}
          </div>
          <div className="kpi-sub">
            Scan {health?.collectionDurationUs ?? "0"} µs · Drops {health?.droppedFrames ?? "0"}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Host CPU</div>
          <div className="kpi-value">{cpuPct.toFixed(1)}%</div>
          <div className="kpi-sub">
            Load {(host?.loadAvg1m ?? 0).toFixed(2)} / {(host?.loadAvg5m ?? 0).toFixed(2)} ·{" "}
            {host?.numCpus ?? 0} cores
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Host Memory</div>
          <div className="kpi-value">{memPct.toFixed(1)}%</div>
          <div className="kpi-sub">
            {formatBytes(memUsed)} / {formatBytes(memTotal)}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">PSI Pressure (some10)</div>
          <div className="kpi-value">{(host?.psiCpu?.someAvg10 ?? 0).toFixed(2)}%</div>
          <div className="kpi-sub">
            Mem {(host?.psiMemory?.someAvg10 ?? 0).toFixed(2)}% · I/O{" "}
            {(host?.psiIo?.someAvg10 ?? 0).toFixed(2)}%
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Reconciler &amp; Chaos</div>
          <div className="kpi-value" style={{ color: nodeTTLs.length > 0 ? "var(--coral)" : undefined }}>
            Gen {health?.appliedConfigGeneration ?? "0"} / {desiredState?.generation ?? "0"}
          </div>
          <div className="kpi-sub truncate">
            {nodeTTLs.length > 0
              ? `${nodeTTLs.length} active chaos TTL`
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

  const handleSaveHubSettings = (e) => {
    e.preventDefault();
    const trimmedUrl = hubUrlInput.trim().replace(/\/+$/, "");
    if (!trimmedUrl) {
      setSettingsError("Hub URL is required (e.g. http://127.0.0.1:8080).");
      return;
    }
    try {
      new URL(trimmedUrl);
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
    const defaultUrl = import.meta.env.VITE_AEGIS_HUB_URL || window.location.origin;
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

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path
                d="M8 1.5L14 4.8V11.2L8 14.5L2 11.2V4.8L8 1.5Z"
                stroke="currentColor"
                strokeWidth="1.6"
              />
              <circle cx="8" cy="8" r="2.2" fill="currentColor" />
            </svg>
          </div>
          <span className="brand-title">AEGIS-NET</span>
          <span className={`pill ${statusTone}`}>
            {connectionStatus === "connected" && <span className="pulse-dot" />}
            {isDemoMode ? "DEMO" : connectionStatus.toUpperCase()}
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
          <label htmlFor="node-select">Node</label>
          <select
            id="node-select"
            aria-label="Target cluster node"
            value={selectedNodeId ?? ""}
            onChange={(e) => store.selectNode(e.target.value)}
            style={{ maxWidth: 180 }}
          >
            {nodes.length === 0 ? (
              <option value="">No nodes</option>
            ) : (
              nodes.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.nodeId}
                </option>
              ))
            )}
          </select>

          <button
            type="button"
            aria-expanded={settingsOpen}
            aria-label="Hub connection and token settings"
            className={`tab-btn ${settingsOpen || authError ? "active" : ""}`}
            onClick={() => setSettingsOpen((v) => !v)}
            title="Hub URL & Auth Token settings"
          >
            {authToken ? "Hub 🔒" : "Hub ⚙"}
          </button>

          <button
            type="button"
            className="tab-btn"
            onClick={() => {
              const u = new URL(window.location.href);
              u.searchParams.set("demo", isDemoMode ? "0" : "1");
              window.history.replaceState(null, "", u.toString());
              store.reconfigure({ demo: !isDemoMode });
            }}
          >
            {isDemoMode ? "Exit Demo" : "Demo"}
          </button>
        </div>
      </header>

      {settingsOpen && (
        <div className="hub-settings-bar" role="region" aria-label="Hub connection settings">
          <form className="container hub-settings-form" onSubmit={handleSaveHubSettings}>
            <div className="form-field" style={{ flex: "1 1 240px" }}>
              <label htmlFor="hub-url-input">Hub URL</label>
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
                Simulated 3-node Linux telemetry, chaos proxy, and cgroups v2 sandboxes running in your browser (no hub
                or Linux agent needed).
              </span>
            </div>
            <div className="demo-banner__actions">
              <button type="button" className="primary" onClick={() => setActiveTab("topology")}>
                Inject Chaos
              </button>
            </div>
          </div>
        </div>
      )}

      {(authError || (lastError && connectionStatus !== "connected")) && (
        <div className="notice-band">
          <div className="container">
            <div className="notice-card" role="alert">
              <span>
                <strong>{authError ? "Authentication Error (401):" : "Stream Notice:"}</strong>{" "}
                {lastError}
              </span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {authError && (
                  <button type="button" className="primary" onClick={() => setSettingsOpen(true)}>
                    Configure Auth Token
                  </button>
                )}
                {!isDemoMode && (
                  <button
                    type="button"
                    className={authError ? "" : "primary"}
                    onClick={() => {
                      const u = new URL(window.location.href);
                      u.searchParams.set("demo", "1");
                      window.history.replaceState(null, "", u.toString());
                      store.reconfigure({ demo: true });
                    }}
                  >
                    Launch Browser Demo (?demo=1)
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
                  </div>
                  <span className="pill info">uPlot · Float64Array Ring Buffer</span>
                </div>
                <TelemetryCharts />
              </div>

              <div>
                <div className="section-header">
                  <div>
                    <div className="section-kicker">02 // Interactive Chaos Proxy</div>
                    <h2 className="section-title">Service Mesh &amp; Fault Injection</h2>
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
              <TopologyGraph />
            </div>
          </section>
        )}

        {activeTab === "processes" && (
          <section className="light-section" style={{ flex: 1 }}>
            <div className="container">
              <ProcessTable />
            </div>
          </section>
        )}

        {activeTab === "flows" && (
          <section className="light-section" style={{ flex: 1 }}>
            <div className="container">
              <FlowStream />
            </div>
          </section>
        )}

        {activeTab === "sandboxes" && (
          <section className="light-section" style={{ flex: 1 }}>
            <div className="container">
              <SandboxPanel />
            </div>
          </section>
        )}
      </main>

      <footer className="compact-footer">
        <div className="container compact-footer__inner">
          <span>
            AEGIS-NET // Node: <strong>{selectedNodeId || "-"}</strong> · {isDemoMode ? "Simulated Browser Mode" : hubUrl}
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
