import React, { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../store/useAppStore";

interface AnimatedModalProps {
  open: boolean;
  onBackdropClick?: () => void;
  align?: "center" | "top";
  zIndexClass?: string;
  children: React.ReactNode;
}

export const AnimatedModal: React.FC<AnimatedModalProps> = ({
  open,
  onBackdropClick,
  align = "center",
  zIndexClass = "z-50",
  children,
}) => {
  const animationsEnabled = useAppStore((s) => s.settings.animationsEnabled);
  const animationSpeed = useAppStore((s) => s.settings.animationSpeed);
  const [rendered, setRendered] = useState(open);
  const mouseDownOnBackdropRef = useRef(false);

  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    const speed = Math.min(2.5, Math.max(0.4, animationSpeed || 1));
    const exitMs = animationsEnabled ? Math.round(210 / speed) + 40 : 0;
    if (exitMs <= 0) {
      setRendered(false);
      return;
    }
    const timer = setTimeout(() => setRendered(false), exitMs);
    return () => clearTimeout(timer);
  }, [open, rendered, animationsEnabled, animationSpeed]);

  if (!rendered) return null;

  return (
    <div
      onMouseDown={(e) => {
        mouseDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (open && onBackdropClick && e.target === e.currentTarget && mouseDownOnBackdropRef.current) {
          onBackdropClick();
        }
        mouseDownOnBackdropRef.current = false;
      }}
      className={`fixed inset-0 ${zIndexClass} flex justify-center bg-black/60 backdrop-blur-[1px] ${
        align === "top" ? "items-start pt-20" : "items-center p-4"
      } ${open ? "anim-backdrop-enter" : "anim-backdrop-exit pointer-events-none"}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex w-full justify-center ${open ? "anim-modal-enter" : "anim-modal-exit"}`}
      >
        {children}
      </div>
    </div>
  );
};

interface AnimatedPopoverProps {
  open: boolean;
  className?: string;
  children: React.ReactNode;
}

export const AnimatedPopover: React.FC<AnimatedPopoverProps> = ({
  open,
  className = "",
  children,
}) => {
  const animationsEnabled = useAppStore((s) => s.settings.animationsEnabled);
  const animationSpeed = useAppStore((s) => s.settings.animationSpeed);
  const [rendered, setRendered] = useState(open);

  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    const speed = Math.min(2.5, Math.max(0.4, animationSpeed || 1));
    const exitMs = animationsEnabled ? Math.round(210 / speed) + 30 : 0;
    if (exitMs <= 0) {
      setRendered(false);
      return;
    }
    const timer = setTimeout(() => setRendered(false), exitMs);
    return () => clearTimeout(timer);
  }, [open, rendered, animationsEnabled, animationSpeed]);

  if (!rendered) return null;

  return (
    <div
      className={`${className} ${
        open ? "anim-popover-enter" : "anim-popover-exit pointer-events-none"
      }`}
    >
      {children}
    </div>
  );
};
