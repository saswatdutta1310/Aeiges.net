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
                    No active proxy routes reported.
                  </td>
                </tr>
              ) : (
                routeStats.map((rs) => (
                  <tr key={rs.routeId}>
                    <td>{rs.routeId}</td>
                    <td>{protocolText(rs.protocol)}</td>
                    <td>
                      {rs.listenAddr} → {rs.upstreamAddr}
                    </td>
                    <td>{rs.activeConnections}</td>
                    <td>{rs.totalRequests}</td>
                    <td>{rs.faultsInjected}</td>
                    <td>{rs.droppedConnections}</td>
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
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              type="search"
              placeholder="Filter route, path, status, IP..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select value={faultFilter} onChange={(e) => setFaultFilter(e.target.value)}>
              <option value="all">All Flows</option>
              <option value="faults">Faults Only</option>
              <option value="dropped">Dropped Only</option>
            </select>
          </div>
        </div>

        <div style={{ maxHeight: 460, overflow: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Fault</th>
                <th>Route</th>
                <th>Protocol</th>
                <th>Source → Destination</th>
                <th>HTTP</th>
                <th>Latency</th>
                <th>Bytes (In/Out)</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ color: "var(--ink-muted)" }}>
                    No matching proxy flows yet.
                  </td>
                </tr>
              ) : (
                filtered.map((f, idx) => {
                  const badge = faultBadgeText(f.injectedFault, f.dropped, f.httpStatus);
                  return (
                    <tr key={`${f.flowId}-${f.timestampNs}-${idx}`}>
                      <td>
                        <span className={`pill ${badge.tone}`}>{badge.label}</span>
                      </td>
                      <td>{f.routeId}</td>
                      <td>{protocolText(f.protocol)}</td>
                      <td>
                        {f.sourceAddr}:{f.sourcePort} → {f.destAddr}:{f.destPort}
                      </td>
                      <td>
                        {f.httpMethod ? `${f.httpMethod} ${f.httpPath || "/"} (${f.httpStatus})` : "-"}
                      </td>
                      <td>{formatDurationNs(f.latencyNs)}</td>
                      <td>
                        {formatBytes(f.bytesIn)} / {formatBytes(f.bytesOut)}
                      </td>
                      <td style={{ color: "#9e1c21" }}>{f.errorMessage || "-"}</td>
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
