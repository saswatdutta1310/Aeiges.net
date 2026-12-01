import React, { useEffect, useMemo, useState } from "react";
import { Background, Controls, MarkerType, ReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  ChaosPolicy,
  ProxyProtocol,
  ProxyRouteConfig,
  useAegisSelector,
  useAegisStore,
  useChaosActions,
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

export const TopologyGraph = React.memo(function TopologyGraph() {
  const store = useAegisStore();
  const nodeId = useAegisSelector((s) => s.selectedNodeId);
  const { desiredState, activeTTLs, injectChaos, clearChaos, upsertRoute, deleteRoute, busy, error } =
    useChaosActions(nodeId);

  // Sample live counters (flows, routeStats, sandboxes, RSS) at 1Hz so ReactFlow stays 60fps smooth
  // while chaos/desired-state changes remain instantaneous.
  const [liveSnap, setLiveSnap] = useState(() => {
    const s = store.getSnapshot();
    const id = s.selectedNodeId;
    return {
      frame: id ? s.framesByNode[id] : undefined,
      flows: id ? (s.flowsByNode[id] ?? []) : [],
    };
  });

  useEffect(() => {
    const sync = () => {
      const s = store.getSnapshot();
      const id = nodeId ?? s.selectedNodeId;
      setLiveSnap({
        frame: id ? s.framesByNode[id] : undefined,
        flows: id ? (s.flowsByNode[id] ?? []) : [],
      });
    };
    sync();
    const id = window.setInterval(sync, 1000);
    return () => window.clearInterval(id);
  }, [store, nodeId, desiredState]);

  const frame = liveSnap.frame;
  const flows = liveSnap.flows;
  const routeStats = frame?.proxyStats ?? [];
  const sandboxes = frame?.sandboxes ?? [];

  const [selectedRouteId, setSelectedRouteId] = useState(null);
  const [showNewRoute, setShowNewRoute] = useState(false);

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

  const [newRouteId, setNewRouteId] = useState("edge-http");
  const [newListen, setNewListen] = useState("127.0.0.1:8088");
  const [newUpstream, setNewUpstream] = useState("127.0.0.1:9000");
  const [newProto, setNewProto] = useState(ProxyProtocol.PROXY_PROTOCOL_HTTP);

  const routes = useMemo(() => {
    const map = new Map();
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

  // Auto-select first route if current selection disappears
  useEffect(() => {
    if (selectedRouteId && !routes.some((r) => r.routeId === selectedRouteId)) {
      setSelectedRouteId(null);
    }
  }, [routes, selectedRouteId]);

  const selectedRoute = routes.find((r) => r.routeId === selectedRouteId);

  useEffect(() => {
    if (!selectedRoute) return;
    const c = selectedRoute.chaos;
    setLatencyMs(String(c?.latency?.delayMs ?? 250));
    setJitterMs(String(c?.latency?.jitterMs ?? 40));
    setLatencyProb(String(c?.latency?.probability ?? (c?.enabled ? 0 : 1.0)));
    setDropProb(String(c?.drop?.probability ?? 0));
    setResetConn(c?.drop?.resetConnection ?? true);
    setHttpStatus(String(c?.httpFault?.statusCode || 503));
    setHttpProb(String(c?.httpFault?.probability ?? 0));
    setHttpPathPrefix(c?.httpFault?.matchPathPrefix ?? "");
    setThrottleBps(String(c?.throttle?.bytesPerSec ?? "0"));
  }, [selectedRoute]);

  const statsByRoute = useMemo(() => new Map(routeStats.map((s) => [s.routeId, s])), [routeStats]);
  const ttlByRoute = useMemo(() => new Map(activeTTLs.map((t) => [t.route_id, t])), [activeTTLs]);

  const { nodes, edges } = useMemo(() => {
    const outNodes = [];
    const outEdges = [];

    const agentLabel = nodeId
      ? `aegisd (${frame?.hostname || nodeId})\nRSS: ${formatBytes(frame?.agentHealth?.rssBytes)}`
      : "No active node";

    outNodes.push({
      id: "agent-hub",
      position: { x: 40, y: 160 },
      data: { label: agentLabel },
      style: {
        background: "#161F1C",
        color: "#F4F3EB",
        border: "2px solid #68F12B",
        borderRadius: 10,
        padding: 12,
        fontFamily: "var(--font-mono)",
        fontSize: 12,
        fontWeight: 600,
        whiteSpace: "pre-line",
        width: 210,
      },
    });

    routes.forEach((r, idx) => {
      const y = 36 + idx * 136;
      const rs = statsByRoute.get(r.routeId);
      const ttl = ttlByRoute.get(r.routeId);
      const rps = computeRouteRps(flows, r.routeId);
      const p95 = p95LatencyNs(flows, r.routeId);
      const chaosOn = Boolean(r.chaos?.enabled);

      const faultBadges = [];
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
      const isSelected = selectedRouteId === r.routeId;

      outNodes.push({
        id: proxyNodeId,
        position: { x: 330, y },
        data: {
          label: `${r.routeId} [${protocolText(r.protocol)}]\n${r.listenAddr}\n${
            faultBadges.length > 0 ? `FAULT: ${faultBadges.join(" | ")}` : "HEALTHY"
          }${ttl ? ` (${Math.ceil(ttl.remaining_ms / 1000)}s)` : ""}`,
        },
        style: {
          background: chaosOn ? "#2B1416" : "#161F1C",
          color: "#F4F3EB",
          border: `${isSelected ? 3 : 2}px solid ${chaosOn ? "#E5484D" : "#68F12B"}`,
          borderRadius: 10,
          padding: 12,
          fontFamily: "var(--font-mono)",
          fontSize: 11,
          whiteSpace: "pre-line",
          width: 236,
          cursor: "pointer",
        },
      });

      outNodes.push({
        id: upstreamNodeId,
        position: { x: 660, y },
        data: {
          label: `Upstream\n${r.upstreamAddr}\nReqs: ${rs?.totalRequests ?? "0"} | Drops: ${rs?.droppedConnections ?? "0"}`,
        },
        style: {
          background: "#121917",
          color: "#C4CFC8",
          border: "1.5px solid #35453F",
          borderRadius: 10,
          padding: 12,
          fontFamily: "var(--font-mono)",
          fontSize: 11,
          whiteSpace: "pre-line",
          width: 196,
        },
      });

      outEdges.push({
        id: `e-agent-${r.routeId}`,
        source: "agent-hub",
        target: proxyNodeId,
        style: { stroke: "#68F12B", strokeWidth: 2 },
        markerEnd: { type: MarkerType.ArrowClosed, color: "#68F12B" },
      });

      outEdges.push({
        id: `e-route-${r.routeId}`,
        source: proxyNodeId,
        target: upstreamNodeId,
        label: `${rps.toFixed(1)} rps | p95 ${p95 > 0 ? formatDurationNs(p95) : "-"}`,
        labelStyle: { fill: chaosOn ? "#FFB4B7" : "#F4F3EB", fontSize: 11, fontWeight: 600 },
        labelBgStyle: { fill: chaosOn ? "#6E1A1E" : "#161F1C", fillOpacity: 0.94 },
        style: { stroke: chaosOn ? "#E5484D" : "#68F12B", strokeWidth: 2.4 },
        markerEnd: { type: MarkerType.ArrowClosed, color: chaosOn ? "#E5484D" : "#68F12B" },
        data: { routeId: r.routeId },
      });
    });

    sandboxes.forEach((sb, idx) => {
      const y = 300 + idx * 102;
      const sbNodeId = `sb-${sb.sandboxId}`;
      outNodes.push({
        id: sbNodeId,
        position: { x: 40, y },
        data: {
          label: `Sandbox: ${sb.sandboxId}\nPID ${sb.pid || "-"} | ${formatBytes(sb.memoryCurrentBytes)}`,
        },
        style: {
          background: "#14241A",
          color: "#D4FCD0",
          border: "1.5px solid #68F12B",
          borderRadius: 10,
          padding: 10,
          fontFamily: "var(--font-mono)",
          fontSize: 11,
          whiteSpace: "pre-line",
          width: 210,
        },
      });
      outEdges.push({
        id: `e-sb-${sb.sandboxId}`,
        source: "agent-hub",
        target: sbNodeId,
        style: { stroke: "#68F12B", strokeDasharray: "5 4" },
      });
    });

    return { nodes: outNodes, edges: outEdges };
  }, [nodeId, frame, routes, flows, sandboxes, statsByRoute, ttlByRoute, selectedRouteId]);

  const applyPreset = async (preset) => {
    if (!selectedRouteId) return;
    if (preset === "latency") {
      setLatencyMs("250");
      setJitterMs("40");
      setLatencyProb("1.0");
      setDropProb("0");
      setHttpProb("0");
      setThrottleBps("0");
      await injectChaos(
        selectedRouteId,
        ChaosPolicy.create({
          enabled: true,
          latency: { probability: 1, delayMs: 250, jitterMs: 40 },
        }),
        ttlMs,
      );
    } else if (preset === "http503") {
      setLatencyProb("0");
      setDropProb("0");
      setHttpStatus("503");
      setHttpProb("0.5");
      setThrottleBps("0");
      await injectChaos(
        selectedRouteId,
        ChaosPolicy.create({
          enabled: true,
          httpFault: {
            probability: 0.5,
            statusCode: 503,
            body: "aegis chaos fault injected",
            matchPathPrefix: httpPathPrefix,
            matchMethods: [],
          },
        }),
        ttlMs,
      );
    } else if (preset === "rst") {
      setLatencyProb("0");
      setDropProb("0.25");
      setResetConn(true);
      setHttpProb("0");
      setThrottleBps("0");
      await injectChaos(
        selectedRouteId,
        ChaosPolicy.create({
          enabled: true,
          drop: { probability: 0.25, resetConnection: true },
        }),
        ttlMs,
      );
    }
  };

  const handleApplyChaos = async (e) => {
    e.preventDefault();
    if (!selectedRouteId) return;
    const parseNum = (raw, fallback = 0) => {
      const trimmed = String(raw ?? "").trim();
      return trimmed === "" ? fallback : Number(trimmed);
    };
    const latP = parseNum(latencyProb, 0);
    const drpP = parseNum(dropProb, 0);
    const htpP = parseNum(httpProb, 0);
    const bps = parseNum(throttleBps, 0);
    const delayVal = parseNum(latencyMs, 0);
    const jitterVal = parseNum(jitterMs, 0);
    const statusVal = parseNum(httpStatus, 503);
    const anyFault = latP !== 0 || drpP !== 0 || htpP !== 0 || bps !== 0;

    const policy = ChaosPolicy.create({
      enabled: anyFault,
      latency:
        latP !== 0 ? { probability: latP, delayMs: delayVal, jitterMs: jitterVal } : undefined,
      drop: drpP !== 0 ? { probability: drpP, resetConnection: resetConn } : undefined,
      httpFault:
        htpP !== 0
          ? {
              probability: htpP,
              statusCode: statusVal,
              body: "aegis chaos fault injected",
              matchPathPrefix: httpPathPrefix,
              matchMethods: [],
            }
          : undefined,
      throttle:
        bps > 0 ? { bytesPerSec: String(bps), burstBytes: String(Math.max(16384, bps)) } : undefined,
    });
    await injectChaos(selectedRouteId, policy, ttlMs);
  };

  const handleCreateRoute = async (e) => {
    e.preventDefault();
    if (!newRouteId.trim()) return;
    const res = await upsertRoute(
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
    if (res) {
      setSelectedRouteId(newRouteId.trim());
      setShowNewRoute(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="table-toolbar" style={{ marginBottom: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <strong>Service &amp; Chaos Proxy Topology</strong>
          <span className="pill info">Click any route node or edge to inject faults</span>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {routes.length > 0 && !selectedRouteId && (
            <button type="button" onClick={() => setSelectedRouteId(routes[0].routeId)}>
              Inspect {routes[0].routeId}
            </button>
          )}
          <button type="button" className="primary" onClick={() => setShowNewRoute((v) => !v)}>
            {showNewRoute ? "Close Route Form" : "+ Add Proxy Route"}
          </button>
        </div>
      </div>

      {showNewRoute && (
        <form onSubmit={handleCreateRoute} className="card form-grid">
          <div className="form-field">
            <label>Route ID</label>
            <input value={newRouteId} onChange={(e) => setNewRouteId(e.target.value)} required />
          </div>
          <div className="form-field">
            <label>Protocol</label>
            <select value={newProto} onChange={(e) => setNewProto(Number(e.target.value))}>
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
          <div style={{ gridColumn: "1 / -1", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <button type="submit" className="primary" disabled={!nodeId || busy}>
              Create Proxy Route
            </button>
            {error && (
              <div className="form-error-banner" role="alert">
                {error}
              </div>
            )}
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
            const rid = edge.data?.routeId;
            if (rid) setSelectedRouteId(rid);
          }}
        >
          <Background color="#23302B" gap={24} />
          <Controls />
        </ReactFlow>

        {selectedRouteId && (
          <form className="chaos-drawer" onSubmit={handleApplyChaos}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontFamily: "var(--font-display)", fontSize: 16 }}>
                CHAOS // {selectedRouteId}
              </strong>
              <button type="button" onClick={() => setSelectedRouteId(null)} aria-label="Close chaos drawer">
                ✕
              </button>
            </div>

            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button type="button" disabled={busy} onClick={() => void applyPreset("latency")}>
                +250ms Latency
              </button>
              <button type="button" disabled={busy} onClick={() => void applyPreset("http503")}>
                50% HTTP 503
              </button>
              <button type="button" disabled={busy} onClick={() => void applyPreset("rst")}>
                25% TCP RST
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
              <button type="button" disabled={busy} onClick={() => void clearChaos(selectedRouteId)}>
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

            {error && (
              <div className="form-error-banner" role="alert">
                {error}
              </div>
            )}
          </form>
        )}
      </div>
    </div>
  );
});
