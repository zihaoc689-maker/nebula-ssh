import React, { useId } from "react";

interface NebulaLogoProps {
  className?: string;
}

export const NebulaLogo: React.FC<NebulaLogoProps> = ({ className = "h-6 w-6" }) => {
  const uid = useId().replace(/:/g, "");
  return (
    <svg
      viewBox="0 0 1024 1024"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="Nebula SSH Logo"
    >
      <defs>
        <linearGradient
          id={`${uid}-bg`}
          x1="120"
          y1="90"
          x2="900"
          y2="940"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" style={{ stopColor: "var(--bg-panel)" }} />
          <stop offset="100%" style={{ stopColor: "var(--bg-app)" }} />
        </linearGradient>
        <linearGradient
          id={`${uid}-left`}
          x1="232"
          y1="530"
          x2="406"
          y2="490"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#2260fc" />
          <stop offset="68%" stopColor="#1847ee" />
          <stop offset="100%" stopColor="#132ac6" />
        </linearGradient>
        <linearGradient
          id={`${uid}-right`}
          x1="635"
          y1="460"
          x2="770"
          y2="300"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#2322c8" />
          <stop offset="48%" stopColor="#4831e4" />
          <stop offset="100%" stopColor="#8b4afb" />
        </linearGradient>
        <linearGradient
          id={`${uid}-diag`}
          x1="315"
          y1="285"
          x2="740"
          y2="555"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#53bbfd" />
          <stop offset="35%" stopColor="#4f83ff" />
          <stop offset="72%" stopColor="#7c52fd" />
          <stop offset="100%" stopColor="#bd53fd" />
        </linearGradient>
        <linearGradient
          id={`${uid}-star`}
          x1="740"
          y1="205"
          x2="835"
          y2="325"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#4f46ff" />
          <stop offset="100%" stopColor="#7b48fb" />
        </linearGradient>
      </defs>

      {/* Theme-adaptive squircle background & border */}
      <rect
        x="64"
        y="64"
        width="896"
        height="896"
        rx="224"
        fill={`url(#${uid}-bg)`}
        stroke="var(--accent)"
        strokeWidth="30"
      />

      {/* Left vertical ribbon leg */}
      <path
        d="M232 366 L404 398 L404 594 C404 612 396 629 382 640 L282 720 C258 738 232 722 232 692 Z"
        fill={`url(#${uid}-left)`}
      />

      {/* Right vertical ribbon leg */}
      <path
        d="M624 522 L624 388 C624 370 633 353 648 343 L730 292 C752 278 774 294 774 320 L774 520 C774 534 766 546 752 554 Z"
        fill={`url(#${uid}-right)`}
      />

      {/* Diagonal folded ribbon band */}
      <path
        d="M232 380 C232 352 246 332 269 318 L346 270 C369 255 399 256 421 272 L756 506 C774 519 778 538 764 553 C759 559 752 565 743 571 L666 616 C641 630 611 628 588 611 L260 379 C244 368 232 373 232 390 Z"
        fill={`url(#${uid}-diag)`}
      />

      {/* 4-point star sparkle */}
      <path
        d="M798 186 Q806 244 860 255 Q806 266 798 324 Q790 266 736 255 Q790 244 798 186 Z"
        fill={`url(#${uid}-star)`}
      />

      {/* Terminal prompt >_ (follows theme foreground) */}
      <path
        d="M648 666 L708 710 L648 754"
        stroke="var(--text-primary)"
        strokeWidth="32"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <line
        x1="742"
        y1="756"
        x2="832"
        y2="756"
        stroke="var(--text-primary)"
        strokeWidth="32"
        strokeLinecap="round"
      />
    </svg>
  );
};
