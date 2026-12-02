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
