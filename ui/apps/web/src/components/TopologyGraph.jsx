import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useReactFlow,
} from "@xyflow/react";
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
  formatRemainingTtl,
  p95LatencyNs,
  protocolText,
  validateChaosInputs,
  validateHostPort,
} from "../utils";

const TTL_PRESETS = [
  { label: "10s", ms: 10_000 },
  { label: "30s", ms: 30_000 },
  { label: "60s", ms: 60_000 },
  { label: "5m", ms: 300_000 },
  { label: "Permanent", ms: 0 },
];

const AgentNode = React.memo(function AgentNode({ data }) {
  return (
    <div className="rf-node rf-node--agent">
      <Handle type="source" position={Position.Right} style={{ background: "#68F12B" }} />
      <div className="rf-node__head">
        <span className="rf-node__title">aegisd</span>
        <span className="rf-node__tag">AGENT</span>
      </div>
      <div className="rf-node__meta">
        <div>Host: {data.hostname}</div>
        <div>
          RSS: {data.rss} · {data.routeCount} routes · {data.sandboxCount} sandboxes
        </div>
      </div>
    </div>
  );
});

const ProxyRouteNode = React.memo(function ProxyRouteNode({ data }) {
  return (
    <div
      className={`rf-node rf-node--proxy ${data.chaosOn ? "is-chaos" : ""} ${data.isSelected ? "is-selected" : ""}`}
    >
      <Handle type="target" position={Position.Left} style={{ background: "#68F12B" }} />
      <Handle
        type="source"
        position={Position.Right}
        style={{ background: data.chaosOn ? "#E5484D" : "#68F12B" }}
      />
      <div className="rf-node__head">
        <span className="rf-node__title" title={data.routeId}>
          {data.routeId}
        </span>
        <span className={`rf-node__tag ${data.chaosOn ? "danger" : ""}`}>{data.protocol}</span>
      </div>
      <div className="rf-node__meta">
        <div>Listen {data.listenAddr}</div>
        <div>
          {data.rps} rps · p95 {data.p95}
        </div>
      </div>
      <div className="rf-node__badges">
        {data.faultBadges.length > 0 ? (
          data.faultBadges.map((b) => (
            <span key={b} className="pill danger" style={{ fontSize: 10, padding: "1px 6px" }}>
              {b}
            </span>
          ))
        ) : (
          <span className="pill ok" style={{ fontSize: 10, padding: "1px 6px" }}>
            HEALTHY
          </span>
        )}
        {data.ttlLabel && (
          <span className="pill warn" style={{ fontSize: 10, padding: "1px 6px" }}>
            TTL {data.ttlLabel}
          </span>
        )}
      </div>
    </div>
  );
});

const UpstreamNode = React.memo(function UpstreamNode({ data }) {
  return (
    <div className="rf-node rf-node--upstream">
      <Handle type="target" position={Position.Left} style={{ background: "#68F12B" }} />
      <div className="rf-node__head">
        <span className="rf-node__title">Upstream</span>
        <span className="rf-node__tag">TARGET</span>
      </div>
      <div className="rf-node__meta">
        <div>{data.upstreamAddr}</div>
        <div>
          Reqs {data.totalRequests} · Faults {data.faultsInjected} · Drops {data.droppedConnections}
        </div>
      </div>
    </div>
  );
});

const SandboxNode = React.memo(function SandboxNode({ data }) {
  return (
    <div className="rf-node rf-node--sandbox">
      <Handle type="target" position={Position.Left} style={{ background: "#68F12B" }} />
      <div className="rf-node__head">
        <span className="rf-node__title" title={data.sandboxId}>
          {data.sandboxId}
        </span>
        <span className="rf-node__tag">SANDBOX</span>
      </div>
      <div className="rf-node__meta">
        PID {data.pid} · Mem {data.mem}
      </div>
    </div>
  );
});

const NODE_TYPES = {
  agent: AgentNode,
  proxy: ProxyRouteNode,
  upstream: UpstreamNode,
  sandbox: SandboxNode,
};

function FitViewSync({ fitKey }) {
  const { fitView } = useReactFlow();
  const prevKeyRef = useRef("");

  useEffect(() => {
    if (prevKeyRef.current === fitKey) return;
    prevKeyRef.current = fitKey;
    const id = window.requestAnimationFrame(() => {
      void fitView({ padding: 0.18, duration: 200 });
    });
    return () => window.cancelAnimationFrame(id);
  }, [fitKey, fitView]);

  return null;
}

export const TopologyGraph = React.memo(function TopologyGraph() {
  const store = useAegisStore();
  const nodeId = useAegisSelector((s) => s.selectedNodeId);
  const { desiredState, activeTTLs, injectChaos, clearChaos, upsertRoute, deleteRoute, busy, error } =
    useChaosActions(nodeId);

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
  const [localError, setLocalError] = useState(undefined);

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

  useEffect(() => {
    if (selectedRouteId && !routes.some((r) => r.routeId === selectedRouteId)) {
      setSelectedRouteId(null);
    }
  }, [routes, selectedRouteId]);

  const selectedRoute = routes.find((r) => r.routeId === selectedRouteId);

  const loadFormFromRoute = useCallback((route) => {
    if (!route) return;
    const c = route.chaos;
    setLatencyMs(String(c?.latency?.delayMs ?? 250));
    setJitterMs(String(c?.latency?.jitterMs ?? 40));
    setLatencyProb(String(c?.latency?.probability ?? (c?.enabled ? 0 : 1.0)));
    setDropProb(String(c?.drop?.probability ?? 0));
    setResetConn(c?.drop?.resetConnection ?? true);
    setHttpStatus(String(c?.httpFault?.statusCode || 503));
    setHttpProb(String(c?.httpFault?.probability ?? 0));
    setHttpPathPrefix(c?.httpFault?.matchPathPrefix ?? "");
    setThrottleBps(String(c?.throttle?.bytesPerSec ?? "0"));
    setLocalError(undefined);
  }, []);

  // Only populate drawer inputs when the selected route ID changes (never overwrite live typing on 1s polls).
  const loadedRouteRef = useRef(null);
  useEffect(() => {
    if (!selectedRouteId) {
      loadedRouteRef.current = null;
      return;
    }
    const key = `${nodeId ?? ""}:${selectedRouteId}`;
    if (loadedRouteRef.current === key) return;
    if (selectedRoute) {
      loadedRouteRef.current = key;
      loadFormFromRoute(selectedRoute);
    }
  }, [nodeId, selectedRouteId, selectedRoute, loadFormFromRoute]);

  const statsByRoute = useMemo(() => new Map(routeStats.map((s) => [s.routeId, s])), [routeStats]);
  const ttlByRoute = useMemo(() => new Map(activeTTLs.map((t) => [t.route_id, t])), [activeTTLs]);

  const { nodes, edges } = useMemo(() => {
    const outNodes = [];
    const outEdges = [];

    const agentY = routes.length > 1 ? Math.max(80, ((routes.length - 1) * 144) / 2) : 120;

    outNodes.push({
      id: "agent-hub",
      type: "agent",
      position: { x: 32, y: agentY },
      data: {
        hostname: frame?.hostname || nodeId || "none",
        rss: formatBytes(frame?.agentHealth?.rssBytes),
        routeCount: routes.length,
        sandboxCount: sandboxes.length,
      },
    });

    routes.forEach((r, idx) => {
      const y = 32 + idx * 144;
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
        faultBadges.push(`CAP ${formatBytes(r.chaos.throttle.bytesPerSec)}/s`);
      }

      const proxyNodeId = `proxy-${r.routeId}`;
      const upstreamNodeId = `upstream-${r.routeId}`;
      const isSelected = selectedRouteId === r.routeId;

      outNodes.push({
        id: proxyNodeId,
        type: "proxy",
        position: { x: 330, y },
        data: {
          routeId: r.routeId,
          protocol: protocolText(r.protocol),
          listenAddr: r.listenAddr,
          rps: rps.toFixed(1),
          p95: p95 > 0 ? formatDurationNs(p95) : "-",
          chaosOn,
          isSelected,
          faultBadges,
          ttlLabel: ttl ? formatRemainingTtl(ttl.remaining_ms) : "",
        },
      });

      outNodes.push({
        id: upstreamNodeId,
        type: "upstream",
        position: { x: 675, y },
        data: {
          upstreamAddr: r.upstreamAddr,
          totalRequests: rs?.totalRequests ?? "0",
          faultsInjected: rs?.faultsInjected ?? "0",
          droppedConnections: rs?.droppedConnections ?? "0",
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
        label: `${rps.toFixed(1)} rps · p95 ${p95 > 0 ? formatDurationNs(p95) : "-"}`,
        labelStyle: { fill: chaosOn ? "#FFB4B7" : "#EDF1EC", fontSize: 11, fontWeight: 600 },
        labelBgStyle: { fill: chaosOn ? "#5C1518" : "#131D19", fillOpacity: 0.94 },
        style: { stroke: chaosOn ? "#E5484D" : "#68F12B", strokeWidth: 2.4 },
        markerEnd: { type: MarkerType.ArrowClosed, color: chaosOn ? "#E5484D" : "#68F12B" },
        data: { routeId: r.routeId },
      });
    });

    const sbStartY = Math.max(agentY + 120, routes.length * 144 + 28);
    sandboxes.forEach((sb, idx) => {
      const y = sbStartY + idx * 92;
      const sbNodeId = `sb-${sb.sandboxId}`;
      outNodes.push({
        id: sbNodeId,
        type: "sandbox",
        position: { x: 330, y },
        data: {
          sandboxId: sb.sandboxId,
          pid: sb.pid || "-",
          mem: formatBytes(sb.memoryCurrentBytes),
        },
      });
      outEdges.push({
        id: `e-sb-${sb.sandboxId}`,
        source: "agent-hub",
        target: sbNodeId,
        style: { stroke: "#68F12B", strokeDasharray: "5 4", strokeWidth: 1.6 },
      });
    });

    return { nodes: outNodes, edges: outEdges };
  }, [nodeId, frame, routes, flows, sandboxes, statsByRoute, ttlByRoute, selectedRouteId]);

  const fitKey = `${nodeId ?? ""}:${routes.map((r) => r.routeId).join(",")}:${sandboxes
    .map((s) => s.sandboxId)
    .join(",")}`;

  const applyPreset = async (preset) => {
    if (!selectedRouteId) return;
    setLocalError(undefined);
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
    } else if (preset === "throttle") {
      setLatencyProb("0");
      setDropProb("0");
      setHttpProb("0");
      setThrottleBps("65536");
      await injectChaos(
        selectedRouteId,
        ChaosPolicy.create({
          enabled: true,
          throttle: { bytesPerSec: "65536", burstBytes: "16384" },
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

    const validationErr = validateChaosInputs({
      latencyProb: latP,
      delayMs: delayVal,
      jitterMs: jitterVal,
      dropProb: drpP,
      httpProb: htpP,
      httpStatus: statusVal,
      throttleBps: bps,
    });
    if (validationErr) {
      setLocalError(validationErr);
      return;
    }

    setLocalError(undefined);
    const anyFault = latP > 0 || drpP > 0 || htpP > 0 || bps > 0;
    const policy = ChaosPolicy.create({
      enabled: anyFault,
      latency:
        latP > 0
          ? { probability: latP, delayMs: Math.round(delayVal), jitterMs: Math.round(jitterVal) }
          : undefined,
      drop: drpP > 0 ? { probability: drpP, resetConnection: resetConn } : undefined,
      httpFault:
        htpP > 0
          ? {
              probability: htpP,
              statusCode: statusVal,
              body: "aegis chaos fault injected",
              matchPathPrefix: httpPathPrefix,
              matchMethods: [],
            }
          : undefined,
      throttle:
        bps > 0
          ? {
              bytesPerSec: String(Math.round(bps)),
              burstBytes: String(Math.max(16384, Math.round(bps))),
            }
          : undefined,
    });
    await injectChaos(selectedRouteId, policy, ttlMs);
  };

  const handleCreateRoute = async (e) => {
    e.preventDefault();
    const id = newRouteId.trim();
    if (!id) {
      setLocalError("Route ID is required.");
      return;
    }
    const listenErr = validateHostPort("Listen address", newListen);
    if (listenErr) {
      setLocalError(listenErr);
      return;
    }
    const upstreamErr = validateHostPort("Upstream address", newUpstream);
    if (upstreamErr) {
      setLocalError(upstreamErr);
      return;
    }
    setLocalError(undefined);
    const res = await upsertRoute(
      ProxyRouteConfig.create({
        routeId: id,
        listenAddr: newListen.trim(),
        upstreamAddr: newUpstream.trim(),
        protocol: newProto,
        enabled: true,
        connectTimeoutMs: 2000,
      }),
      0,
    );
    if (res) {
      setSelectedRouteId(id);
      setShowNewRoute(false);
    }
  };

  const handleDeleteRoute = async () => {
    if (!selectedRouteId) return;
    setLocalError(undefined);
    const res = await deleteRoute(selectedRouteId);
    if (res) {
      setSelectedRouteId(null);
    }
  };

  const displayError = localError || error;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div className="table-toolbar" style={{ marginBottom: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <strong>Active Routes ({routes.length})</strong>
          <span className="pill info">Click any route card or edge to inject chaos</span>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {routes.length > 0 && !selectedRouteId && (
            <button type="button" onClick={() => setSelectedRouteId(routes[0].routeId)}>
              Inspect {routes[0].routeId}
            </button>
          )}
          <button
            type="button"
            className="primary"
            onClick={() => {
              setLocalError(undefined);
              setShowNewRoute((v) => !v);
            }}
          >
            {showNewRoute ? "Close Route Form" : "+ Add Proxy Route"}
          </button>
        </div>
      </div>

      {showNewRoute && (
        <form onSubmit={handleCreateRoute} className="card form-grid">
          <div className="form-field">
            <label htmlFor="new-route-id">Route ID</label>
            <input
              id="new-route-id"
              value={newRouteId}
              onChange={(e) => setNewRouteId(e.target.value)}
              required
            />
          </div>
          <div className="form-field">
            <label htmlFor="new-route-proto">Protocol</label>
            <select
              id="new-route-proto"
              value={newProto}
              onChange={(e) => setNewProto(Number(e.target.value))}
            >
              <option value={ProxyProtocol.PROXY_PROTOCOL_HTTP}>L7 HTTP</option>
              <option value={ProxyProtocol.PROXY_PROTOCOL_TCP}>L4 TCP</option>
            </select>
          </div>
          <div className="form-field">
            <label htmlFor="new-route-listen">Listen Address (host:port)</label>
            <input
              id="new-route-listen"
              value={newListen}
              onChange={(e) => setNewListen(e.target.value)}
              required
            />
          </div>
          <div className="form-field">
            <label htmlFor="new-route-upstream">Upstream Address (host:port)</label>
            <input
              id="new-route-upstream"
              value={newUpstream}
              onChange={(e) => setNewUpstream(e.target.value)}
              required
            />
          </div>
          <div style={{ gridColumn: "1 / -1", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <button type="submit" className="primary" disabled={!nodeId || busy}>
              {busy ? "Creating..." : "Create Proxy Route"}
            </button>
            {displayError && (
              <div className="form-error-banner" role="alert">
                {displayError}
              </div>
            )}
          </div>
        </form>
      )}

      <div className="topology-wrap">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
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
          <FitViewSync fitKey={fitKey} />
          <Background color="#22302A" gap={24} />
          <Controls />
        </ReactFlow>

        {selectedRouteId && (
          <form className="chaos-drawer" onSubmit={handleApplyChaos}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <strong style={{ fontFamily: "var(--font-display)", fontSize: 16 }}>
                CHAOS // {selectedRouteId}
              </strong>
              <div style={{ display: "flex", gap: 6 }}>
                {selectedRoute && (
                  <button
                    type="button"
                    onClick={() => loadFormFromRoute(selectedRoute)}
                    title="Reload values from active route policy"
                  >
                    Sync
                  </button>
                )}
                <button type="button" onClick={() => setSelectedRouteId(null)} aria-label="Close chaos drawer">
                  ✕
                </button>
              </div>
            </div>

            <div className="chaos-group">
              <div className="chaos-group-title">Quick Fault Presets</div>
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
                <button type="button" disabled={busy} onClick={() => void applyPreset("throttle")}>
                  64 KB/s Cap
                </button>
              </div>
            </div>

            <div className="chaos-group">
              <div className="chaos-group-title">Latency &amp; Jitter</div>
              <div className="form-grid">
                <div className="form-field">
                  <label htmlFor="chaos-delay">Delay (ms)</label>
                  <input id="chaos-delay" value={latencyMs} onChange={(e) => setLatencyMs(e.target.value)} />
                </div>
                <div className="form-field">
                  <label htmlFor="chaos-jitter">Jitter (ms)</label>
                  <input id="chaos-jitter" value={jitterMs} onChange={(e) => setJitterMs(e.target.value)} />
                </div>
                <div className="form-field" style={{ gridColumn: "1 / -1" }}>
                  <label htmlFor="chaos-lat-prob">Latency Probability [0 - 1]</label>
                  <input
                    id="chaos-lat-prob"
                    value={latencyProb}
                    onChange={(e) => setLatencyProb(e.target.value)}
                  />
                </div>
              </div>
            </div>

            <div className="chaos-group">
              <div className="chaos-group-title">Packet Drop &amp; HTTP Abort</div>
              <div className="form-grid">
                <div className="form-field">
                  <label htmlFor="chaos-drop-prob">Drop Prob [0 - 1]</label>
                  <input id="chaos-drop-prob" value={dropProb} onChange={(e) => setDropProb(e.target.value)} />
                </div>
                <div className="form-field">
                  <label htmlFor="chaos-http-status">HTTP Status</label>
                  <input
                    id="chaos-http-status"
                    value={httpStatus}
                    onChange={(e) => setHttpStatus(e.target.value)}
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="chaos-http-prob">HTTP Abort Prob [0 - 1]</label>
                  <input id="chaos-http-prob" value={httpProb} onChange={(e) => setHttpProb(e.target.value)} />
                </div>
                <div className="form-field">
                  <label htmlFor="chaos-http-path">Path Prefix</label>
                  <input
                    id="chaos-http-path"
                    value={httpPathPrefix}
                    placeholder="/api"
                    onChange={(e) => setHttpPathPrefix(e.target.value)}
                  />
                </div>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={resetConn}
                  onChange={(e) => setResetConn(e.target.checked)}
                />
                Send TCP RST (SO_LINGER=0) on drop
              </label>
            </div>

            <div className="chaos-group">
              <div className="chaos-group-title">Bandwidth &amp; Auto-Revert TTL</div>
              <div className="form-grid">
                <div className="form-field">
                  <label htmlFor="chaos-throttle">Throttle (bytes/sec)</label>
                  <input
                    id="chaos-throttle"
                    value={throttleBps}
                    onChange={(e) => setThrottleBps(e.target.value)}
                  />
                </div>
                <div className="form-field">
                  <label htmlFor="chaos-ttl">Auto-Revert TTL</label>
                  <select id="chaos-ttl" value={ttlMs} onChange={(e) => setTtlMs(Number(e.target.value))}>
                    {TTL_PRESETS.map((p) => (
                      <option key={p.ms} value={p.ms}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="submit" className="primary" disabled={busy}>
                {busy ? "Applying..." : "Apply Chaos"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setLocalError(undefined);
                  void clearChaos(selectedRouteId);
                }}
              >
                Clear Chaos
              </button>
              <button type="button" className="danger" disabled={busy} onClick={() => void handleDeleteRoute()}>
                Delete Route
              </button>
            </div>

            {displayError && (
              <div className="form-error-banner" role="alert">
                {displayError}
              </div>
            )}
          </form>
        )}
      </div>
    </div>
  );
});
