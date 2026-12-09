import React, { useId } from "react";

interface NebulaLogoProps {
  className?: string;
}

export const NebulaLogo: React.FC<NebulaLogoProps> = ({ className = "h-6 w-6" }) => {
  const uid = useId().replace(/:/g, "");
  return (
    <svg
      viewBox="0 0 128 128"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="Nebula SSH Logo"
    >
      <defs>
        <linearGradient id={`${uid}-bg`} x1="14" y1="12" x2="114" y2="118" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#121629" />
          <stop offset="100%" stopColor="#1f2544" />
        </linearGradient>
        <radialGradient id={`${uid}-glow1`} cx="35%" cy="35%" r="58%">
          <stop offset="0%" stopColor="#7aa2f7" stopOpacity="0.42" />
          <stop offset="100%" stopColor="#7aa2f7" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${uid}-glow2`} cx="72%" cy="68%" r="54%">
          <stop offset="0%" stopColor="#bb9af7" stopOpacity="0.36" />
          <stop offset="100%" stopColor="#bb9af7" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-orb`} x1="20" y1="42" x2="108" y2="88" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#89c4ff" stopOpacity="0.48" />
          <stop offset="65%" stopColor="#7aa2f7" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#bb9af7" stopOpacity="0.1" />
        </linearGradient>
        <linearGradient id={`${uid}-chev`} x1="36" y1="48" x2="60" y2="86" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#eef7ff" />
          <stop offset="100%" stopColor="#89b4fc" />
        </linearGradient>
        <linearGradient id={`${uid}-bar`} x1="72" y1="84" x2="96" y2="84" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#7dcfff" />
          <stop offset="100%" stopColor="#bb9af7" />
        </linearGradient>
        <linearGradient id={`${uid}-rim`} x1="64" y1="8" x2="64" y2="120" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#a7c4ff" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#7aa2f7" stopOpacity="0.1" />
        </linearGradient>
      </defs>

      {/* Squircle background */}
      <rect x="8" y="8" width="112" height="112" rx="28" fill={`url(#${uid}-bg)`} />
      <rect x="8" y="8" width="112" height="112" rx="28" fill={`url(#${uid}-glow1)`} />
      <rect x="8" y="8" width="112" height="112" rx="28" fill={`url(#${uid}-glow2)`} />

      {/* Tilted cosmic orbital ring */}
      <ellipse
        cx="64"
        cy="63"
        rx="44"
        ry="18"
        transform="rotate(-25 64 63)"
        stroke={`url(#${uid}-orb)`}
        strokeWidth="2.2"
      />

      {/* Nebula 4-point star glint + tiny violet companion */}
      <circle cx="91" cy="38" r="10" fill="#7dcfff" fillOpacity="0.22" />
      <path
        d="M91 27C91.8 34.2 93.8 36.2 101 37C93.8 37.8 91.8 39.8 91 47C90.2 39.8 88.2 37.8 81 37C88.2 36.2 90.2 34.2 91 27Z"
        fill="#f0f8ff"
      />
      <circle cx="79" cy="32" r="2.2" fill="#c4a7f7" fillOpacity="0.88" />

      {/* Terminal >_ prompt monogram */}
      <path
        d="M36 49L60 67.5L36 86"
        stroke={`url(#${uid}-chev)`}
        strokeWidth="11"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <line
        x1="72"
        y1="85"
        x2="95"
        y2="85"
        stroke={`url(#${uid}-bar)`}
        strokeWidth="10"
        strokeLinecap="round"
      />

      {/* Crisp inner glass rim */}
      <rect
        x="8.75"
        y="8.75"
        width="110.5"
        height="110.5"
        rx="27.25"
        stroke={`url(#${uid}-rim)`}
        strokeWidth="1.5"
      />
    </svg>
  );
};
