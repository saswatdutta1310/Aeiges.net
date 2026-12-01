import React from "react";
import { HeroCanvas } from "./HeroCanvas";

function TickDial({ active, label, subtitle, metric, children }) {
  return (
    <div className={`plane-circle ${active ? "is-featured" : ""}`} data-bubble-hover>
      <svg className="plane-circle__ring" viewBox="0 0 240 240" aria-hidden="true">
        <circle
          cx="120"
          cy="120"
          r="112"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="3 6"
        />
        <circle
          cx="120"
          cy="120"
          r="94"
          fill="none"
          stroke="currentColor"
          strokeWidth="1"
          opacity="0.35"
        />
      </svg>
      <div className="plane-circle__core">
        {children}
        <span className="plane-circle__kicker">{label}</span>
        <strong className="plane-circle__metric">{metric}</strong>
        <span className="plane-circle__sub">{subtitle}</span>
      </div>
    </div>
  );
}

/**
 * Chande-inspired 3 precision rotating rings mapping directly to Aegis-Net's
 * strict 3-plane architecture, with live Three.js core in the Data Plane ring.
 */
export function ThreePlanesRings({ rssLabel, cpuPercent, chaosActive, genLabel, subscriberInfo }) {
  return (
    <div className="planes-circles">
      <TickDial
        active
        label="PLANE A // DATA"
        metric={rssLabel}
        subtitle="Rust aegisd · /proc + clone()"
      >
        <div className="plane-circle__webgl">
          <HeroCanvas cpuPercent={cpuPercent} chaosActive={chaosActive} />
        </div>
      </TickDial>

      <TickDial
        label="PLANE B // CONTROL"
        metric={genLabel}
        subtitle="Go aegis-hub · BadgerDB + TTL"
      />

      <TickDial
        label="PLANE C // CONSOLE"
        metric={subscriberInfo}
        subtitle="ReactJS + Float64Array + Ink"
      />
    </div>
  );
}
