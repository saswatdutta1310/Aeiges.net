import React from "react";

export function KineticMarquee({ nodeId, kernelVersion, activeRoutes, activeSandboxes, activeTTLs }) {
  const items = [
    `NODE // ${nodeId || "STANDBY"}`,
    `KERNEL // ${kernelVersion || "LINUX CGROUP2"}`,
    "10HZ /PROC + PSI STREAM",
    "JEMALLOC <8 MIB FOOTPRINT",
    `PROXY ROUTES // ${activeRoutes}`,
    `SANDBOXES // ${activeSandboxes}`,
    `ACTIVE CHAOS TTLS // ${activeTTLs}`,
    "SO_LINGER TCP RST + HYPER L7",
    "ZERO-GC FLOAT64ARRAY RING",
  ];

  const sequence = [...items, ...items];

  return (
    <div className="marquee-band" aria-hidden="true">
      <div className="marquee-track">
        {sequence.map((label, idx) => (
          <span key={`${label}-${idx}`} className="marquee-item">
            <span>{label}</span>
            <span className="marquee-sep" />
          </span>
        ))}
      </div>
    </div>
  );
}
