import React from "react";

/**
 * Chande-style animated horizontal pill & dot runner dividers.
 */
export function PillRunner({ variant = "lime", count = 18 }) {
  const items = Array.from({ length: count * 2 }, (_, i) => i);
  return (
    <div className={`pillrun pillrun--${variant}`} aria-hidden="true">
      <div className="pillrun__track">
        {items.map((idx) => (
          <i key={idx} className={idx % 3 === 0 ? "is-wide" : ""} />
        ))}
      </div>
    </div>
  );
}
