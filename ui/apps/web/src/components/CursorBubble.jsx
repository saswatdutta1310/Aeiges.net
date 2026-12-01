import React, { useEffect, useRef } from "react";

/**
 * Chande-style lagging acid-lime pointer bubble (desktop fine-pointer only).
 * Uses direct DOM transform via requestAnimationFrame to avoid React re-renders.
 */
export function CursorBubble() {
  const dotRef = useRef(null);

  useEffect(() => {
    const finePointer = window.matchMedia("(pointer: fine)").matches;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const el = dotRef.current;
    if (!finePointer || reduceMotion || !el) return undefined;

    const target = { x: -100, y: -100 };
    const cur = { x: -100, y: -100 };
    let scale = 1;
    let targetScale = 1;
    let visible = false;
    let rafId = 0;

    const onMove = (ev) => {
      target.x = ev.clientX;
      target.y = ev.clientY;
      visible = true;
      const hit = ev.target instanceof Element && ev.target.closest("[data-bubble-hover], button, a");
      targetScale = hit ? 2.1 : 1;
    };

    const onLeave = () => {
      visible = false;
    };

    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("mouseleave", onLeave, { passive: true });

    const loop = () => {
      cur.x += (target.x - cur.x) * 0.16;
      cur.y += (target.y - cur.y) * 0.16;
      scale += (targetScale - scale) * 0.16;
      el.style.opacity = visible ? "1" : "0";
      el.style.transform = `translate3d(${cur.x}px, ${cur.y}px, 0) translate(-50%, -50%) scale(${scale.toFixed(3)})`;
      rafId = window.requestAnimationFrame(loop);
    };
    rafId = window.requestAnimationFrame(loop);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("mouseleave", onLeave);
    };
  }, []);

  return <div ref={dotRef} className="cursor-bubble" aria-hidden="true" />;
}
