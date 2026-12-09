import { Image as TauriImage } from "@tauri-apps/api/image";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "./tauri";

export interface LogoThemeColors {
  bg: string;
  bgEnd: string;
  border: string;
  prompt: string;
}

/**
 * Generates the Nebula SSH vector logo SVG string matching the folded ribbon N + sparkle + >_ mark.
 * Background lightness/darkness, squircle border color, and terminal prompt color follow the active UI theme.
 */
export function buildNebulaLogoSvg(colors: LogoThemeColors, uid = "nebula"): string {
  return `<svg viewBox="0 0 1024 1024" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="${uid}-bg" x1="120" y1="90" x2="900" y2="940" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${colors.bg}" />
      <stop offset="100%" stop-color="${colors.bgEnd}" />
    </linearGradient>
    <linearGradient id="${uid}-left" x1="232" y1="530" x2="406" y2="490" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#2260fc" />
      <stop offset="68%" stop-color="#1847ee" />
      <stop offset="100%" stop-color="#132ac6" />
    </linearGradient>
    <linearGradient id="${uid}-right" x1="635" y1="460" x2="770" y2="300" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#2322c8" />
      <stop offset="48%" stop-color="#4831e4" />
      <stop offset="100%" stop-color="#8b4afb" />
    </linearGradient>
    <linearGradient id="${uid}-diag" x1="315" y1="285" x2="740" y2="555" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#53bbfd" />
      <stop offset="35%" stop-color="#4f83ff" />
      <stop offset="72%" stop-color="#7c52fd" />
      <stop offset="100%" stop-color="#bd53fd" />
    </linearGradient>
    <linearGradient id="${uid}-star" x1="740" y1="205" x2="835" y2="325" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#4f46ff" />
      <stop offset="100%" stop-color="#7b48fb" />
    </linearGradient>
  </defs>

  <!-- Theme-adaptive squircle background & border -->
  <rect x="64" y="64" width="896" height="896" rx="224" fill="url(#${uid}-bg)" stroke="${colors.border}" stroke-width="30" />

  <!-- Left vertical ribbon leg -->
  <path d="M232 366 L404 398 L404 594 C404 612 396 629 382 640 L282 720 C258 738 232 722 232 692 Z" fill="url(#${uid}-left)" />

  <!-- Right vertical ribbon leg -->
  <path d="M624 522 L624 388 C624 370 633 353 648 343 L730 292 C752 278 774 294 774 320 L774 520 C774 534 766 546 752 554 Z" fill="url(#${uid}-right)" />

  <!-- Diagonal folded ribbon band -->
  <path d="M232 380 C232 352 246 332 269 318 L346 270 C369 255 399 256 421 272 L756 506 C774 519 778 538 764 553 C759 559 752 565 743 571 L666 616 C641 630 611 628 588 611 L260 379 C244 368 232 373 232 390 Z" fill="url(#${uid}-diag)" />

  <!-- 4-point star sparkle -->
  <path d="M798 186 Q806 244 860 255 Q806 266 798 324 Q790 266 736 255 Q790 244 798 186 Z" fill="url(#${uid}-star)" />

  <!-- Terminal prompt >_ -->
  <path d="M648 666 L708 710 L648 754" stroke="${colors.prompt}" stroke-width="32" stroke-linecap="round" stroke-linejoin="round" />
  <line x1="742" y1="756" x2="832" y2="756" stroke="${colors.prompt}" stroke-width="32" stroke-linecap="round" />
</svg>`;
}

let iconSyncSeq = 0;

/**
 * Syncs browser favicon and live Tauri taskbar/window icon with the active UI theme's CSS tokens.
 */
export function syncAppIconToTheme(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const seq = ++iconSyncSeq;

  requestAnimationFrame(() => {
    if (seq !== iconSyncSeq) return;
    const cs = getComputedStyle(document.documentElement);
    const bg = cs.getPropertyValue("--bg-panel").trim() || "#1f2335";
    const bgEnd = cs.getPropertyValue("--bg-app").trim() || bg;
    const border = cs.getPropertyValue("--accent").trim() || "#7aa2f7";
    const prompt = cs.getPropertyValue("--text-primary").trim() || "#c0caf5";

    const svg = buildNebulaLogoSvg({ bg, bgEnd, border, prompt }, "appicon");
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

    // 1) Update document favicon
    let link = document.querySelector<HTMLLinkElement>("link[rel='icon']");
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.type = "image/svg+xml";
    link.href = svgDataUrl;

    // 2) Update live Tauri window / taskbar icon with RGBA buffer rendered from theme-colored SVG
    if (!isTauriRuntime()) return;
    const img = new window.Image();
    img.onload = () => {
      if (seq !== iconSyncSeq) return;
      const size = 128;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(img, 0, 0, size, size);
      const rgba = ctx.getImageData(0, 0, size, size).data;
      void (async () => {
        try {
          const tauriImg = await TauriImage.new(new Uint8Array(rgba.buffer), size, size);
          await getCurrentWindow().setIcon(tauriImg);
          await tauriImg.close();
        } catch {
          // Ignore if platform doesn't support runtime setIcon
        }
      })();
    };
    img.src = svgDataUrl;
  });
}
