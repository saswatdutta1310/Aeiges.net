import React, { useEffect, useRef } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { DEFAULT_RING_CAPACITY, useAegisStore, useNodes } from "@aegis/core";

/**
 * Imperative uPlot canvas charts fed directly from @aegis/core Float64Array ring buffers.
 * Subscribes directly to AegisTelemetryStore and updates via setData() inside
 * requestAnimationFrame so 10Hz ticks cause zero React re-renders.
 */
export function TelemetryCharts(): React.ReactElement {
  const store = useAegisStore();
  const { selectedNodeId } = useNodes();

  const hostChartRef = useRef<HTMLDivElement | null>(null);
  const agentChartRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const hostEl = hostChartRef.current;
    const agentEl = agentChartRef.current;
    if (!hostEl || !agentEl) return;

    const widthHost = Math.max(360, hostEl.clientWidth || 520);
    const widthAgent = Math.max(360, agentEl.clientWidth || 520);

    // Pre-allocated scratch Float64Arrays for agent RSS (MB) & scan duration (us)
    const scratchTs = new Float64Array(DEFAULT_RING_CAPACITY);
    const scratchRssMb = new Float64Array(DEFAULT_RING_CAPACITY);
    const scratchScanUs = new Float64Array(DEFAULT_RING_CAPACITY);

    const hostPlot = new uPlot(
      {
        width: widthHost,
        height: 220,
        cursor: { drag: { x: false, y: false } },
        scales: {
          x: { time: true },
          y: { range: [0, 100] },
        },
        axes: [
          { stroke: "#8fa3bf", grid: { stroke: "rgba(37,49,73,0.5)" } },
          {
            stroke: "#8fa3bf",
            grid: { stroke: "rgba(37,49,73,0.5)" },
            values: (_u, vals) => vals.map((v) => `${v.toFixed(0)}%`),
          },
        ],
        series: [
          {},
          { label: "CPU %", stroke: "#22c55e", width: 2 },
          { label: "Mem Used %", stroke: "#38bdf8", width: 2 },
          { label: "PSI CPU some10", stroke: "#f59e0b", width: 1.5 },
        ],
      },
      [new Float64Array(0), new Float64Array(0), new Float64Array(0), new Float64Array(0)],
      hostEl,
    );

    const agentPlot = new uPlot(
      {
        width: widthAgent,
        height: 220,
        cursor: { drag: { x: false, y: false } },
        scales: {
          x: { time: true },
          rss: { auto: true },
          us: { auto: true },
        },
        axes: [
          { stroke: "#8fa3bf", grid: { stroke: "rgba(37,49,73,0.5)" } },
          {
            scale: "rss",
            stroke: "#c084fc",
            grid: { stroke: "rgba(37,49,73,0.5)" },
            values: (_u, vals) => vals.map((v) => `${v.toFixed(1)} MB`),
          },
          {
            side: 1,
            scale: "us",
            stroke: "#38bdf8",
            grid: { show: false },
            values: (_u, vals) => vals.map((v) => `${v.toFixed(0)} µs`),
          },
        ],
        series: [
          {},
          { label: "aegisd RSS (MB)", scale: "rss", stroke: "#c084fc", width: 2 },
          { label: "Proc Scan (µs)", scale: "us", stroke: "#38bdf8", width: 1.5 },
        ],
      },
      [new Float64Array(0), new Float64Array(0), new Float64Array(0)],
      agentEl,
    );

    let rafId: number | null = null;
    const renderSeries = () => {
      rafId = null;
      const snap = store.getSnapshot();
      const targetId = selectedNodeId ?? snap.selectedNodeId;
      if (!targetId) return;
      const rings = snap.ringsByNode[targetId];
      if (!rings || rings.timestampsSec.length === 0) return;

      const [tArr, cpuArr, memArr, psiArr] = rings.getChartSeries();
      hostPlot.setData([tArr, cpuArr, memArr, psiArr]);

      const n = rings.timestampsSec.copyTo(scratchTs);
      rings.agentRssBytes.copyTo(scratchRssMb);
      for (let i = 0; i < n; i++) {
        scratchRssMb[i] = scratchRssMb[i]! / (1024 * 1024);
      }
      rings.collectionDurationUs.copyTo(scratchScanUs);
      agentPlot.setData([
        scratchTs.subarray(0, n),
        scratchRssMb.subarray(0, n),
        scratchScanUs.subarray(0, n),
      ]);
    };

    const scheduleRender = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(renderSeries);
    };

    renderSeries();
    const unsubscribe = store.subscribe(scheduleRender);

    const observer = new ResizeObserver(() => {
      if (hostEl.clientWidth > 0) hostPlot.setSize({ width: hostEl.clientWidth, height: 220 });
      if (agentEl.clientWidth > 0) agentPlot.setSize({ width: agentEl.clientWidth, height: 220 });
    });
    observer.observe(hostEl);
    observer.observe(agentEl);

    return () => {
      unsubscribe();
      observer.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      hostPlot.destroy();
      agentPlot.destroy();
    };
  }, [store, selectedNodeId]);

  return (
    <div className="charts-grid">
      <div className="card">
        <div className="chart-header">
          <strong>Host CPU / Memory / PSI (10Hz Ring Buffer, 600 samples)</strong>
          <span className="pill info">Zero-GC Float64Array</span>
        </div>
        <div ref={hostChartRef} />
      </div>
      <div className="card">
        <div className="chart-header">
          <strong>Data-Plane Footprint (aegisd RSS &lt; 8 MB &amp; Scan Latency)</strong>
          <span className="pill ok">uPlot Canvas</span>
        </div>
        <div ref={agentChartRef} />
      </div>
    </div>
  );
}
