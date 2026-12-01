import React from "react";

function PixelArrowSvg({ className = "" }) {
  return (
    <svg className={className} viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
      <circle cx="3" cy="3" r="2.1" fill="currentColor" />
      <circle cx="10" cy="3" r="2.1" fill="currentColor" />
      <circle cx="17" cy="3" r="2.1" fill="currentColor" />
      <circle cx="17" cy="10" r="2.1" fill="currentColor" />
      <circle cx="17" cy="17" r="2.1" fill="currentColor" />
      <circle cx="10" cy="10" r="2.1" fill="currentColor" />
      <circle cx="3" cy="17" r="2.1" fill="currentColor" />
    </svg>
  );
}

/**
 * Chande Bootcamp signature CTA button featuring the dual-animated
 * 7-dot pixel diagonal arrow icon box and upward text swap.
 */
export function PixelArrowButton({
  children,
  onClick,
  variant = "lime",
  type = "button",
  disabled = false,
  className = "",
}) {
  return (
    <button
      type={type}
      disabled={disabled}
      onClick={onClick}
      className={`chande-cta chande-cta--${variant} ${className}`}
      data-bubble-hover
    >
      <span className="chande-cta__icon" aria-hidden="true">
        <PixelArrowSvg className="chande-cta__arr chande-cta__arr--out" />
        <PixelArrowSvg className="chande-cta__arr chande-cta__arr--in" />
      </span>
      <span className="chande-cta__label">
        <em className="chande-cta__text">{children}</em>
        <em className="chande-cta__text chande-cta__text--clone" aria-hidden="true">
          {children}
        </em>
      </span>
    </button>
  );
}
