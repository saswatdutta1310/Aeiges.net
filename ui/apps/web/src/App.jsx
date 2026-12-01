import React, { useCallback, useEffect, useRef, useState } from "react";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";
import { useAegisStore, useChaosActions, useFlows, useNodes, useSandboxes, useTelemetry } from "@aegis/core";
import { CursorBubble } from "./components/CursorBubble";
import { FlowStream } from "./components/FlowStream";
import { KineticMarquee } from "./components/KineticMarquee";
import { LoadingCurtain } from "./components/LoadingCurtain";
import { MosaicField } from "./components/MosaicField";
import { PillRunner } from "./components/PillRunner";
import { PixelArrowButton } from "./components/PixelArrowButton";
import { ProcessTable } from "./components/ProcessTable";
import { SandboxPanel } from "./components/SandboxPanel";
import { ScrambleText } from "./components/ScrambleText";
import { TelemetryCharts } from "./components/TelemetryCharts";
import { ThreePlanesRings } from "./components/ThreePlanesRings";
import { TopologyGraph } from "./components/TopologyGraph";
import { TrackingEyes } from "./components/TrackingEyes";
import { formatBytes, formatUptime } from "./utils";

gsap.registerPlugin(ScrollTrigger);

const TABS = [
  { id: "overview", label: "Observatory" },
  { id: "topology", label: "Topology" },
  { id: "processes", label: "Processes" },
  { id: "flows", label: "Flows" },
  { id: "sandboxes", label: "Sandboxes" },
];

export function App() {
  const [activeTab, setActiveTab] = useState("overview");
  const [curtainDone, setCurtainDone] = useState(false);
  const [activeWfCard, setActiveWfCard] = useState(0);
  const [wfProgress, setWfProgress] = useState(0);
  const [travelDark, setTravelDark] = useState(false);

  const store = useAegisStore();
  const {
    nodes,
    selectedNodeId,
    selectNode,
    connectionStatus,
    lastError,
    isDemoMode,
    hubUrl,
    authToken,
    authError,
  } = useNodes();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [hubUrlInput, setHubUrlInput] = useState(hubUrl);
  const [authTokenInput, setAuthTokenInput] = useState(authToken);
  const [showToken, setShowToken] = useState(false);
  const [settingsError, setSettingsError] = useState(undefined);

  useEffect(() => {
    setHubUrlInput(hubUrl);
  }, [hubUrl]);

  useEffect(() => {
    setAuthTokenInput(authToken);
  }, [authToken]);

  const saveStorage = (key, value) => {
    try {
      if (value) {
        window.localStorage.setItem(key, value);
      } else {
        window.localStorage.removeItem(key);
      }
    } catch {
      // ignore localStorage errors in restricted browser modes
    }
  };

  const handleSaveHubSettings = (e) => {
    e.preventDefault();
    const trimmedUrl = hubUrlInput.trim().replace(/\/+$/, "");
    if (!trimmedUrl) {
      setSettingsError("Hub URL is required (e.g. http://127.0.0.1:8080).");
      return;
    }
    try {
      new URL(trimmedUrl);
    } catch {
      setSettingsError("Hub URL must be a valid http:// or https:// URL.");
      return;
    }
    const trimmedToken = authTokenInput.trim();
    saveStorage("aegis.hubUrl", trimmedUrl);
    saveStorage("aegis.wsUrl", "");
    saveStorage("aegis.authToken", trimmedToken);
    setSettingsError(undefined);
    setSettingsOpen(false);
    store.reconfigure({ hubUrl: trimmedUrl, authToken: trimmedToken, demo: false });
  };

  const handleResetHubSettings = () => {
    saveStorage("aegis.hubUrl", "");
    saveStorage("aegis.wsUrl", "");
    saveStorage("aegis.authToken", "");
    const defaultUrl = import.meta.env.VITE_AEGIS_HUB_URL || window.location.origin;
    setHubUrlInput(defaultUrl);
    setAuthTokenInput("");
    setSettingsError(undefined);
    setSettingsOpen(false);
    store.reconfigure({ hubUrl: defaultUrl, authToken: "", demo: false });
  };
  const { frame } = useTelemetry(selectedNodeId);
  const { desiredState, activeTTLs } = useChaosActions(selectedNodeId);
  const { routeStats } = useFlows(selectedNodeId);
  const { sandboxes } = useSandboxes(selectedNodeId);

  const shellRef = useRef(null);
  const travelRef = useRef(null);
  const lenisRef = useRef(null);

  const handleCurtainDone = useCallback(() => {
    setCurtainDone(true);
  }, []);

  const host = frame?.host;
  const memTotal = Number(host?.memTotalBytes ?? "0");
  const memAvail = Number(host?.memAvailableBytes ?? "0");
  const memUsed = memTotal >= memAvail ? memTotal - memAvail : 0;
  const memPct = memTotal > 0 ? (memUsed / memTotal) * 100 : 0;
  const cpuPct = host?.cpuUsagePercent ?? 0;

  const health = frame?.agentHealth;
  const rssBytes = Number(health?.rssBytes ?? "0");
  const rssBudgetPct = Math.min(100, (rssBytes / (8 * 1024 * 1024)) * 100);
  const rssOk = rssBytes <= 8 * 1024 * 1024;
  const chaosActive = activeTTLs.length > 0;

  const statusTone =
    connectionStatus === "connected"
      ? "ok"
      : connectionStatus === "connecting" || connectionStatus === "reconnecting"
        ? "warn"
        : "danger";

  // Cycle the 4 stepped Hero Waterfall cards with a smooth progress bar like Chande Bootcamp
  useEffect(() => {
    if (activeTab !== "overview") return undefined;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return undefined;

    const tickMs = 80;
    const cycleMs = 3600;
    let elapsed = 0;

    const id = window.setInterval(() => {
      elapsed += tickMs;
      if (elapsed >= cycleMs) {
        elapsed = 0;
        setActiveWfCard((prev) => (prev + 1) % 4);
      }
      setWfProgress(Math.min(100, Math.round((elapsed / cycleMs) * 100)));
    }, tickMs);

    return () => window.clearInterval(id);
  }, [activeTab]);

  // Lenis inertial scrolling + GSAP ScrollTrigger choreography + Chande Dark-on-Row morph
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
      if (travelRef.current) {
        ScrollTrigger.create({
          trigger: travelRef.current,
          start: "top 68%",
          end: "bottom 15%",
          onEnter: () => setTravelDark(true),
          onLeaveBack: () => setTravelDark(false),
        });
      }

      if (reduceMotion) return;

      gsap.from(".hero-stagger", {
        y: 26,
        opacity: 0,
        duration: 0.72,
        stagger: 0.08,
        ease: "power3.out",
        clearProps: "transform",
      });

      gsap.from(".wf-card", {
        y: 34,
        opacity: 0,
        duration: 0.75,
        stagger: 0.09,
        delay: 0.1,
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
      setTravelDark(false);
      ctx.revert();
      gsap.ticker.remove(tick);
      lenis.off("scroll", onScroll);
      lenis.destroy();
      lenisRef.current = null;
    };
  }, [activeTab]);

  const jumpToSection = (tabId, anchorId) => {
    if (activeTab === "overview" && anchorId && lenisRef.current) {
      const target = document.getElementById(anchorId);
      if (target) {
        lenisRef.current.scrollTo(target, { offset: -84 });
        return;
      }
    }
    setActiveTab(tabId);
    if (lenisRef.current) {
      lenisRef.current.scrollTo(0, { immediate: true });
    }
  };

  const waterfallCards = [
    {
      idx: "01 // HOST CPU",
      title: "Scheduler Load",
      metric: `${cpuPct.toFixed(1)}%`,
      sub: `Load ${(host?.loadAvg1m ?? 0).toFixed(2)} · ${host?.numCpus ?? 0} cores`,
      variant: chaosActive ? "chaos" : "emerald",
      anchor: "section-darkroom",
      tab: "overview",
    },
    {
      idx: "02 // MEMORY & PSI",
      title: "Pressure Stall",
      metric: `${memPct.toFixed(1)}%`,
      sub: `PSI cpu ${(host?.psiCpu?.someAvg10 ?? 0).toFixed(2)}% · mem ${(host?.psiMemory?.someAvg10 ?? 0).toFixed(2)}%`,
      variant: "lime",
      anchor: "section-processes",
      tab: "processes",
    },
    {
      idx: "03 // AEGISD RSS",
      title: "Jemalloc Footprint",
      metric: formatBytes(rssBytes),
      sub: `Scan ${health?.collectionDurationUs ?? "0"} us · Drop ${health?.droppedFrames ?? "0"}`,
      variant: rssOk ? "emerald" : "chaos",
      anchor: "section-darkroom",
      tab: "overview",
    },
    {
      idx: "04 // RECONCILER",
      title: "Chaos + cgroups v2",
      metric: `G${health?.appliedConfigGeneration ?? "0"}/${desiredState?.generation ?? "0"}`,
      sub: `${activeTTLs.length} TTLs · ${sandboxes.length} sandboxes`,
      variant: chaosActive ? "chaos" : "lime",
      anchor: "section-topology",
      tab: "topology",
    },
  ];

  const primaryTabs = TABS.slice(0, 3);
  const secondaryTabs = TABS.slice(3);

  return (
    <div ref={shellRef} className="app-shell">
      <div className="paper-grain" aria-hidden="true" />
      <CursorBubble />
      {!curtainDone && <LoadingCurtain onDone={handleCurtainDone} />}

      {/* Chande 4-Column Architectural Fixed Header (25.677% | 24.323% | 24.375% | 25.625%) */}
      <header className="hdr-4col">
        <div className="hdr-cell">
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
            {connectionStatus.toUpperCase()}
          </span>
        </div>

        <div className="hdr-cell hdr-cell--stream">
          <div className="hdr-stream-top">
            <span>10HZ // {frame?.hostname || "AWAITING HOST"}</span>
            <span>{rssOk ? "RSS < 8MB" : "RSS WARN"}</span>
          </div>
          <div className="hdr-track" title="aegisd memory budget usage against 8 MiB target">
            <div
              className="hdr-track-fill"
              style={{
                width: `${Math.max(8, rssBudgetPct)}%`,
                background: chaosActive ? "var(--coral)" : "var(--lime)",
              }}
            />
          </div>
        </div>

        <nav className="hdr-cell hdr-nav-cell" aria-label="Primary plane navigation">
          {primaryTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              data-bubble-hover
              className={`tab-btn ${activeTab === t.id ? "active" : ""}`}
              onClick={() => {
                setActiveTab(t.id);
                lenisRef.current?.scrollTo(0, { immediate: true });
              }}
            >
              <ScrambleText>{t.label}</ScrambleText>
            </button>
          ))}
        </nav>

        <div className="hdr-cell">
          <div className="tabs">
            {secondaryTabs.map((t) => (
              <button
                key={t.id}
                type="button"
                data-bubble-hover
                className={`tab-btn ${activeTab === t.id ? "active" : ""}`}
                onClick={() => {
                  setActiveTab(t.id);
                  lenisRef.current?.scrollTo(0, { immediate: true });
                }}
              >
                <ScrambleText>{t.label}</ScrambleText>
              </button>
            ))}
          </div>
          <select
            id="node-select"
            aria-label="Target cluster node"
            value={selectedNodeId ?? ""}
            onChange={(e) => selectNode(e.target.value)}
            style={{ maxWidth: 145 }}
          >
            {nodes.length === 0 ? (
              <option value="">No nodes</option>
            ) : (
              nodes.map((n) => (
                <option key={n.nodeId} value={n.nodeId}>
                  {n.nodeId}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            aria-expanded={settingsOpen}
            aria-label="Hub connection and token settings"
            className={`tab-btn ${settingsOpen || authError ? "active" : ""}`}
            onClick={() => setSettingsOpen((v) => !v)}
            title="Hub URL & Auth Token settings"
          >
            {authToken ? "Hub 🔒" : "Hub ⚙"}
          </button>
        </div>
      </header>

      {settingsOpen && (
        <div className="hub-settings-bar" role="region" aria-label="Hub connection settings">
          <form className="container hub-settings-form" onSubmit={handleSaveHubSettings}>
            <div className="form-field" style={{ flex: "1 1 240px" }}>
              <label htmlFor="hub-url-input">Hub URL</label>
              <input
                id="hub-url-input"
                type="url"
                placeholder="http://127.0.0.1:8080"
                value={hubUrlInput}
                onChange={(e) => setHubUrlInput(e.target.value)}
              />
            </div>
            <div className="form-field" style={{ flex: "1 1 220px" }}>
              <label htmlFor="hub-token-input">Auth Token (optional Bearer)</label>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  id="hub-token-input"
                  type={showToken ? "text" : "password"}
                  placeholder="AEGIS_AUTH_TOKEN"
                  value={authTokenInput}
                  onChange={(e) => setAuthTokenInput(e.target.value)}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button type="button" onClick={() => setShowToken((v) => !v)}>
                  {showToken ? "Hide" : "Show"}
                </button>
              </div>
            </div>
            <div className="hub-settings-actions">
              <button type="submit" className="primary">
                Save &amp; Connect
              </button>
              <button type="button" onClick={handleResetHubSettings}>
                Reset
              </button>
              <button type="button" onClick={() => setSettingsOpen(false)}>
                Close
              </button>
            </div>
            {settingsError && (
              <div className="form-error-banner" style={{ flexBasis: "100%" }} role="alert">
                {settingsError}
              </div>
            )}
          </form>
        </div>
      )}

      {isDemoMode && (
        <div className="demo-banner" role="status" aria-live="polite">
          <div className="container demo-banner__inner">
            <div className="demo-banner__copy">
              <span className="pill ok">DEMO MODE</span>
              <span>
                Simulated 3-node Linux telemetry, chaos proxy, and cgroups v2 sandboxes running in your browser (no hub
                or Linux agent needed).
              </span>
            </div>
            <div className="demo-banner__actions">
              <button type="button" className="primary" onClick={() => jumpToSection("topology", "section-topology")}>
                Try Chaos Injection
              </button>
              <button
                type="button"
                onClick={() => {
                  const u = new URL(window.location.href);
                  u.searchParams.set("demo", "0");
                  window.location.assign(u.toString());
                }}
              >
                Exit Demo
              </button>
            </div>
          </div>
        </div>
      )}

      {(authError || (lastError && connectionStatus !== "connected")) && (
        <div className="light-section" style={{ paddingBottom: 0 }}>
          <div className="container">
            <div
              className="card"
              role="alert"
              style={{
                borderColor: "var(--coral)",
                background: "var(--coral-soft)",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <span>
                <strong>{authError ? "Authentication Error (401):" : "Stream Notice:"}</strong>{" "}
                {lastError}
              </span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {authError && (
                  <button type="button" className="primary" onClick={() => setSettingsOpen(true)}>
                    Configure Auth Token
                  </button>
                )}
                {!isDemoMode && (
                  <button
                    type="button"
                    className={authError ? "" : "primary"}
                    onClick={() => {
                      const u = new URL(window.location.href);
                      u.searchParams.set("demo", "1");
                      window.location.assign(u.toString());
                    }}
                  >
                    Launch Browser Demo (?demo=1)
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {activeTab === "overview" && (
        <>
          {/* Stepped 4-Column Waterfall Hero + Chande Hero Panel */}
          <section className="hero-waterfall">
            <div className="container hero-wf-layout">
              <div>
                <div className="wf-grid">
                  {waterfallCards.map((card, i) => {
                    const isActive = i === activeWfCard;
                    return (
                      <article
                        key={card.idx}
                        data-bubble-hover
                        className={`wf-card wf-card--step${i} ${isActive ? "is-active" : ""}`}
                        onClick={() => {
                          setActiveWfCard(i);
                          jumpToSection(card.tab, card.anchor);
                        }}
                      >
                        <div className="wf-card__bg">
                          <MosaicField variant={card.variant} speed={isActive ? 1.4 : 0.65} />
                        </div>
                        <div className="wf-card__content">
                          <div>
                            <div className="wf-card__progress">
                              <div
                                className="wf-card__progress-bar"
                                style={{ width: isActive ? `${wfProgress}%` : "0%" }}
                              />
                            </div>
                            <span className="wf-card__idx">{card.idx}</span>
                            <div className="wf-card__metric">{card.metric}</div>
                            <div className="wf-card__title">{card.title}</div>
                          </div>
                          <div className="wf-card__sub">{card.sub}</div>
                        </div>
                      </article>
                    );
                  })}
                </div>

                <div className="hero-scroll-cue">
                  <div className="hero-scroll-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </div>
                  <span>Scroll to trigger darkroom telemetry &amp; topology</span>
                </div>
              </div>

              <div className="wf-panel">
                <div className="wf-panel-head hero-stagger">
                  <div className="hero-eyebrow" style={{ marginBottom: 0 }}>
                    <span className="pulse-dot" />
                    <span>AEGIS-NET // 3-PLANE RUNTIME</span>
                  </div>
                  <span className="hero-copyright">(©26) ARCH LINUX</span>
                </div>

                <h1 className="hero-title hero-stagger">
                  OBSERVE KERNEL TRUTH
                  <span className="accent-block">INJECT CHAOS</span>
                </h1>

                <p className="hero-subtitle hero-stagger">
                  100ms lock-free <code>/proc</code>, PSI pressure, and socket telemetry streamed via UDS/gRPC from a{" "}
                  <strong>&lt;8 MiB RSS</strong> Rust data plane, fanned out in Go, and rendered with zero-GC{" "}
                  <code>Float64Array</code> precision.
                </p>

                <div className="hero-actions hero-stagger">
                  <PixelArrowButton
                    variant="lime"
                    onClick={() => jumpToSection("topology", "section-topology")}
                  >
                    Open Chaos Topology
                  </PixelArrowButton>
                  <PixelArrowButton
                    variant="dark"
                    onClick={() => jumpToSection("sandboxes", "section-sandboxes")}
                  >
                    Launch cgroup2 Sandbox
                  </PixelArrowButton>
                </div>

                <div className="hero-actions hero-stagger" style={{ gap: 8 }}>
                  <span className="sticker-badge">
                    KERNEL: {frame?.kernelVersion || "AWAITING AGENT"}
                  </span>
                  <span className="sticker-badge alt">
                    {activeTTLs.length > 0
                      ? `${activeTTLs.length} ACTIVE CHAOS TTL`
                      : `${routeStats.length} PROXY ROUTES`}
                  </span>
                </div>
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

          {/* Scroll-Triggered Dark-on-Row Morph (.travel -> .is-dark) */}
          <div ref={travelRef} className={`travel ${travelDark ? "is-dark" : ""}`}>
            <section className="intro-band">
              <div className="container intro-grid">
                <div>
                  <h2 className="intro-statement">
                    EVERY PACKET DROPPED. EVERY <span className="lime-em">MICROSECOND MEASURED.</span> NO TOY
                    ABSTRACTIONS INSIDE <span className="lime-em">RING-ZERO TELEMETRY.</span>
                  </h2>
                  <p className="intro-sub">
                    From <code>socket2</code> TCP RST fault injection to <code>nix::sched::clone</code> isolated
                    namespaces, every subsystem streams deterministically at 10Hz.
                  </p>
                </div>
                <div className="tracking-eyes-box">
                  <TrackingEyes chaosActive={chaosActive} />
                  <span className="pill ok">
                    {chaosActive ? "CHAOS FAULT ARMED // EYES RED" : "OBSERVER NOMINAL // TRACKING"}
                  </span>
                </div>
              </div>
            </section>

            <PillRunner variant="lime" count={20} />

            <section className="planes-band">
              <div className="container">
                <div className="section-header" style={{ borderBottomColor: "rgba(104, 241, 43, 0.25)" }}>
                  <div>
                    <div className="section-kicker" style={{ color: "var(--lime)" }}>
                      ARCHITECTURE // STRICT THREE-PLANE MATRIX
                    </div>
                    <h2 className="section-title">Data, Control &amp; Console Synchronization</h2>
                  </div>
                  <span className="pill ok">PROTOBUF V3 CONTRACT</span>
                </div>

                <ThreePlanesRings
                  rssLabel={formatBytes(rssBytes)}
                  cpuPercent={cpuPct}
                  chaosActive={chaosActive}
                  genLabel={`GEN ${health?.appliedConfigGeneration ?? "0"}`}
                  subscriberInfo={`${nodes.length} NODES`}
                />
              </div>
            </section>

            <PillRunner variant="dark" count={20} />
          </div>
        </>
      )}

      {/* Live 5-Metric KPI Bento Strip */}
      <section className="kpi-band">
        <div className="container kpi-grid">
          <div className="kpi-card highlight">
            <div className="kpi-label">aegisd Footprint</div>
            <div className="kpi-value" style={{ color: rssOk ? "var(--lime)" : "#FFB4B7" }}>
              {formatBytes(rssBytes)}
            </div>
            <div className="kpi-sub">
              Scan {health?.collectionDurationUs ?? "0"} us · Drops {health?.droppedFrames ?? "0"}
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

          <section id="section-darkroom" className="dark-section">
            <div className="container" style={{ display: "flex", flexDirection: "column", gap: 36 }}>
              <div className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">01 // Real-Time Telemetry Darkroom</div>
                    <h2 className="section-title">10Hz Canvas Signals &amp; Footprint</h2>
                  </div>
                  <span className="sticker-badge">UPLOT · ZERO-GC FLOAT64</span>
                </div>
                <TelemetryCharts />
              </div>

              <div id="section-topology" className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">02 // Interactive Chaos Control Plane</div>
                    <h2 className="section-title">Service Mesh &amp; Fault Injection Topology</h2>
                  </div>
                  <span className="sticker-badge alt">TCP RST · HTTP 503 · TOKEN BUCKET</span>
                </div>
                <TopologyGraph />
              </div>
            </div>
          </section>

          <div className="divider-dark-to-cream" aria-hidden="true" />

          <section className="light-section">
            <div className="container" style={{ display: "flex", flexDirection: "column", gap: 36 }}>
              <div id="section-processes" className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">03 // Virtualized Kernel Inspector</div>
                    <h2 className="section-title">60fps Linux Process Table</h2>
                  </div>
                  <span className="sticker-badge">/proc/[pid]/stat · io · cgroup</span>
                </div>
                <ProcessTable />
              </div>

              <div className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">04 // Hubble Proxy Telemetry</div>
                    <h2 className="section-title">Live L4/L7 Flow &amp; Fault Stream</h2>
                  </div>
                  <span className="sticker-badge alt">Ring Buffer + BadgerDB Cold Store</span>
                </div>
                <FlowStream />
              </div>

              <div id="section-sandboxes" className="reveal-block">
                <div className="section-header">
                  <div>
                    <div className="section-kicker">05 // Kernel Isolation Lab</div>
                    <h2 className="section-title">Namespaces &amp; cgroups v2 Sandboxes</h2>
                  </div>
                  <span className="sticker-badge">nix::sched::clone · memory.max · cpu.max</span>
                </div>
                <SandboxPanel />
              </div>
            </div>
          </section>

          <section className="quote-band">
            <div className="container quote-inner">
              <span className="sticker-badge" style={{ width: "fit-content" }}>
                VERIFICATION SLA // ARCH KERNEL 7.3
              </span>
              <blockquote className="quote-text">
                “SUB-8 MIB DAEMON MEMORY. <span>AUTO-EXPIRING TTL CHAOS.</span> UNFILTERED KERNEL OBSERVABILITY.”
              </blockquote>
              <div className="hero-actions">
                <PixelArrowButton variant="lime" onClick={() => jumpToSection("topology")}>
                  Inspect Chaos Graph
                </PixelArrowButton>
                <PixelArrowButton variant="cream" onClick={() => jumpToSection("processes")}>
                  Browse Process Inspector
                </PixelArrowButton>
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

      {/* Chande 2-Column Kinetic Mosaic Footer */}
      <footer className="chande-footer">
        <div className="container chande-footer-grid">
          <div className="footer-mosaic-box">
            <div className="wf-card__bg" style={{ opacity: 0.58 }}>
              <MosaicField variant={chaosActive ? "chaos" : "lime"} speed={1.1} />
            </div>
            <div className="footer-mosaic-overlay">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span className="sticker-badge">SLATFIELD // LIVE TELEMETRY</span>
                <span className="pill ok">{nodes.length} NODES ONLINE</span>
              </div>
              <div style={{ fontFamily: "var(--font-mono)", fontSize: 12, color: "var(--cream)" }}>
                NODE: {selectedNodeId || "NONE"} · RSS: {formatBytes(rssBytes)} · CPU: {cpuPct.toFixed(1)}%
              </div>
            </div>
          </div>

          <div className="footer-right">
            <div className="footer-links">
              {TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  data-bubble-hover
                  className="footer-link-btn"
                  onClick={() => jumpToSection(t.id)}
                >
                  <ScrambleText>{`// ${t.label}`}</ScrambleText>
                </button>
              ))}
            </div>

            <div className="footer-wordmark">
              AEGIS<span>-NET</span>
            </div>

            <div className="footer-cta-row">
              <PixelArrowButton variant="lime" onClick={() => jumpToSection("topology")}>
                Configure Faults
              </PixelArrowButton>
              <PixelArrowButton variant="dark" onClick={() => jumpToSection("sandboxes")}>
                Create cgroup2 Sandbox
              </PixelArrowButton>
            </div>

            <div className="footer-meta">
              <span>HOST: {frame?.hostname || "-"} · KERNEL: {frame?.kernelVersion || "-"}</span>
              <span>UPTIME: {formatUptime(host?.uptimeSecs)} · LENIS + GSAP + THREE.JS + REACTJS</span>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
