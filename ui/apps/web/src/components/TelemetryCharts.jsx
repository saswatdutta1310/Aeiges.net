import React, { useEffect, useRef } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { DEFAULT_RING_CAPACITY, useAegisSelector, useAegisStore } from "@aegis/core";

/**
 * Imperative uPlot canvas charts fed directly from @aegis/core Float64Array ring buffers.
 * Updates via setData() inside requestAnimationFrame so 10Hz ticks cause zero React re-renders.
 */
export function TelemetryCharts() {
  const store = useAegisStore();
  const selectedNodeId = useAegisSelector((s) => s.selectedNodeId);

  const hostChartRef = useRef(null);
  const agentChartRef = useRef(null);

  useEffect(() => {
    const hostEl = hostChartRef.current;
    const agentEl = agentChartRef.current;
    if (!hostEl || !agentEl) return undefined;

    const widthHost = Math.max(340, hostEl.clientWidth || 520);
    const widthAgent = Math.max(340, agentEl.clientWidth || 520);

    const scratchTs = new Float64Array(DEFAULT_RING_CAPACITY);
    const scratchRssMb = new Float64Array(DEFAULT_RING_CAPACITY);
    const scratchScanUs = new Float64Array(DEFAULT_RING_CAPACITY);

    const hostPlot = new uPlot(
      {
        width: widthHost,
        height: 224,
        cursor: { drag: { x: false, y: false } },
        scales: {
          x: { time: true },
          y: { range: [0, 100] },
        },
        axes: [
          { stroke: "#8E9C94", grid: { stroke: "rgba(142, 156, 148, 0.14)" } },
          {
            stroke: "#8E9C94",
            grid: { stroke: "rgba(142, 156, 148, 0.14)" },
            values: (_u, vals) => vals.map((v) => `${v.toFixed(0)}%`),
          },
        ],
        series: [
          {},
          { label: "CPU %", stroke: "#68F12B", width: 2.2 },
          { label: "Mem Used %", stroke: "#F4F3EB", width: 2 },
          { label: "PSI CPU some10", stroke: "#D9822B", width: 1.6 },
        ],
      },
      [new Float64Array(0), new Float64Array(0), new Float64Array(0), new Float64Array(0)],
      hostEl,
    );

    const agentPlot = new uPlot(
      {
        width: widthAgent,
        height: 224,
        cursor: { drag: { x: false, y: false } },
        scales: {
          x: { time: true },
          rss: { auto: true },
          us: { auto: true },
        },
        axes: [
          { stroke: "#8E9C94", grid: { stroke: "rgba(142, 156, 148, 0.14)" } },
          {
            scale: "rss",
            stroke: "#68F12B",
            grid: { stroke: "rgba(142, 156, 148, 0.14)" },
            values: (_u, vals) => vals.map((v) => `${v.toFixed(1)} MB`),
          },
          {
            side: 1,
            scale: "us",
            stroke: "#F4F3EB",
            grid: { show: false },
            values: (_u, vals) => vals.map((v) => `${v.toFixed(0)} µs`),
          },
        ],
        series: [
          {},
          { label: "aegisd RSS (MB)", scale: "rss", stroke: "#68F12B", width: 2.2 },
          { label: "Proc Scan (µs)", scale: "us", stroke: "#F4F3EB", width: 1.6 },
        ],
      },
      [new Float64Array(0), new Float64Array(0), new Float64Array(0)],
      agentEl,
    );

    let rafId = null;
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
        scratchRssMb[i] = scratchRssMb[i] / (1024 * 1024);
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
      if (hostEl.clientWidth > 0) hostPlot.setSize({ width: hostEl.clientWidth, height: 224 });
      if (agentEl.clientWidth > 0) agentPlot.setSize({ width: agentEl.clientWidth, height: 224 });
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
          <strong>Host CPU / Memory / PSI (10Hz Ring Buffer)</strong>
          <span className="pill info">600 Samples · Float64Array</span>
        </div>
        <div ref={hostChartRef} />
      </div>
      <div className="card">
        <div className="chart-header">
          <strong>Data-Plane Footprint (aegisd RSS &amp; Scan Latency)</strong>
          <span className="pill ok">&lt;8 MB Target</span>
        </div>
        <div ref={agentChartRef} />
      </div>
    </div>
  );
}
