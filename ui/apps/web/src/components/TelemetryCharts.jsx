import React, { useEffect, useRef, useState } from "react";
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
  const [hasSamples, setHasSamples] = useState(() => {
    const s = store.getSnapshot();
    const id = s.selectedNodeId;
    return Boolean(id && s.ringsByNode[id]?.timestampsSec.length);
  });

  useEffect(() => {
    const hostEl = hostChartRef.current;
    const agentEl = agentChartRef.current;
    if (!hostEl || !agentEl) return undefined;

    const widthHost = Math.max(240, hostEl.clientWidth || 520);
    const widthAgent = Math.max(240, agentEl.clientWidth || 520);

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
          { stroke: "#93A299", grid: { stroke: "rgba(147, 162, 153, 0.14)" } },
          {
            stroke: "#93A299",
            grid: { stroke: "rgba(147, 162, 153, 0.14)" },
            values: (_u, vals) => vals.map((v) => `${v.toFixed(0)}%`),
          },
        ],
        series: [
          {},
          { label: "CPU %", stroke: "#68F12B", width: 2.2 },
          { label: "Mem Used %", stroke: "#EDF1EC", width: 2 },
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
          rss: {
            range: (_u, _min, max) => [0, Math.max(8.5, (Number.isFinite(max) ? max : 8) * 1.15)],
          },
          us: {
            range: (_u, _min, max) => [0, Math.max(500, (Number.isFinite(max) ? max : 500) * 1.2)],
          },
        },
        axes: [
          { stroke: "#93A299", grid: { stroke: "rgba(147, 162, 153, 0.14)" } },
          {
            scale: "rss",
            stroke: "#68F12B",
            grid: { stroke: "rgba(147, 162, 153, 0.14)" },
            values: (_u, vals) => vals.map((v) => `${v.toFixed(1)} MB`),
          },
          {
            side: 1,
            scale: "us",
            stroke: "#EDF1EC",
            grid: { show: false },
            values: (_u, vals) => vals.map((v) => `${v.toFixed(0)} µs`),
          },
        ],
        series: [
          {},
          { label: "aegisd RSS (MB)", scale: "rss", stroke: "#68F12B", width: 2.2 },
          { label: "Proc Scan (µs)", scale: "us", stroke: "#EDF1EC", width: 1.6 },
        ],
      },
      [new Float64Array(0), new Float64Array(0), new Float64Array(0)],
      agentEl,
    );

    let rafId = null;
    let sawSamples = false;

    const renderSeries = () => {
      rafId = null;
      const snap = store.getSnapshot();
      const targetId = selectedNodeId ?? snap.selectedNodeId;
      if (!targetId) {
        if (sawSamples) {
          sawSamples = false;
          setHasSamples(false);
        }
        return;
      }
      const rings = snap.ringsByNode[targetId];
      if (!rings || rings.timestampsSec.length === 0) {
        if (sawSamples) {
          sawSamples = false;
          setHasSamples(false);
        }
        return;
      }
      if (!sawSamples) {
        sawSamples = true;
        setHasSamples(true);
      }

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
      <div className="card chart-card">
        <div className="chart-header">
          <div>
            <strong>Host CPU, Memory &amp; PSI Pressure</strong>
            <div className="chart-sub">60s sliding window sampled at 10 Hz</div>
          </div>
          <span className="pill info">Float64Array</span>
        </div>
        <div ref={hostChartRef} style={{ display: hasSamples ? "block" : "none" }} />
        {!hasSamples && <div className="chart-empty">Waiting for live telemetry frames...</div>}
      </div>

      <div className="card chart-card">
        <div className="chart-header">
          <div>
            <strong>Data-Plane Agent Footprint</strong>
            <div className="chart-sub">aegisd resident memory vs /proc collection latency</div>
          </div>
          <span className="pill ok">&lt;8 MB Target</span>
        </div>
        <div ref={agentChartRef} style={{ display: hasSamples ? "block" : "none" }} />
        {!hasSamples && <div className="chart-empty">Waiting for agent health metrics...</div>}
      </div>
    </div>
  );
}
