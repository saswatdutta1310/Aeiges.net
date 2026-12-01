import React, { useEffect, useRef } from "react";

/**
 * Chande-inspired Slats + Mosaic tile field rendered on a single 2D Canvas.
 * Draws vertical slat columns with sinusoidal pluck waves rendered as rounded
 * mosaic bricks with top-left specular highlights and subtle center studs.
 */
export function MosaicField({ variant = "emerald", speed = 1, className = "", style = {} }) {
  const canvasRef = useRef(null);
  const propsRef = useRef({ variant, speed });
  propsRef.current = { variant, speed };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) return undefined;

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let width = 0;
    let height = 0;
    let dpr = 1;

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      width = parent.clientWidth;
      height = parent.clientHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
    };

    resize();
    const ro = new ResizeObserver(resize);
    if (canvas.parentElement) ro.observe(canvas.parentElement);

    const palettes = {
      emerald: [
        [15, 21, 19],
        [27, 46, 36],
        [36, 85, 53],
        [72, 168, 46],
        [104, 241, 43],
      ],
      lime: [
        [24, 38, 30],
        [36, 85, 53],
        [68, 178, 44],
        [104, 241, 43],
        [244, 243, 235],
      ],
      chaos: [
        [15, 21, 19],
        [68, 22, 24],
        [148, 38, 42],
        [217, 130, 43],
        [229, 72, 77],
      ],
    };

    const lerpColor = (stops, t) => {
      const clamped = Math.max(0, Math.min(0.9999, t));
      const scaled = clamped * (stops.length - 1);
      const i = Math.floor(scaled);
      const f = scaled - i;
      const a = stops[i];
      const b = stops[i + 1];
      const r = Math.round(a[0] + (b[0] - a[0]) * f);
      const g = Math.round(a[1] + (b[1] - a[1]) * f);
      const bl = Math.round(a[2] + (b[2] - a[2]) * f);
      return `rgb(${r},${g},${bl})`;
    };

    let rafId = 0;
    let timeSec = 0;
    let last = performance.now();

    const draw = (now) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (!reduceMotion) {
        timeSec += dt * propsRef.current.speed;
      }

      if (width > 0 && height > 0) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        const cell = width < 480 ? 14 : 18;
        const gap = 2.2;
        const radius = 3.5;
        const cols = Math.ceil(width / cell);
        const rows = Math.ceil(height / cell);
        const stops = palettes[propsRef.current.variant] || palettes.emerald;

        for (let c = 0; c < cols; c++) {
          const phase = c * 0.43;
          const slatShift = Math.sin(timeSec * 1.15 + phase) * 0.28;
          for (let r = 0; r < rows; r++) {
            const ny = r / Math.max(1, rows);
            const pluck = Math.sin(ny * 5.2 - timeSec * 1.6 + phase) * 0.5 + 0.5;
            const wave = (ny + slatShift + pluck * 0.35 + timeSec * 0.14) % 1;
            const t = Math.abs(wave < 0 ? wave + 1 : wave);

            const x = c * cell + gap * 0.5;
            const y = r * cell + gap * 0.5;
            const size = cell - gap;

            ctx.fillStyle = lerpColor(stops, t);
            ctx.beginPath();
            ctx.roundRect(x, y, size, size, radius);
            ctx.fill();

            // Subtle top-left bevel highlight + center stud like Chande's mosaic shader
            ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
            ctx.fillRect(x + 2, y + 1.5, size - 4, 1.5);

            ctx.fillStyle = "rgba(15, 21, 19, 0.22)";
            ctx.beginPath();
            ctx.arc(x + size * 0.5, y + size * 0.5, size * 0.14, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      if (!reduceMotion) {
        rafId = window.requestAnimationFrame(draw);
      }
    };

    rafId = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className={className}
      aria-hidden="true"
      style={{
        display: "block",
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        ...style,
      }}
    />
  );
}
