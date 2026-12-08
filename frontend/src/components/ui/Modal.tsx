import { ReactNode, useCallback, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { gsap, useGSAP, prefersReducedMotion } from '@/motion/gsap';
import { useDialogEnter } from './modalHooks';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  label: string;
  /** Extra classes for the panel, e.g. `bp-modal-wide`. */
  panelClassName?: string;
  children: ReactNode;
}

/**
 * Shared dialog backed by Radix UI Dialog: animated in and out with GSAP,
 * closes on Escape or backdrop click, locks page scroll, and manages focus
 * restoration. Children stay mounted until the exit animation finishes.
 */
export function Modal({ open, onClose, label, panelClassName = '', children }: ModalProps) {
  const [mounted, setMounted] = useState(open);
  const backdrop = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = useCallback(() => onCloseRef.current(), []);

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

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) close();
      }}
    >
      {mounted ? (
        <Dialog.Portal forceMount>
          <Dialog.Overlay forceMount ref={backdrop} className="bp-modal-backdrop">
            <Dialog.Content
              forceMount
              ref={panel}
              aria-describedby={undefined}
              className={`bp-modal ${panelClassName}`.trim()}
              onOpenAutoFocus={(e) => {
                const firstField = panel.current?.querySelector<HTMLElement>(
                  'input:not([type="hidden"]), select, textarea',
                );
                if (firstField) {
                  e.preventDefault();
                  firstField.focus({ preventScroll: true });
                }
              }}
            >
              <Dialog.Title className="sr-only">{label}</Dialog.Title>
              {children}
            </Dialog.Content>
          </Dialog.Overlay>
        </Dialog.Portal>
      ) : null}
    </Dialog.Root>
  );
}
