import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useAegisSelector, useAegisStore } from "@aegis/core";
import { formatBytes, processStateText } from "../utils";

export const ProcessTable = React.memo(function ProcessTable() {
  const store = useAegisStore();
  const selectedNodeId = useAegisSelector((s) => s.selectedNodeId);
  const [processes, setProcesses] = useState(() => {
    const s = store.getSnapshot();
    const id = s.selectedNodeId;
    return id ? (s.framesByNode[id]?.processes ?? []) : [];
  });

  useEffect(() => {
    const sync = () => {
      const s = store.getSnapshot();
      const id = selectedNodeId ?? s.selectedNodeId;
      setProcesses(id ? (s.framesByNode[id]?.processes ?? []) : []);
    };
    sync();
    const id = window.setInterval(sync, 500);
    return () => window.clearInterval(id);
  }, [store, selectedNodeId]);

  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [sortCol, setSortCol] = useState("cpu");
  const [desc, setDesc] = useState(true);
  const parentRef = useRef(null);

  const rows = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    const filtered = q
      ? processes.filter(
          (p) =>
            p.comm.toLowerCase().includes(q) ||
            p.cmdline.toLowerCase().includes(q) ||
            String(p.pid).includes(q) ||
            p.sandboxId.toLowerCase().includes(q),
        )
      : processes.slice();

    filtered.sort((a, b) => {
      let diff = 0;
      switch (sortCol) {
        case "cpu":
          diff = (a.cpuPercent ?? 0) - (b.cpuPercent ?? 0);
          break;
        case "rss":
          diff = Number(a.rssBytes ?? "0") - Number(b.rssBytes ?? "0");
          break;
        case "io":
          diff =
            Number(a.ioReadBytes ?? "0") +
            Number(a.ioWriteBytes ?? "0") -
            (Number(b.ioReadBytes ?? "0") + Number(b.ioWriteBytes ?? "0"));
          break;
        case "pid":
          diff = a.pid - b.pid;
          break;
        default:
          break;
      }
      return desc ? -diff : diff;
    });
    return filtered;
  }, [processes, deferredSearch, sortCol, desc]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 34,
    overscan: 8,
  });

  const toggleSort = (col) => {
    if (sortCol === col) {
      setDesc((d) => !d);
    } else {
      setSortCol(col);
      setDesc(true);
    }
  };

  return (
    <div className="card">
      <div className="table-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <strong>Linux Process Table ({rows.length} active)</strong>
          <span className="pill ok">Virtualized 60fps</span>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <input
            type="search"
            placeholder="Filter comm, cmdline, PID, sandbox..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ width: 250 }}
          />
          <button type="button" onClick={() => toggleSort("cpu")}>
            CPU {sortCol === "cpu" ? (desc ? "↓" : "↑") : ""}
          </button>
          <button type="button" onClick={() => toggleSort("rss")}>
            RSS {sortCol === "rss" ? (desc ? "↓" : "↑") : ""}
          </button>
          <button type="button" onClick={() => toggleSort("io")}>
            I/O {sortCol === "io" ? (desc ? "↓" : "↑") : ""}
          </button>
          <button type="button" onClick={() => toggleSort("pid")}>
            PID {sortCol === "pid" ? (desc ? "↓" : "↑") : ""}
          </button>
        </div>
      </div>

      <div ref={parentRef} className="virtual-scroll">
        <div className="proc-header">
          <span>PID</span>
          <span>PPID</span>
          <span>UID</span>
          <span>S</span>
          <span>THR</span>
          <span>CPU%</span>
          <span>RSS</span>
          <span>IO R+W</span>
          <span>SANDBOX</span>
          <span>COMMAND</span>
        </div>

        <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
          {virtualizer.getVirtualItems().map((vRow) => {
            const p = rows[vRow.index];
            const ioTotal = Number(p.ioReadBytes ?? "0") + Number(p.ioWriteBytes ?? "0");
            return (
              <div
                key={p.pid}
                className="proc-row"
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  height: `${vRow.size}px`,
                  transform: `translateY(${vRow.start}px)`,
                }}
              >
                <span>{p.pid}</span>
                <span>{p.ppid}</span>
                <span>{p.uid}</span>
                <span>{processStateText(p.state)}</span>
                <span>{p.numThreads}</span>
                <span style={{ color: p.cpuPercent > 50 ? "#E5484D" : "#207A0A", fontWeight: 700 }}>
                  {p.cpuPercent.toFixed(1)}%
                </span>
                <span>{formatBytes(p.rssBytes)}</span>
                <span>{formatBytes(ioTotal)}</span>
                <span className="truncate">
                  {p.sandboxId ? <span className="pill ok">{p.sandboxId}</span> : "-"}
                </span>
                <span className="truncate" title={p.cmdline || p.comm}>
                  {p.cmdline || p.comm}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});
