import type { PreviewImageItem } from '@/types/api';
import { adultToLightboxImages, formatMediaSub, mediaToLightboxImages } from './release';
import type { HoverPreviewState, LightboxState, MediaCacheMap } from './types';

interface HoverPreviewCardProps {
  hoverPreview: HoverPreviewState;
  hoverFrameIdx: number;
  mediaPreviewsByKey: MediaCacheMap;
  mediaLoadingKeys: Record<string, boolean>;
  previewsByGuid: Record<string, PreviewImageItem[]>;
  previewLoading: Record<string, boolean>;
  previewErrors: Record<string, string>;
  onClearTimers: () => void;
  onScheduleClose: () => void;
  onSetFrameIdx: (idx: number) => void;
  onSetFramePaused: (paused: boolean) => void;
  onDismiss: () => void;
  onOpenLightbox: (lb: LightboxState) => void;
}

export function HoverPreviewCard({
  hoverPreview,
  hoverFrameIdx,
  mediaPreviewsByKey,
  mediaLoadingKeys,
  previewsByGuid,
  previewLoading,
  previewErrors,
  onClearTimers,
  onScheduleClose,
  onSetFrameIdx,
  onSetFramePaused,
  onDismiss,
  onOpenLightbox,
}: HoverPreviewCardProps) {
  if (hoverPreview.mode === 'media') {
    const media = hoverPreview.lookupKey ? mediaPreviewsByKey[hoverPreview.lookupKey] : undefined;
    const mLoading = Boolean(hoverPreview.lookupKey && mediaLoadingKeys[hoverPreview.lookupKey]);
    const frames = media?.frames || [];
    const activeIdx = frames.length > 0 ? hoverFrameIdx % frames.length : 0;
    const activeFrame = frames[activeIdx];
    return (
      <div
        className="ws-hover-preview"
        role="tooltip"
        style={{ left: hoverPreview.x, top: hoverPreview.y }}
        onPointerEnter={onClearTimers}
        onPointerLeave={onScheduleClose}
      >
        {mLoading && (
          <div className="ws-hover-preview-empty">Loading frames…</div>
        )}
        {!mLoading && (!media || (frames.length === 0 && !media.poster)) && (
          <div className="ws-hover-preview-empty">No TMDB preview found.</div>
        )}
        {!mLoading && media && (frames.length > 0 || media.poster) && (
          <>
            <div className="ws-hover-media-head">
              <p className="ws-hover-media-title">{media.title}</p>
              <p className="ws-hover-media-sub">{formatMediaSub(media)}</p>
              {media.overview && <p className="ws-media-overview">{media.overview}</p>}
            </div>
            {activeFrame ? (
              <button
                type="button"
                className="ws-hover-preview-cover"
                onMouseEnter={() => onSetFramePaused(true)}
                onMouseLeave={() => onSetFramePaused(false)}
                onClick={() => {
                  onDismiss();
                  onOpenLightbox({
                    kind: 'media',
                    guid: hoverPreview.guid,
                    title: media.title,
                    images: mediaToLightboxImages(media),
                    index: activeIdx,
                  });
                }}
              >
                <img
                  src={`/api/media/preview/img/${encodeURIComponent(activeFrame)}?size=w780`}
                  alt={`${media.title} frame ${activeIdx + 1}`}
                  referrerPolicy="no-referrer"
                />
                <span className="ws-preview-badge">
                  {frames.length > 1
                    ? `${activeIdx + 1} / ${frames.length} · Click to zoom`
                    : 'Click to zoom'}
                </span>
              </button>
            ) : media.poster ? (
              <div className="ws-hover-preview-cover">
                <img
                  src={`/api/media/preview/img/${encodeURIComponent(media.poster)}?size=w342`}
                  alt={`${media.title} poster`}
                  referrerPolicy="no-referrer"
                />
              </div>
            ) : null}
            {frames.length > 1 && (
              <div className="ws-hover-preview-thumbs">
                {frames.slice(0, 5).map((frame, i) => (
                  <button
                    key={frame}
                    type="button"
                    className={`ws-hover-preview-thumb ${i === activeIdx ? 'is-active' : ''}`}
                    onMouseEnter={() => {
                      onSetFramePaused(true);
                      onSetFrameIdx(i);
                    }}
                    onMouseLeave={() => onSetFramePaused(false)}
                    onClick={() => {
                      onDismiss();
                      onOpenLightbox({
                        kind: 'media',
                        guid: hoverPreview.guid,
                        title: media.title,
                        images: mediaToLightboxImages(media),
                        index: i,
                      });
                    }}
                  >
                    <img
                      src={`/api/media/preview/img/${encodeURIComponent(frame)}?size=w780`}
                      alt=""
                      referrerPolicy="no-referrer"
                    />
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  const hoverImgs = previewsByGuid[hoverPreview.guid] || [];
  const hoverLoading = Boolean(previewLoading[hoverPreview.guid]);
  const hoverErr = previewErrors[hoverPreview.guid];
  return (
    <div
      className="ws-hover-preview"
      role="tooltip"
      style={{ left: hoverPreview.x, top: hoverPreview.y }}
      onPointerEnter={onClearTimers}
      onPointerLeave={onScheduleClose}
    >
      {hoverLoading && (
        <div className="ws-hover-preview-empty">Loading preview…</div>
      )}
      {!hoverLoading && hoverErr && (
        <div className="ws-hover-preview-empty">{hoverErr}</div>
      )}
      {!hoverLoading && !hoverErr && hoverImgs.length === 0 && (
        <div className="ws-hover-preview-empty">No preview images found.</div>
      )}
      {!hoverLoading && !hoverErr && hoverImgs.length > 0 && (
        <>
          <button
            type="button"
            className="ws-hover-preview-cover"
            onClick={() => {
              onDismiss();
              onOpenLightbox({
                kind: 'adult',
                guid: hoverPreview.guid,
                title: hoverPreview.title,
                images: adultToLightboxImages(hoverImgs),
                index: 0,
              });
            }}
          >
            <img
              src={`/api/vault/x/preview/img/${encodeURIComponent(hoverImgs[0].id)}`}
              alt={`${hoverPreview.title} preview cover`}
              referrerPolicy="no-referrer"
            />
            <span className="ws-preview-badge">
              {hoverImgs.length > 1 ? `1 / ${hoverImgs.length} · Click to zoom` : 'Click to zoom'}
            </span>
          </button>
          {hoverImgs.length > 1 && (
            <div className="ws-hover-preview-thumbs">
              {hoverImgs.slice(1, 5).map((img, i) => (
                <button
                  key={img.id}
                  type="button"
                  className="ws-hover-preview-thumb"
                  onClick={() => {
                    onDismiss();
                    onOpenLightbox({
                      kind: 'adult',
                      guid: hoverPreview.guid,
                      title: hoverPreview.title,
                      images: adultToLightboxImages(hoverImgs),
                      index: i + 1,
                    });
                  }}
                >
                  <img
                    src={`/api/vault/x/preview/img/${encodeURIComponent(img.id)}`}
                    alt=""
                    referrerPolicy="no-referrer"
                  />
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
