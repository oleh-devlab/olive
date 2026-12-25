import type { ReactNode } from "react";

// The page's icons, drawn inline: nothing is fetched for them, so the CSP
// stays at 'self'. Each is a 24-unit outline in the text's colour, sized by
// the stylesheet (.icon); the button around it carries the words, as its
// title and aria-label.

function Icon({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : "icon"}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export const ChevronLeft = () => (
  <Icon>
    <path d="m15 18-6-6 6-6" />
  </Icon>
);

export const ChevronRight = () => (
  <Icon>
    <path d="m9 18 6-6-6-6" />
  </Icon>
);

export const ChevronsLeft = () => (
  <Icon>
    <path d="m11 17-5-5 5-5" />
    <path d="m18 17-5-5 5-5" />
  </Icon>
);

export const ChevronsRight = () => (
  <Icon>
    <path d="m6 17 5-5-5-5" />
    <path d="m13 17 5-5-5-5" />
  </Icon>
);

// Fold everything away, and open everything up.
export const ChevronsDownUp = () => (
  <Icon>
    <path d="m7 20 5-5 5 5" />
    <path d="m7 4 5 5 5-5" />
  </Icon>
);

export const ChevronsUpDown = () => (
  <Icon>
    <path d="m7 15 5 5 5-5" />
    <path d="m7 9 5-5 5 5" />
  </Icon>
);

// A folder moved a place up or down.
export const ArrowUp = () => (
  <Icon>
    <path d="m5 12 7-7 7 7" />
    <path d="M12 19V5" />
  </Icon>
);

export const ArrowDown = () => (
  <Icon>
    <path d="M12 5v14" />
    <path d="m19 12-7 7-7-7" />
  </Icon>
);

// The settings: three sliders, each at its own place.
export const Sliders = () => (
  <Icon>
    <path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3" />
    <path d="M14 2v4M8 10v4M16 18v4" />
  </Icon>
);

// What a row is dragged by: two columns of dots.
export const Grip = () => (
  <Icon className="grip">
    <circle cx="9" cy="6" r="1.6" />
    <circle cx="15" cy="6" r="1.6" />
    <circle cx="9" cy="12" r="1.6" />
    <circle cx="15" cy="12" r="1.6" />
    <circle cx="9" cy="18" r="1.6" />
    <circle cx="15" cy="18" r="1.6" />
  </Icon>
);

export const Refresh = ({ spinning = false }: { spinning?: boolean }) => (
  <Icon className={spinning ? "spin" : undefined}>
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <path d="M21 3v6h-6" />
  </Icon>
);

export const Pencil = () => (
  <Icon>
    <path d="M4 20h4L19 9a2.83 2.83 0 0 0-4-4L4 16z" />
    <path d="m13.5 6.5 4 4" />
  </Icon>
);

export const Stopwatch = () => (
  <Icon>
    <circle cx="12" cy="14" r="7" />
    <path d="M12 10v4l2 2" />
    <path d="M10 3h4" />
  </Icon>
);

export const Close = () => (
  <Icon>
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </Icon>
);

export const Check = () => (
  <Icon>
    <path d="M20 6 9 17l-5-5" />
  </Icon>
);

export const Undo = () => (
  <Icon>
    <path d="M9 14 4 9l5-5" />
    <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
  </Icon>
);

export const SkipForward = () => (
  <Icon>
    <path d="m5 5 10 7-10 7z" />
    <path d="M19 5v14" />
  </Icon>
);

export const Play = () => (
  <Icon className="filled">
    <path d="m7 4 13 8-13 8z" />
  </Icon>
);

export const Pause = () => (
  <Icon className="filled">
    <path d="M7 4h3v16H7zM14 4h3v16h-3z" />
  </Icon>
);

export const Plus = () => (
  <Icon>
    <path d="M12 5v14" />
    <path d="M5 12h14" />
  </Icon>
);

export const Folders = () => (
  <Icon>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </Icon>
);

export const NoFolders = () => (
  <Icon>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    <path d="m3 3 18 18" />
  </Icon>
);

export const Search = () => (
  <Icon className="search-icon">
    <circle cx="11" cy="11" r="7" />
    <path d="m20 20-3.5-3.5" />
  </Icon>
);

export const Alert = () => (
  <Icon>
    <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </Icon>
);

export const LogOut = () => (
  <Icon>
    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
    <path d="m16 17 5-5-5-5" />
    <path d="M21 12H9" />
  </Icon>
);

// The bot's mark, as in the favicon.
export const Logo = () => (
  <svg className="logo" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
    <ellipse cx="16" cy="17" rx="10" ry="12" fill="#6b8e23" />
    <path d="M16 5c2-3 6-4 8-3-1 3-4 5-8 3z" fill="#4a6b1a" />
  </svg>
);
