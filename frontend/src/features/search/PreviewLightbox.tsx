import { useCallback, useEffect, useRef, useState } from 'react';
import { useBackdropDismiss, useDialogEnter } from '@/components/ui';
import { ZOOM_LEVELS } from './release';
import type { LightboxState } from './types';

interface PreviewLightboxProps {
  lightbox: LightboxState | null;
  vaultUnlocked: boolean;
  onChange: (updater: (prev: LightboxState | null) => LightboxState | null) => void;
}

export function PreviewLightbox({ lightbox, vaultUnlocked, onChange }: PreviewLightboxProps) {
  const [lightboxZoom, setLightboxZoom] = useState<number>(1);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const lightboxBackdropRef = useRef<HTMLDivElement | null>(null);
  const lightboxPanelRef = useRef<HTMLDivElement | null>(null);

  const closeLightbox = useCallback(() => onChange(() => null), [onChange]);
  const lightboxDismiss = useBackdropDismiss(closeLightbox);
  useDialogEnter(
    lightboxBackdropRef,
    lightboxPanelRef,
    Boolean(lightbox && (lightbox.kind === 'media' || vaultUnlocked)),
  );

  // Lightbox keyboard navigation
  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onChange(() => null);
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setLightboxZoom((z) => ZOOM_LEVELS.find((lvl) => lvl > z) ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1]);
      } else if (e.key === '-') {
        e.preventDefault();
        setLightboxZoom((z) => [...ZOOM_LEVELS].reverse().find((lvl) => lvl < z) ?? 1);
      } else if (e.key === '0') {
        e.preventDefault();
        setLightboxZoom(1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        onChange((prev) =>
          prev
            ? {
                ...prev,
                index: (prev.index - 1 + prev.images.length) % prev.images.length,
              }
            : null,
        );
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        onChange((prev) =>
          prev
            ? {
                ...prev,
                index: (prev.index + 1) % prev.images.length,
              }
            : null,
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightbox, onChange]);

  useEffect(() => {
    setLightboxZoom(1);
  }, [lightbox?.guid, lightbox?.index]);

  if (!lightbox || (lightbox.kind !== 'media' && !vaultUnlocked)) {
    return null;
  }

  return (
    <div
      ref={lightboxBackdropRef}
      className="bp-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview lightbox for ${lightbox.title}`}
      onPointerDown={lightboxDismiss.onPointerDown}
      onClick={lightboxDismiss.onClick}
      onTouchStart={(e) => {
        if (lightboxZoom > 1) {
          touchStartRef.current = null;
          return;
        }
        const t = e.touches[0];
        if (t) touchStartRef.current = { x: t.clientX, y: t.clientY };
      }}
      onTouchEnd={(e) => {
        const start = touchStartRef.current;
        touchStartRef.current = null;
        if (lightboxZoom > 1) return;
        const t = e.changedTouches[0];
        if (!start || !t) return;
        const dx = t.clientX - start.x;
        const dy = t.clientY - start.y;
        if (dy > 60 && Math.abs(dy) > Math.abs(dx)) {
          onChange(() => null);
        } else if (dx > 40) {
          onChange((prev) =>
            prev
              ? { ...prev, index: (prev.index - 1 + prev.images.length) % prev.images.length }
              : null,
          );
        } else if (dx < -40) {
          onChange((prev) =>
            prev ? { ...prev, index: (prev.index + 1) % prev.images.length } : null,
          );
        }
      }}
    >
      <div
        ref={lightboxPanelRef}
        className="bp-modal bp-modal-wide ws-lightbox-panel"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="bp-row">
          <span className="bp-kicker">
            Preview {lightbox.index + 1} / {lightbox.images.length}
            {lightbox.images[lightbox.index]?.role === 'cover' ? ' · Cover' : ''}
          </span>
          <div className="ws-lightbox-controls">
            <button
              type="button"
              className="bp-pill bp-pill-ghost"
              disabled={lightboxZoom <= 1}
              onClick={() =>
                setLightboxZoom((z) => [...ZOOM_LEVELS].reverse().find((lvl) => lvl < z) ?? 1)
              }
              aria-label="Zoom out"
              title="Zoom out (-)"
            >
              −
            </button>
            <button
              type="button"
              className="bp-pill bp-pill-ghost"
              onClick={() => setLightboxZoom((z) => (z === 1 ? 2 : 1))}
              aria-label="Toggle zoom"
              title="Toggle fit / 200% (0 to reset)"
            >
              {lightboxZoom === 1 ? 'Fit' : `${Math.round(lightboxZoom * 100)}%`}
            </button>
            <button
              type="button"
              className="bp-pill bp-pill-ghost"
              disabled={lightboxZoom >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]}
              onClick={() =>
                setLightboxZoom(
                  (z) => ZOOM_LEVELS.find((lvl) => lvl > z) ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1],
                )
              }
              aria-label="Zoom in"
              title="Zoom in (+)"
            >
              +
            </button>
            <button
              type="button"
              className="bp-pill bp-pill-ghost"
              onClick={() => onChange(() => null)}
              aria-label="Close preview lightbox"
            >
              Close (Esc)
            </button>
          </div>
        </div>

        <div className={`ws-lightbox-stage ${lightboxZoom > 1 ? 'is-zoomed' : ''}`}>
          <img
            src={lightbox.images[lightbox.index].src}
            alt={`${lightbox.title} frame ${lightbox.index + 1}`}
            referrerPolicy="no-referrer"
            onClick={() => setLightboxZoom((z) => (z === 1 ? 2 : 1))}
            style={lightboxZoom > 1 ? { width: `${lightboxZoom * 100}%` } : undefined}
          />
        </div>

        {lightbox.images.length > 1 && (
          <div className="ws-lightbox-strip" role="group" aria-label="Preview thumbnails">
            {lightbox.images.map((thumb, idx) => (
              <button
                key={thumb.key}
                type="button"
                className={`ws-lightbox-thumb ${idx === lightbox.index ? 'is-active' : ''}`}
                onClick={() => onChange((prev) => (prev ? { ...prev, index: idx } : null))}
                aria-label={`View frame ${idx + 1}`}
                aria-current={idx === lightbox.index ? 'true' : undefined}
              >
                <img
                  src={thumb.src}
                  alt=""
                  referrerPolicy="no-referrer"
                />
              </button>
            ))}
          </div>
        )}

        <div className="bp-row">
          <button
            type="button"
            className="bp-pill bp-pill-ghost"
            onClick={() =>
              onChange((prev) =>
                prev
                  ? { ...prev, index: (prev.index - 1 + prev.images.length) % prev.images.length }
                  : null,
              )
            }
          >
            Prev (←)
          </button>
          <button
            type="button"
            className="bp-pill bp-pill-ghost"
            onClick={() =>
              onChange((prev) =>
                prev ? { ...prev, index: (prev.index + 1) % prev.images.length } : null,
              )
            }
          >
            Next (→)
          </button>
        </div>
      </div>
    </div>
  );
}
