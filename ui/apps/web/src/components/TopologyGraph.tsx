import React, { useEffect, useMemo, useState } from "react";
import {
  Background,
  Controls,
  Edge,
  MarkerType,
  MiniMap,
  Node,
  ReactFlow,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  ChaosPolicy,
  ProxyProtocol,
  ProxyRouteConfig,
  useChaosActions,
  useFlows,
  useSandboxes,
  useTelemetry,
} from "@aegis/core";
import {
  computeRouteRps,
  formatBytes,
  formatDurationNs,
  p95LatencyNs,
  protocolText,
} from "../utils";

const TTL_PRESETS = [
  { label: "10s", ms: 10_000 },
  { label: "30s", ms: 30_000 },
  { label: "60s", ms: 60_000 },
  { label: "Permanent", ms: 0 },
];

export function TopologyGraph(): React.ReactElement {
  const { nodeId, frame } = useTelemetry();
  const { flows, routeStats } = useFlows(nodeId);
  const { sandboxes } = useSandboxes(nodeId);
  const { desiredState, activeTTLs, injectChaos, clearChaos, upsertRoute, deleteRoute, busy, error } =
    useChaosActions(nodeId);

  const [selectedRouteId, setSelectedRouteId] = useState<string | null>(null);
  const [showNewRoute, setShowNewRoute] = useState(false);

  // Chaos form fields synced when selectedRouteId changes
  const [latencyMs, setLatencyMs] = useState("250");
  const [jitterMs, setJitterMs] = useState("40");
  const [latencyProb, setLatencyProb] = useState("1.0");
  const [dropProb, setDropProb] = useState("0");
  const [resetConn, setResetConn] = useState(true);
  const [httpStatus, setHttpStatus] = useState("503");
  const [httpProb, setHttpProb] = useState("0");
  const [httpPathPrefix, setHttpPathPrefix] = useState("");
  const [throttleBps, setThrottleBps] = useState("0");
  const [ttlMs, setTtlMs] = useState(30_000);

  // New route form
  const [newRouteId, setNewRouteId] = useState("edge-http");
  const [newListen, setNewListen] = useState("127.0.0.1:8088");
  const [newUpstream, setNewUpstream] = useState("127.0.0.1:9000");
  const [newProto, setNewProto] = useState<ProxyProtocol>(ProxyProtocol.PROXY_PROTOCOL_HTTP);

  const routes = useMemo(() => {
    const map = new Map<string, ProxyRouteConfig>();
    for (const r of desiredState?.proxyRoutes ?? []) {
      map.set(r.routeId, r);
    }
    for (const rs of routeStats) {
      if (!map.has(rs.routeId)) {
        map.set(
          rs.routeId,
          ProxyRouteConfig.create({
            routeId: rs.routeId,
            listenAddr: rs.listenAddr,
            upstreamAddr: rs.upstreamAddr,
            protocol: rs.protocol,
            enabled: rs.active,
          }),
        );
      }
    }
    return Array.from(map.values());
  }, [desiredState, routeStats]);

  const selectedRoute = routes.find((r) => r.routeId === selectedRouteId);

  useEffect(() => {
    if (!selectedRoute) return;
    const c = selectedRoute.chaos;
    setLatencyMs(String(c?.latency?.delayMs ?? 250));
    setJitterMs(String(c?.latency?.jitterMs ?? 40));
    setLatencyProb(String(c?.latency?.probability ?? 0));
    setDropProb(String(c?.drop?.probability ?? 0));
    setResetConn(c?.drop?.resetConnection ?? true);
    setHttpStatus(String(c?.httpFault?.statusCode || 503));
    setHttpProb(String(c?.httpFault?.probability ?? 0));
    setHttpPathPrefix(c?.httpFault?.matchPathPrefix ?? "");
    setThrottleBps(String(c?.throttle?.bytesPerSec ?? "0"));
  }, [selectedRoute]);

  const statsByRoute = new Map(routeStats.map((s) => [s.routeId, s]));
  const ttlByRoute = new Map(activeTTLs.map((t) => [t.route_id, t]));

  const { nodes, edges } = useMemo(() => {
    const outNodes: Node[] = [];
    const outEdges: Edge[] = [];

    const agentLabel = nodeId
      ? `aegisd (${frame?.hostname || nodeId})\nRSS: ${formatBytes(frame?.agentHealth?.rssBytes)}`
      : "No active node";

    outNodes.push({
      id: "agent-hub",
      position: { x: 40, y: 200 },
      data: { label: agentLabel },
      style: {
        background: "#121826",
        color: "#e6edf7",
        border: "2px solid #38bdf8",
        borderRadius: 10,
        padding: 10,
        fontSize: 12,
        fontWeight: 600,
        whiteSpace: "pre-line",
        width: 190,
      },
    });

    routes.forEach((r, idx) => {
      const y = 50 + idx * 140;
      const rs = statsByRoute.get(r.routeId);
      const ttl = ttlByRoute.get(r.routeId);
      const rps = computeRouteRps(flows, r.routeId);
      const p95 = p95LatencyNs(flows, r.routeId);
      const chaosOn = Boolean(r.chaos?.enabled);

      const faultBadges: string[] = [];
      if (chaosOn && r.chaos?.latency && r.chaos.latency.probability > 0) {
        faultBadges.push(`LAT +${r.chaos.latency.delayMs}ms`);
      }
      if (chaosOn && r.chaos?.httpFault && r.chaos.httpFault.probability > 0) {
        faultBadges.push(`HTTP ${r.chaos.httpFault.statusCode}`);
      }
      if (chaosOn && r.chaos?.drop && r.chaos.drop.probability > 0) {
        faultBadges.push(r.chaos.drop.resetConnection ? "TCP RST" : "DROP");
      }
      if (chaosOn && r.chaos?.throttle && Number(r.chaos.throttle.bytesPerSec) > 0) {
        faultBadges.push(`THROTTLE ${formatBytes(r.chaos.throttle.bytesPerSec)}/s`);
      }

      const proxyNodeId = `proxy-${r.routeId}`;
      const upstreamNodeId = `upstream-${r.routeId}`;

      outNodes.push({
        id: proxyNodeId,
        position: { x: 320, y },
        data: {
          label: `${r.routeId} [${protocolText(r.protocol)}]\n${r.listenAddr}\n${
            faultBadges.length > 0 ? `FAULT: ${faultBadges.join(" | ")}` : "HEALTHY"
          }${ttl ? ` (${(ttl.remaining_ms / 1000).toFixed(0)}s)` : ""}`,
        },
        style: {
          background: chaosOn ? "#2a161b" : "#152033",
          color: "#e6edf7",
          border: `2px solid ${chaosOn ? "#ef4444" : "#22c55e"}`,
          borderRadius: 10,
          padding: 10,
          fontSize: 11,
          whiteSpace: "pre-line",
          width: 220,
          cursor: "pointer",
        },
      });

      outNodes.push({
        id: upstreamNodeId,
        position: { x: 640, y },
        data: {
          label: `Upstream\n${r.upstreamAddr}\nReqs: ${rs?.totalRequests ?? "0"} | Drops: ${rs?.droppedConnections ?? "0"}`,
        },
        style: {
          background: "#121826",
          color: "#cbd5e1",
          border: "1px solid #475569",
          borderRadius: 10,
          padding: 10,
          fontSize: 11,
          whiteSpace: "pre-line",
          width: 190,
        },
      });

      outEdges.push({
        id: `e-agent-${r.routeId}`,
        source: "agent-hub",
        target: proxyNodeId,
        animated: true,
        style: { stroke: "#38bdf8", strokeWidth: 2 },
        markerEnd: { type: MarkerType.ArrowClosed, color: "#38bdf8" },
      });

      outEdges.push({
        id: `e-route-${r.routeId}`,
        source: proxyNodeId,
        target: upstreamNodeId,
        animated: true,
        label: `${rps.toFixed(1)} rps | p95 ${p95 > 0 ? formatDurationNs(p95) : "-"}`,
        labelStyle: { fill: chaosOn ? "#fecaca" : "#e6edf7", fontSize: 11, fontWeight: 600 },
        labelBgStyle: { fill: chaosOn ? "#7f1d1d" : "#1e293b", fillOpacity: 0.9 },
        style: { stroke: chaosOn ? "#ef4444" : "#22c55e", strokeWidth: 2.5 },
        markerEnd: { type: MarkerType.ArrowClosed, color: chaosOn ? "#ef4444" : "#22c55e" },
        data: { routeId: r.routeId },
      });
    });

    sandboxes.forEach((sb, idx) => {
      const y = 320 + idx * 110;
      const sbNodeId = `sb-${sb.sandboxId}`;
      outNodes.push({
        id: sbNodeId,
        position: { x: 40, y },
        data: {
          label: `Sandbox: ${sb.sandboxId}\nPID ${sb.pid || "-"} | ${formatBytes(sb.memoryCurrentBytes)}`,
        },
        style: {
          background: "#13221d",
          color: "#dcfce7",
          border: "1px solid #22c55e",
          borderRadius: 10,
          padding: 8,
          fontSize: 11,
          whiteSpace: "pre-line",
          width: 190,
        },
      });
      outEdges.push({
        id: `e-sb-${sb.sandboxId}`,
        source: "agent-hub",
        target: sbNodeId,
        style: { stroke: "#22c55e", strokeDasharray: "4 4" },
      });
    });

    return { nodes: outNodes, edges: outEdges };
  }, [nodeId, frame, routes, flows, sandboxes, statsByRoute, ttlByRoute]);

  const handleApplyChaos = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRouteId) return;
    const latP = Math.max(0, Math.min(1, Number(latencyProb) || 0));
    const drpP = Math.max(0, Math.min(1, Number(dropProb) || 0));
    const htpP = Math.max(0, Math.min(1, Number(httpProb) || 0));
    const bps = Math.max(0, Number(throttleBps) || 0);
    const anyFault = latP > 0 || drpP > 0 || htpP > 0 || bps > 0;

    const policy = ChaosPolicy.create({
      enabled: anyFault,
      latency:
        latP > 0
          ? { probability: latP, delayMs: Math.max(0, Number(latencyMs) || 0), jitterMs: Math.max(0, Number(jitterMs) || 0) }
          : undefined,
      drop: drpP > 0 ? { probability: drpP, resetConnection: resetConn } : undefined,
      httpFault:
        htpP > 0
          ? {
              probability: htpP,
              statusCode: Math.max(400, Number(httpStatus) || 503),
              body: "aegis chaos fault injected",
              matchPathPrefix: httpPathPrefix,
              matchMethods: [],
            }
          : undefined,
      throttle: bps > 0 ? { bytesPerSec: String(bps), burstBytes: String(Math.max(16384, bps)) } : undefined,
    });
    await injectChaos(selectedRouteId, policy, ttlMs);
  };

  const handleCreateRoute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRouteId.trim()) return;
    await upsertRoute(
      ProxyRouteConfig.create({
        routeId: newRouteId.trim(),
        listenAddr: newListen.trim(),
        upstreamAddr: newUpstream.trim(),
        protocol: newProto,
        enabled: true,
        connectTimeoutMs: 2000,
      }),
      0,
    );
    setSelectedRouteId(newRouteId.trim());
    setShowNewRoute(false);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="table-toolbar" style={{ marginBottom: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <strong>Service &amp; Chaos Proxy Topology</strong>
          <span className="pill info">Click any route node or edge to inject L4/L7 chaos</span>
        </div>
        <button type="button" className="primary" onClick={() => setShowNewRoute((v) => !v)}>
          {showNewRoute ? "Close New Route" : "+ Add Proxy Route"}
        </button>
      </div>

      {showNewRoute && (
        <form onSubmit={handleCreateRoute} className="card form-grid">
          <div className="form-field">
            <label>Route ID</label>
            <input value={newRouteId} onChange={(e) => setNewRouteId(e.target.value)} required />
          </div>
          <div className="form-field">
            <label>Protocol</label>
            <select
              value={newProto}
              onChange={(e) => setNewProto(Number(e.target.value) as ProxyProtocol)}
            >
              <option value={ProxyProtocol.PROXY_PROTOCOL_HTTP}>L7 HTTP</option>
              <option value={ProxyProtocol.PROXY_PROTOCOL_TCP}>L4 TCP</option>
            </select>
          </div>
          <div className="form-field">
            <label>Listen Addr</label>
            <input value={newListen} onChange={(e) => setNewListen(e.target.value)} required />
          </div>
          <div className="form-field">
            <label>Upstream Addr</label>
            <input value={newUpstream} onChange={(e) => setNewUpstream(e.target.value)} required />
          </div>
          <div style={{ gridColumn: "1 / -1", display: "flex", gap: 8 }}>
            <button type="submit" className="primary" disabled={!nodeId || busy}>
              Create Proxy Route
            </button>
          </div>
        </form>
      )}

      <div className="topology-wrap">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          fitView
          onNodeClick={(_ev, node) => {
            if (node.id.startsWith("proxy-")) {
              setSelectedRouteId(node.id.slice("proxy-".length));
            }
          }}
          onEdgeClick={(_ev, edge) => {
            const rid = (edge.data as { routeId?: string } | undefined)?.routeId;
            if (rid) setSelectedRouteId(rid);
          }}
        >
          <Background color="#1e293b" gap={20} />
          <Controls />
          <MiniMap nodeColor="#38bdf8" maskColor="rgba(11,15,23,0.75)" />
        </ReactFlow>

        {selectedRouteId && (
          <form className="chaos-drawer" onSubmit={handleApplyChaos}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>Chaos Fault Drawer: {selectedRouteId}</strong>
              <button type="button" onClick={() => setSelectedRouteId(null)}>
                ✕
              </button>
            </div>

            <div className="form-grid">
              <div className="form-field">
                <label>Latency (ms)</label>
                <input value={latencyMs} onChange={(e) => setLatencyMs(e.target.value)} />
              </div>
              <div className="form-field">
                <label>Jitter (ms)</label>
                <input value={jitterMs} onChange={(e) => setJitterMs(e.target.value)} />
              </div>
              <div className="form-field">
                <label>Latency Prob [0-1]</label>
                <input value={latencyProb} onChange={(e) => setLatencyProb(e.target.value)} />
              </div>
              <div className="form-field">
                <label>Drop Prob [0-1]</label>
                <input value={dropProb} onChange={(e) => setDropProb(e.target.value)} />
              </div>
              <div className="form-field">
                <label>HTTP Abort Status</label>
                <input value={httpStatus} onChange={(e) => setHttpStatus(e.target.value)} />
              </div>
              <div className="form-field">
                <label>HTTP Abort Prob [0-1]</label>
                <input value={httpProb} onChange={(e) => setHttpProb(e.target.value)} />
              </div>
              <div className="form-field">
                <label>HTTP Path Prefix</label>
                <input
                  value={httpPathPrefix}
                  placeholder="/api"
                  onChange={(e) => setHttpPathPrefix(e.target.value)}
                />
              </div>
              <div className="form-field">
                <label>Throttle (bytes/sec)</label>
                <input value={throttleBps} onChange={(e) => setThrottleBps(e.target.value)} />
              </div>
            </div>

            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={resetConn}
                onChange={(e) => setResetConn(e.target.checked)}
              />
              TCP RST abort (SO_LINGER=0) on drop
            </label>

            <div className="form-field">
              <label>Auto-Revert TTL</label>
              <select value={ttlMs} onChange={(e) => setTtlMs(Number(e.target.value))}>
                {TTL_PRESETS.map((p) => (
                  <option key={p.ms} value={p.ms}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="submit" className="primary" disabled={busy}>
                Apply Chaos
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void clearChaos(selectedRouteId)}
              >
                Clear Chaos
              </button>
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => {
                  void deleteRoute(selectedRouteId);
                  setSelectedRouteId(null);
                }}
              >
                Delete Route
              </button>
            </div>

            {error && <span style={{ color: "#fca5a5" }}>{error}</span>}
          </form>
        )}
      </div>
    </div>
  );
}
