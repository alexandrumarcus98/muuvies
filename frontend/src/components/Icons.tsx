// Small stroke icons for the console UI (15px, 1.4 stroke, set in .bp-icon-btn).
// Drawn here instead of glyphs so every icon shares one weight.
import type { ReactNode } from 'react';

type IconProps = { className?: string };

const svg = (children: ReactNode) =>
  function Icon({ className }: IconProps) {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false" className={className}>
        {children}
      </svg>
    );
  };

export const MenuIcon = svg(
  <>
    <path d="M2.5 4.5h11" />
    <path d="M2.5 8h11" />
    <path d="M2.5 11.5h11" />
  </>,
);

export const CloseIcon = svg(
  <>
    <path d="M4 4l8 8" />
    <path d="M12 4l-8 8" />
  </>,
);

export const SunIcon = svg(
  <>
    <circle cx="8" cy="8" r="2.75" />
    <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06" />
  </>,
);

export const MoonIcon = svg(<path d="M13.2 9.6A5.5 5.5 0 0 1 6.4 2.8a5.5 5.5 0 1 0 6.8 6.8z" />);

export const SearchIcon = svg(
  <>
    <circle cx="7" cy="7" r="4.25" />
    <path d="M10.2 10.2l3.3 3.3" />
  </>,
);

export const FiltersIcon = svg(
  <>
    <path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6" />
    <circle cx="10" cy="4.5" r="1.5" />
    <circle cx="6" cy="11.5" r="1.5" />
  </>,
);

export const DensityIcon = svg(
  <>
    <path d="M2.5 3.5h11M2.5 6.5h11M2.5 9.5h11M2.5 12.5h11" />
  </>,
);

export const MoreIcon = svg(
  <>
    <circle cx="3.5" cy="8" r="0.6" />
    <circle cx="8" cy="8" r="0.6" />
    <circle cx="12.5" cy="8" r="0.6" />
  </>,
);

export const SidebarIcon = svg(
  <>
    <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.75" />
    <path d="M6 2.75v10.5" />
  </>,
);

export const BellIcon = svg(
  <>
    <path d="M12 10.5H4a1 1 0 0 1-.8-.4c.5-.8.8-1.8.8-3.1a4 4 0 0 1 8 0c0 1.3.3 2.3.8 3.1a1 1 0 0 1-.8.4z" />
    <path d="M6.7 12.2a1.5 1.5 0 0 0 2.6 0" />
  </>,
);

export const PlayCircleIcon = svg(
  <>
    <circle cx="8" cy="8" r="5.5" />
    <path d="M6.75 5.75l3.75 2.25-3.75 2.25z" />
  </>,
);

export const DownloadIcon = svg(
  <>
    <path d="M8 2.5v7.5" />
    <path d="M5 7.5l3 3 3-3" />
    <path d="M3 13h10" />
  </>,
);

export const PulseIcon = svg(
  <path d="M2 8h2.5l1.5-4 3 8 1.75-4H14" />,
);

export const ShieldIcon = svg(
  <path d="M8 2.25l4.75 1.8v3.7c0 3.05-2.05 5.15-4.75 6-2.7-.85-4.75-2.95-4.75-6v-3.7L8 2.25z" />,
);

export const ChevronDownIcon = svg(<path d="M4.5 6.25L8 9.75l3.5-3.5" />);
