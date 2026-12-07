import { useCallback, useRef } from 'react';
import { gsap, useGSAP, prefersReducedMotion } from '@/motion/gsap';

/**
 * Backdrop dismissal that only fires when the press both started and ended on
 * the backdrop. A plain `onClick` + `target === currentTarget` check also fires
 * when you press inside the panel (e.g. selecting text in an input) and release
 * outside it, which closed modals mid-typing.
 */
export function useBackdropDismiss(onDismiss: () => void) {
  const pressedOnBackdrop = useRef(false);
  const onPointerDown = useCallback((e: React.PointerEvent) => {
    pressedOnBackdrop.current = e.target === e.currentTarget;
  }, []);
  const onClick = useCallback(
    (e: React.MouseEvent) => {
      const startedHere = pressedOnBackdrop.current;
      pressedOnBackdrop.current = false;
      if (startedHere && e.target === e.currentTarget) onDismiss();
    },
    [onDismiss],
  );
  return { onPointerDown, onClick };
}

/** Fade the backdrop and lift the panel in when `active` turns true. */
export function useDialogEnter(
  backdrop: React.RefObject<HTMLElement | null>,
  panel: React.RefObject<HTMLElement | null>,
  active: boolean,
) {
  useGSAP(
    () => {
      if (!active || !backdrop.current || prefersReducedMotion()) return;
      // Opacity, not autoAlpha: a visibility:hidden panel can't take focus,
      // and the modal focuses its first field as soon as it opens.
      gsap.fromTo(backdrop.current, { opacity: 0 }, { opacity: 1, duration: 0.25, ease: 'power2.out' });
      if (panel.current) {
        gsap.fromTo(
          panel.current,
          { opacity: 0, y: 28, scale: 0.98 },
          { opacity: 1, y: 0, scale: 1, duration: 0.55, ease: 'expo.out', clearProps: 'transform' },
        );
      }
    },
    { dependencies: [active] },
  );
}
