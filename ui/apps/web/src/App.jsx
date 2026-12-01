import React, { useEffect, useRef, useState } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";
import { useChaosActions, useFlows, useNodes, useSandboxes, useTelemetry } from "@aegis/core";
import { FlowStream } from "./components/FlowStream";
import { HeroCanvas } from "./components/HeroCanvas";
import { KineticMarquee } from "./components/KineticMarquee";
import { ProcessTable } from "./components/ProcessTable";
import { SandboxPanel } from "./components/SandboxPanel";
import { TelemetryCharts } from "./components/TelemetryCharts";
import { TopologyGraph } from "./components/TopologyGraph";
import { formatBytes, formatUptime } from "./utils";

gsap.registerPlugin(ScrollTrigger);

const TABS = [
  { id: "overview", label: "Observatory" },
  { id: "topology", label: "Chaos Topology" },
  { id: "processes", label: "Processes" },
  { id: "flows", label: "L4/L7 Flows" },
  { id: "sandboxes", label: "Sandboxes" },
];

export function App() {
  const [activeTab, setActiveTab] = useState("overview");
  const { nodes, selectedNodeId, selectNode, connectionStatus, lastError } = useNodes();
  const { frame } = useTelemetry(selectedNodeId);
  const { desiredState, activeTTLs } = useChaosActions(selectedNodeId);
  const { routeStats } = useFlows(selectedNodeId);
  const { sandboxes } = useSandboxes(selectedNodeId);

  const shellRef = useRef(null);
  const lenisRef = useRef(null);
  const primaryCtaRef = useRef(null);

  const host = frame?.host;
  const memTotal = Number(host?.memTotalBytes ?? "0");
  const memAvail = Number(host?.memAvailableBytes ?? "0");
  const memUsed = memTotal >= memAvail ? memTotal - memAvail : 0;
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;
  const cpuPct = host?.cpuUsagePercent ?? 0;

  const health = frame?.agentHealth;
  const rssBytes = Number(health?.rssBytes ?? "0");
  const rssOk = rssBytes <= 8 * 1024 * 1024;

  const statusTone =
    connectionStatus === "connected"
      ? "ok"
      : connectionStatus === "connecting" || connectionStatus === "reconnecting"
        ? "warn"
        : "danger";

  // Smooth inertial scrolling via Lenis + GSAP ScrollTrigger choreography
  useEffect(() => {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const lenis = new Lenis({
      duration: 1.05,
      easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
      smoothWheel: !reduceMotion,
    });
    lenisRef.current = lenis;

    const onScroll = () => ScrollTrigger.update();
    lenis.on("scroll", onScroll);

    const tick = (time) => {
      lenis.raf(time * 1000);
    };
    gsap.ticker.add(tick);
    gsap.ticker.lagSmoothing(0);

    const ctx = gsap.context(() => {
      if (reduceMotion) return;

      gsap.from(".hero-stagger", {
        y: 26,
        opacity: 0,
        duration: 0.72,
        stagger: 0.08,
        ease: "power3.out",
        clearProps: "transform",
      });

      gsap.from(".kpi-card", {
        y: 20,
        opacity: 0,
        duration: 0.58,
        stagger: 0.06,
        delay: 0.18,
        ease: "power3.out",
        clearProps: "transform",
      });

      gsap.utils.toArray(".reveal-block").forEach((el) => {
        gsap.from(el, {
          y: 28,
          opacity: 0,
          duration: 0.68,
          ease: "power3.out",
          clearProps: "transform",
          scrollTrigger: {
            trigger: el,
            start: "top 88%",
            once: true,
          },
        });
      });
    }, shellRef);

    return () => {
      ctx.revert();
      gsap.ticker.remove(tick);
      lenis.off("scroll", onScroll);
      lenis.destroy();
      lenisRef.current = null;
    };
  }, [activeTab]);

  // Magnetic hover micro-physics on primary CTA via gsap.quickTo (zero React state updates)
  useEffect(() => {
    const btn = primaryCtaRef.current;
    if (!btn || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return undefined;

    const xTo = gsap.quickTo(btn, "x", { duration: 0.35, ease: "power3" });
    const yTo = gsap.quickTo(btn, "y", { duration: 0.35, ease: "power3" });

    const onMove = (ev) => {
      const rect = btn.getBoundingClientRect();
      const dx = (ev.clientX - (rect.left + rect.width / 2)) * 0.22;
      const dy = (ev.clientY - (rect.top + rect.height / 2)) * 0.22;
      xTo(dx);
      yTo(dy);
    };
    const onLeave = () => {
      xTo(0);
      yTo(0);
    };

    btn.addEventListener("pointermove", onMove, { passive: true });
    btn.addEventListener("pointerleave", onLeave, { passive: true });
    return () => {
      btn.removeEventListener("pointermove", onMove);
      btn.removeEventListener("pointerleave", onLeave);
    };
  }, [activeTab]);

  const jumpToSection = (tabId, anchorId) => {
    if (activeTab === "overview" && anchorId && lenisRef.current) {
      const target = document.getElementById(anchorId);
      if (target) {
        lenisRef.current.scrollTo(target, { offset: -74 });
        return;
      }
    }
    setActiveTab(tabId);
    if (lenisRef.current) {
      lenisRef.current.scrollTo(0, { immediate: true });
    }
  };

  return (
    <div ref={shellRef} className="app-shell">
      <div className="paper-grain" aria-hidden="true" />

      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path
                d="M8 1.5L14 4.8V11.2L8 14.5L2 11.2V4.8L8 1.5Z"
                stroke="currentColor"
                strokeWidth="1.6"
              />
              <circle cx="8" cy="8" r="2.2" fill="currentColor" />
            </svg>
          </div>
          <span className="brand-title">AEGIS-NET</span>
          <span className={`pill ${statusTone}`}>
            {connectionStatus === "connected" && <span className="pulse-dot" />}
            WS: {connectionStatus.toUpperCase()}
          </span>
          {activeTTLs.length > 0 && (
            <span className="pill warn">{activeTTLs.length} ACTIVE CHAOS TTL</span>
          )}
        </div>

        <nav className="tabs" aria-label="Console views">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`tab-btn ${activeTab === t.id ? "active" : ""}`}
              onClick={() => {
                setActiveTab(t.id);
                lenisRef.current?.scrollTo(0, { immediate: true });
              }}
            >
              {t.label}
            </button>
          ))}
        </nav>

        <div className="controls">
          <label htmlFor="node-select">Node</label>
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

      {lastError && connectionStatus !== "connected" && (
        <div className="light-section" style={{ paddingBottom: 0 }}>
          <div className="container">
            <div className="card" style={{ borderColor: "var(--coral)", background: "var(--coral-soft)" }}>
              <strong>Stream Notice:</strong> {lastError}
            </div>
          </div>
        </div>
      )}

      {activeTab === "overview" && (
        <>
          <section className="hero-band">
            <div className="container hero-grid">
              <div>
                <div className="hero-eyebrow hero-stagger">
                  <span className="pulse-dot" />
                  <span>KERNEL OBSERVATORY · L4/L7 CHAOS · CGROUPS V2</span>
                </div>
                <h1 className="hero-title hero-stagger">
                  OBSERVE KERNEL TRUTH
                  <span className="accent-block">INJECT CHAOS</span>
                </h1>
                <p className="hero-subtitle hero-stagger">
                  Real-time 100ms <code>/proc</code> &amp; PSI telemetry streamed over UDS/gRPC from a{" "}
                  <strong>&lt;8 MiB RSS</strong> Rust daemon, fanned out lock-free by Go, and rendered in
                  zero-GC typed-array buffers.
                </p>
                <div className="hero-actions hero-stagger">
                  <button
                    ref={primaryCtaRef}
                    type="button"
                    className="primary"
                    onClick={() => jumpToSection("topology", "section-topology")}
                  >
                    Open Chaos Topology →
                  </button>
                  <button
                    type="button"
                    className="dark-cta"
                    onClick={() => jumpToSection("sandboxes", "section-sandboxes")}
                  >
                    Launch cgroup2 Sandbox
                  </button>
                  <span className="pill info">
                    Kernel: {frame?.kernelVersion || "awaiting agent"}
                  </span>
                </div>
              </div>

              <div className="hero-viewport-card hero-stagger">
                <span className="hero-sticker top-left">10HZ BINARY PROTOBUF</span>
                <HeroCanvas cpuPercent={cpuPct} chaosActive={activeTTLs.length > 0} />
                <span className="hero-hud-caption">
                  CPU {cpuPct.toFixed(1)}% · RSS {formatBytes(rssBytes)}
                </span>
                <span className="hero-sticker bottom-right">
                  GEN {health?.appliedConfigGeneration ?? "0"} / {desiredState?.generation ?? "0"}
                </span>
              </div>
            </div>
          </section>

          <KineticMarquee
            nodeId={selectedNodeId}
            kernelVersion={frame?.kernelVersion}
            activeRoutes={routeStats.length}
            activeSandboxes={sandboxes.length}
            activeTTLs={activeTTLs.length}
          />
        </>
      )}

      <section className="kpi-band">
        <div className="container kpi-grid">
          <div className="kpi-card highlight">
            <div className="kpi-label">aegisd Footprint</div>
            <div className="kpi-value" style={{ color: rssOk ? "var(--lime)" : "#FFB4B7" }}>
              {formatBytes(rssBytes)}
            </div>
            <div className="kpi-sub">
              Scan {health?.collectionDurationUs ?? "0"} µs · Drops {health?.droppedFrames ?? "0"}
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Host CPU</div>
            <div className="kpi-value">{cpuPct.toFixed(1)}%</div>
            <div className="kpi-sub">
              Load {(host?.loadAvg1m ?? 0).toFixed(2)} / {(host?.loadAvg5m ?? 0).toFixed(2)} ·{" "}
              {host?.numCpus ?? 0} cores
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Host Memory</div>
            <div className="kpi-value">{memPct.toFixed(1)}%</div>
            <div className="kpi-sub">
              {formatBytes(memUsed)} / {formatBytes(memTotal)}
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">PSI Pressure (some10)</div>
            <div className="kpi-value">{(host?.psiCpu?.someAvg10 ?? 0).toFixed(2)}%</div>
            <div className="kpi-sub">
              Mem {(host?.psiMemory?.someAvg10 ?? 0).toFixed(2)}% · I/O{" "}
              {(host?.psiIo?.someAvg10 ?? 0).toFixed(2)}%
            </div>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Reconciler State</div>
            <div className="kpi-value">
              Gen {health?.appliedConfigGeneration ?? "0"} / {desiredState?.generation ?? "0"}
            </div>
            <div className="kpi-sub truncate">
              Up {formatUptime(host?.uptimeSecs)} · {frame?.kernelVersion || "kernel -"}
            </div>
          </div>
        </div>
      </section>

      {activeTab === "overview" && (
        <>
          <div className="divider-cream-to-dark" aria-hidden="true" />

          <section className="dark-section">
            <div className="container" style={{ display: "flex", flexDirection: "column", gap: 32 }}>
              <div className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">01 // Real-Time Telemetry Darkroom</div>
                    <h2 className="section-title">10Hz Canvas Signals &amp; Footprint</h2>
                  </div>
                  <span className="pill ok">uPlot · Zero-React Re-renders</span>
                </div>
                <TelemetryCharts />
              </div>

              <div id="section-topology" className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">02 // Interactive Chaos Control Plane</div>
                    <h2 className="section-title">Service Mesh &amp; Fault Injection Topology</h2>
                  </div>
                  <span className="pill info">TCP RST · Latency · HTTP 503 · Token Bucket</span>
                </div>
                <TopologyGraph />
              </div>
            </div>
          </section>

          <div className="divider-dark-to-cream" aria-hidden="true" />

          <section className="light-section">
            <div className="container" style={{ display: "flex", flexDirection: "column", gap: 32 }}>
              <div className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">03 // Virtualized Kernel Inspector</div>
                    <h2 className="section-title">60fps Linux Process Table</h2>
                  </div>
                  <span className="pill info">/proc/[pid]/stat · io · cgroup</span>
                </div>
                <ProcessTable />
              </div>

              <div className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">04 // Hubble Proxy Telemetry</div>
                    <h2 className="section-title">Live L4/L7 Flow &amp; Fault Stream</h2>
                  </div>
                  <span className="pill info">Ring Buffer + BadgerDB Cold Store</span>
                </div>
                <FlowStream />
              </div>

              <div id="section-sandboxes" className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">05 // Kernel Isolation Lab</div>
                    <h2 className="section-title">Namespaces &amp; cgroups v2 Sandboxes</h2>
                  </div>
                  <span className="pill ok">nix::sched::clone · memory.max · cpu.max</span>
                </div>
                <SandboxPanel />
              </div>
            </div>
          </section>
        </>
      )}

      {activeTab === "topology" && (
        <section className="dark-section" style={{ flex: 1 }}>
          <div className="container">
            <TopologyGraph />
          </div>
        </section>
      )}

      {activeTab === "processes" && (
        <section className="light-section" style={{ flex: 1 }}>
          <div className="container">
            <ProcessTable />
          </div>
        </section>
      )}

      {activeTab === "flows" && (
        <section className="light-section" style={{ flex: 1 }}>
          <div className="container">
            <FlowStream />
          </div>
        </section>
      )}

      {activeTab === "sandboxes" && (
        <section className="light-section" style={{ flex: 1 }}>
          <div className="container">
            <SandboxPanel />
          </div>
        </section>
      )}

      <footer className="editorial-footer">
        <div className="container footer-grid">
          <div>
            <div className="footer-wordmark">
              AEGIS<span>-NET</span>
            </div>
            <div style={{ marginTop: 10, display: "flex", gap: 8, flexWrap: "wrap" }}>
              <span className="pill ok">RUST DATA PLANE</span>
              <span className="pill info">GO CONTROL PLANE</span>
              <span className="pill info">REACTJS CONSOLE</span>
            </div>
          </div>

          <div className="footer-meta">
            <div>NODE: {selectedNodeId || "NONE"} · HOST: {frame?.hostname || "-"}</div>
            <div>KERNEL: {frame?.kernelVersion || "-"} · UPTIME: {formatUptime(host?.uptimeSecs)}</div>
            <div>PROTOBUF V3 CONTRACT · LENIS + GSAP + THREE.JS</div>
          </div>
        </div>
      </footer>
    </div>
  );
}
