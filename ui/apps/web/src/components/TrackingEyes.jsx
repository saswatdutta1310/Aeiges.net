import React, { useEffect, useRef } from "react";

/**
 * Chande Bootcamp signature interactive tracking eyes in the manifesto band.
 * Smoothly rotates pupils toward the mouse pointer via direct DOM transforms.
 */
export function TrackingEyes({ chaosActive = false }) {
  const leftPupilRef = useRef(null);
  const rightPupilRef = useRef(null);
  const containerRef = useRef(null);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return undefined;

    const onMove = (ev) => {
      const box = containerRef.current?.getBoundingClientRect();
      if (!box) return;
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      const angle = Math.atan2(ev.clientY - cy, ev.clientX - cx);
      const dist = Math.min(8, Math.hypot(ev.clientX - cx, ev.clientY - cy) / 45);
      const tx = Math.cos(angle) * dist;
      const ty = Math.sin(angle) * dist;
      const t = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0)`;
      if (leftPupilRef.current) leftPupilRef.current.style.transform = t;
      if (rightPupilRef.current) rightPupilRef.current.style.transform = t;
    };

    window.addEventListener("pointermove", onMove, { passive: true });
    return () => window.removeEventListener("pointermove", onMove);
  }, []);

  const irisColor = chaosActive ? "#E5484D" : "#68F12B";

  return (
    <div ref={containerRef} className="tracking-eyes" aria-hidden="true">
      {[leftPupilRef, rightPupilRef].map((ref, idx) => (
        <div key={idx} className="eye-socket">
          <div ref={ref} className="eye-pupil" style={{ background: irisColor }}>
            <div className="eye-core" />
          </div>
        </div>
      ))}
    </div>
  );
}
