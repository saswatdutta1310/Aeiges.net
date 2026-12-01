import React, { useEffect, useRef, useState } from "react";

const GLYPHS = "AEGIS0123456789/#*+=<>[]";

/**
 * Chande-style character scramble reveal on pointer hover.
 */
export function ScrambleText({ children, className = "" }) {
  const text = String(children ?? "");
  const [display, setDisplay] = useState(text);
  const timerRef = useRef(null);

  useEffect(() => {
    setDisplay(text);
  }, [text]);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
    };
  }, []);

  const trigger = () => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (timerRef.current) window.clearInterval(timerRef.current);
    let step = 0;
    const total = Math.max(8, text.length);
    timerRef.current = window.setInterval(() => {
      step++;
      const progress = step / total;
      const revealed = Math.floor(progress * text.length);
      let next = "";
      for (let i = 0; i < text.length; i++) {
        if (text[i] === " " || i < revealed) {
          next += text[i];
        } else {
          next += GLYPHS[Math.floor(Math.random() * GLYPHS.length)];
        }
      }
      setDisplay(next);
      if (step >= total) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
        setDisplay(text);
      }
    }, 24);
  };

  return (
    <span className={className} onMouseEnter={trigger} onFocus={trigger}>
      {display}
    </span>
  );
}
