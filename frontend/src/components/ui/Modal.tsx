import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { gsap, useGSAP, prefersReducedMotion } from '@/motion/gsap';
import { useBackdropDismiss, useDialogEnter } from './modalHooks';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  label: string;
  /** Extra classes for the panel, e.g. `bp-modal-wide`. */
  panelClassName?: string;
  children: ReactNode;
}

/**
 * Shared dialog: animated in and out, closes on Escape or a real backdrop
 * click, locks page scroll, moves focus into the panel and gives it back on
 * close. Children stay mounted until the exit animation has finished.
 */
export function Modal({ open, onClose, label, panelClassName = '', children }: ModalProps) {
  const [mounted, setMounted] = useState(open);
  const backdrop = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  // Parents pass inline closures that change on every render (the shell
  // re-renders on each poll); keep the latest one without re-running effects.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = useCallback(() => onCloseRef.current(), []);
  const dismiss = useBackdropDismiss(close);

  if (open && !mounted) setMounted(true);

  useDialogEnter(backdrop, panel, open && mounted);

  // Exit animation, then unmount.
  useGSAP(
    () => {
      if (open || !mounted || !backdrop.current) return;
      if (prefersReducedMotion()) {
        setMounted(false);
        return;
      }
      gsap.to(panel.current, { autoAlpha: 0, y: 14, duration: 0.18, ease: 'power2.in' });
      gsap.to(backdrop.current, {
        autoAlpha: 0,
        duration: 0.22,
        delay: 0.04,
        ease: 'power2.in',
        onComplete: () => setMounted(false),
      });
    },
    { dependencies: [open, mounted] },
  );

  // Escape, scroll lock and focus handling while open.
  useEffect(() => {
    if (!open) return;
    returnFocus.current = document.activeElement as HTMLElement | null;
    const focusTarget =
      panel.current?.querySelector<HTMLElement>('input:not([type="hidden"]), select, textarea') ?? panel.current;
    focusTarget?.focus({ preventScroll: true });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
      returnFocus.current?.focus?.({ preventScroll: true });
    };
  }, [open, close]);

  if (!mounted) return null;

  return (
    <div
      ref={backdrop}
      className="bp-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      onPointerDown={dismiss.onPointerDown}
      onClick={dismiss.onClick}
    >
      <div ref={panel} className={`bp-modal ${panelClassName}`.trim()} tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}
