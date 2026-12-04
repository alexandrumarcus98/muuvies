import type { ThemeMode } from '../types/api';

type ViewTransitionDoc = Document & {
  startViewTransition?: (update: () => void) => void;
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** Read the persisted theme mode, defaulting to dark. */
export function readStoredTheme(): ThemeMode {
  try {
    return localStorage.getItem('theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** Apply `html.dark` and persist theme mode, using View Transitions when animated. */
export function applyTheme(theme: ThemeMode, animate = false): void {
  const apply = () => {
    document.documentElement.classList.toggle('dark', theme !== 'light');
  };

  const doc = document as ViewTransitionDoc;
  if (animate && typeof doc.startViewTransition === 'function' && !prefersReducedMotion()) {
    try {
      doc.startViewTransition(apply);
    } catch {
      apply();
    }
  } else {
    apply();
  }

  try {
    localStorage.setItem('theme', theme);
  } catch {
    // ignore storage errors
  }
}
