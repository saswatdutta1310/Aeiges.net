import React, { useState } from "react";
import { useChaosActions, useNodes, useTelemetry } from "@aegis/core";
import { FlowStream } from "./components/FlowStream";
import { ProcessTable } from "./components/ProcessTable";
import { SandboxPanel } from "./components/SandboxPanel";
import { TelemetryCharts } from "./components/TelemetryCharts";
import { TopologyGraph } from "./components/TopologyGraph";
import { formatBytes, formatUptime } from "./utils";

type TabKey = "overview" | "topology" | "processes" | "flows" | "sandboxes";

const TABS: { id: TabKey; label: string }[] = [
  { id: "overview", label: "Overview & Telemetry" },
  { id: "topology", label: "Chaos Topology" },
  { id: "processes", label: "Processes (60fps)" },
  { id: "flows", label: "L4/L7 Flows" },
  { id: "sandboxes", label: "cgroups v2 Sandboxes" },
];

export function App(): React.ReactElement {
  const [activeTab, setActiveTab] = useState<TabKey>("overview");
  const { nodes, selectedNodeId, selectNode, connectionStatus, lastError } = useNodes();
  const { frame } = useTelemetry(selectedNodeId);
  const { desiredState, activeTTLs } = useChaosActions(selectedNodeId);

  const host = frame?.host;
  const memTotal = Number(host?.memTotalBytes ?? "0");
  const memAvail = Number(host?.memAvailableBytes ?? "0");
  const memUsed = memTotal >= memAvail ? memTotal - memAvail : 0;
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;

  const health = frame?.agentHealth;
  const rssBytes = Number(health?.rssBytes ?? "0");
  const rssOk = rssBytes <= 8 * 1024 * 1024;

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
          <span className="brand-title">AEGIS-NET CONSOLE</span>
          <span className={`pill ${statusTone}`}>WS: {connectionStatus.toUpperCase()}</span>
          {activeTTLs.length > 0 && (
            <span className="pill warn">{activeTTLs.length} active chaos TTL</span>
          )}
        </div>

        <nav className="tabs">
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
          <label htmlFor="node-select" style={{ color: "#8fa3bf", fontSize: 12 }}>
            Node:
          </label>
          <select
            id="node-select"
            value={selectedNodeId ?? ""}
            onChange={(e) => selectNode(e.target.value)}
          >
            {nodes.length === 0 ? (
              <option value="">No nodes online</option>
            ) : (
              nodes.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.nodeId} ({n.hostname || "host"})
                </option>
              ))
            )}
          </select>
        </div>
      </header>

      <main className="main-content">
        {lastError && connectionStatus !== "connected" && (
          <div className="card" style={{ borderColor: "#ef4444", color: "#fecaca" }}>
            Stream notice: {lastError}
          </div>
        )}

        <section className="kpi-grid">
          <div className="card">
            <div className="kpi-label">Host CPU</div>
            <div className="kpi-value">{(host?.cpuUsagePercent ?? 0).toFixed(1)}%</div>
            <div className="kpi-sub">
              Load {(host?.loadAvg1m ?? 0).toFixed(2)} / {(host?.loadAvg5m ?? 0).toFixed(2)} |{" "}
              {host?.numCpus ?? 0} cores
            </div>
          </div>

          <div className="card">
            <div className="kpi-label">Host Memory</div>
            <div className="kpi-value">{memPct.toFixed(1)}%</div>
            <div className="kpi-sub">
              {formatBytes(memUsed)} / {formatBytes(memTotal)}
            </div>
          </div>

          <div className="card">
            <div className="kpi-label">PSI Pressure (some10)</div>
            <div className="kpi-value">{(host?.psiCpu?.someAvg10 ?? 0).toFixed(2)}%</div>
            <div className="kpi-sub">
              Mem {(host?.psiMemory?.someAvg10 ?? 0).toFixed(2)}% | I/O{" "}
              {(host?.psiIo?.someAvg10 ?? 0).toFixed(2)}%
            </div>
          </div>

          <div className="card">
            <div className="kpi-label">aegisd Footprint</div>
            <div className="kpi-value" style={{ color: rssOk ? "#86efac" : "#fca5a5" }}>
              {formatBytes(rssBytes)}
            </div>
            <div className="kpi-sub">
              Scan {health?.collectionDurationUs ?? "0"} µs | Drops {health?.droppedFrames ?? "0"}
            </div>
          </div>

          <div className="card">
            <div className="kpi-label">Reconciler State</div>
            <div className="kpi-value">
              Gen {health?.appliedConfigGeneration ?? "0"} / {desiredState?.generation ?? "0"}
            </div>
            <div className="kpi-sub truncate">
              Uptime {formatUptime(host?.uptimeSecs)} | {frame?.kernelVersion || "kernel -"}
            </div>
          </div>
        </section>

        {activeTab === "overview" && (
          <>
            <TelemetryCharts />
            <TopologyGraph />
          </>
        )}
        {activeTab === "topology" && <TopologyGraph />}
        {activeTab === "processes" && <ProcessTable />}
        {activeTab === "flows" && <FlowStream />}
        {activeTab === "sandboxes" && <SandboxPanel />}
      </main>
    </div>
  );
}
