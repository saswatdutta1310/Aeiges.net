import React, { useEffect, useState } from "react";

/**
 * Chande Bootcamp 2026 3-step boot bar (15% -> 50% -> 100%) that slides up
 * and settles into the 4-column top navigation grid.
 */
export function LoadingCurtain({ onDone }) {
  const [phase, setPhase] = useState("step1"); // step1 -> step2 -> lift -> done
  const [pct, setPct] = useState(15);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setPhase("done");
      onDone?.();
      return undefined;
    }

    const t1 = window.setTimeout(() => {
      setPhase("step2");
      setPct(50);
    }, 240);

    const t2 = window.setTimeout(() => {
      setPct(100);
      setPhase("lift");
    }, 560);

    const t3 = window.setTimeout(() => {
      setPhase("done");
      onDone?.();
    }, 1050);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
    };
  }, [onDone]);

  if (phase === "done") return null;

  return (
    <div className={`cl-curtain cl-curtain--${phase}`} aria-hidden="true">
      <div className="cl-bar">
        <div className="cl-cell cl-cell--brand">AEGIS-NET</div>
        <div className="cl-cell cl-cell--track">
          <div className="cl-track-fill" style={{ width: `${pct}%` }} />
          <span>LOADING {pct}%</span>
        </div>
        <div className="cl-cell">KERNEL // TELEMETRY</div>
        <div className="cl-cell">CHAOS // SANDBOX</div>
      </div>
    </div>
  );
}
