import React, { useDeferredValue, useEffect, useMemo, useState } from "react";
import { FaultType, useAegisSelector, useAegisStore } from "@aegis/core";
import { faultBadgeText, formatBytes, formatDurationNs, protocolText } from "../utils";

export const FlowStream = React.memo(function FlowStream() {
  const store = useAegisStore();
  const selectedNodeId = useAegisSelector((s) => s.selectedNodeId);

  const [snapshot, setSnapshot] = useState(() => {
    const s = store.getSnapshot();
    const id = s.selectedNodeId;
    return {
      flows: id ? (s.flowsByNode[id] ?? []) : [],
      routeStats: id ? (s.framesByNode[id]?.proxyStats ?? []) : [],
    };
  });

  useEffect(() => {
    const sync = () => {
      const s = store.getSnapshot();
      const id = selectedNodeId ?? s.selectedNodeId;
      setSnapshot({
        flows: id ? (s.flowsByNode[id] ?? []) : [],
        routeStats: id ? (s.framesByNode[id]?.proxyStats ?? []) : [],
      });
    };
    sync();
    const id = window.setInterval(sync, 500);
    return () => window.clearInterval(id);
  }, [store, selectedNodeId]);

  const { flows, routeStats } = snapshot;
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [faultFilter, setFaultFilter] = useState("all");

  const summary = useMemo(() => {
    let faultCount = 0;
    let droppedCount = 0;
    const latencies = [];
    for (const f of flows) {
      if (f.dropped) droppedCount++;
      if (f.dropped || f.injectedFault !== FaultType.FAULT_TYPE_NONE) faultCount++;
      const lat = Number(f.latencyNs ?? 0);
      if (Number.isFinite(lat) && lat >= 0) latencies.push(lat);
    }
    latencies.sort((a, b) => a - b);
    const p95 =
      latencies.length > 0
        ? latencies[Math.min(latencies.length - 1, Math.floor(0.95 * (latencies.length - 1)))]
        : 0;
    return { total: flows.length, faultCount, droppedCount, p95 };
  }, [flows]);

  const filtered = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return flows.filter((f) => {
      if (faultFilter === "faults" && f.injectedFault === FaultType.FAULT_TYPE_NONE && !f.dropped) {
        return false;
      }
      if (faultFilter === "dropped" && !f.dropped) {
        return false;
      }
      if (!q) return true;
      return (
        f.routeId.toLowerCase().includes(q) ||
        f.httpPath.toLowerCase().includes(q) ||
        f.httpMethod.toLowerCase().includes(q) ||
        f.sourceAddr.toLowerCase().includes(q) ||
        f.destAddr.toLowerCase().includes(q) ||
        String(f.httpStatus).includes(q)
      );
    });
  }, [flows, deferredSearch, faultFilter]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="summary-strip">
        <div className="summary-stat">
          <div className="summary-stat__label">Buffered Flows</div>
          <div className="summary-stat__val">{summary.total}</div>
        </div>
        <div className="summary-stat">
          <div className="summary-stat__label">Faults Injected</div>
          <div
            className="summary-stat__val"
            style={{ color: summary.faultCount > 0 ? "var(--amber)" : undefined }}
          >
            {summary.faultCount}
          </div>
        </div>
        <div className="summary-stat">
          <div className="summary-stat__label">Dropped / RST</div>
          <div
            className="summary-stat__val"
            style={{ color: summary.droppedCount > 0 ? "var(--coral)" : undefined }}
          >
            {summary.droppedCount}
          </div>
        </div>
        <div className="summary-stat">
          <div className="summary-stat__label">Window p95 Latency</div>
          <div className="summary-stat__val">
            {summary.p95 > 0 ? formatDurationNs(summary.p95) : "-"}
          </div>
        </div>
      </div>

      <div className="card">
        <div className="table-toolbar">
          <strong>Proxy Route Counters ({routeStats.length})</strong>
        </div>
        <div style={{ overflowX: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Route</th>
                <th>Protocol</th>
                <th>Listen → Upstream</th>
                <th>Active Conns</th>
                <th>Total Reqs</th>
                <th>Faults</th>
                <th>Dropped</th>
                <th>Bytes In / Out</th>
              </tr>
            </thead>
            <tbody>
              {routeStats.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ color: "var(--ink-muted)" }}>
                    No active proxy routes reported. Add one in the Topology tab to start capturing flows.
                  </td>
                </tr>
              ) : (
                routeStats.map((rs) => (
                  <tr key={rs.routeId}>
                    <td>
                      <strong>{rs.routeId}</strong>
                    </td>
                    <td>{protocolText(rs.protocol)}</td>
                    <td>
                      {rs.listenAddr} → {rs.upstreamAddr}
                    </td>
                    <td>{rs.activeConnections}</td>
                    <td>{rs.totalRequests}</td>
                    <td style={{ color: Number(rs.faultsInjected) > 0 ? "var(--amber)" : undefined }}>
                      {rs.faultsInjected}
                    </td>
                    <td style={{ color: Number(rs.droppedConnections) > 0 ? "var(--coral)" : undefined }}>
                      {rs.droppedConnections}
                    </td>
                    <td>
                      {formatBytes(rs.totalBytesIn)} / {formatBytes(rs.totalBytesOut)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <div className="table-toolbar">
          <strong>Live L4/L7 Proxy Flows ({filtered.length})</strong>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input
              type="search"
              aria-label="Filter proxy flows"
              placeholder="Filter route, path, status, IP..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button
              type="button"
              className={faultFilter === "all" ? "chip-active" : ""}
              onClick={() => setFaultFilter("all")}
            >
              All
            </button>
            <button
              type="button"
              className={faultFilter === "faults" ? "chip-active" : ""}
              onClick={() => setFaultFilter("faults")}
            >
              Faults ({summary.faultCount})
            </button>
            <button
              type="button"
              className={faultFilter === "dropped" ? "chip-active" : ""}
              onClick={() => setFaultFilter("dropped")}
            >
              Dropped ({summary.droppedCount})
            </button>
          </div>
        </div>

        <div style={{ maxHeight: 460, overflow: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Status</th>
                <th>Route</th>
                <th>Protocol</th>
                <th>Source → Destination</th>
                <th>HTTP Request</th>
                <th>Latency</th>
                <th>Bytes (In/Out)</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ color: "var(--ink-muted)", padding: "24px 10px" }}>
                    {flows.length === 0
                      ? "No proxy flows recorded yet on this node."
                      : "No flows match the active filter."}
                  </td>
                </tr>
              ) : (
                filtered.map((f, idx) => {
                  const badge = faultBadgeText(f.injectedFault, f.dropped, f.httpStatus);
                  const httpLabel = f.httpMethod
                    ? `${f.httpMethod} ${f.httpPath || "/"}${f.httpStatus > 0 ? ` · ${f.httpStatus}` : ""}`
                    : "-";
                  return (
                    <tr key={`${f.flowId}-${f.timestampNs}-${idx}`}>
                      <td>
                        <span className={`pill ${badge.tone}`}>{badge.label}</span>
                      </td>
                      <td>
                        <strong>{f.routeId}</strong>
                      </td>
                      <td>{protocolText(f.protocol)}</td>
                      <td>
                        {f.sourceAddr}:{f.sourcePort} → {f.destAddr}:{f.destPort}
                      </td>
                      <td>{httpLabel}</td>
                      <td>{formatDurationNs(f.latencyNs)}</td>
                      <td>
                        {formatBytes(f.bytesIn)} / {formatBytes(f.bytesOut)}
                      </td>
                      <td style={{ color: f.errorMessage ? "#9e1c21" : "var(--ink-muted)" }}>
                        {f.errorMessage || "-"}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
});
