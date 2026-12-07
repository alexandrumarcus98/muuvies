import {
  formatDurationLabel,
  STORYBOARD_SLICE_COUNT,
  type QueueTorrentDisplayItem,
  type StoryboardFrame,
  type StoryboardState,
} from './queue';

export async function captureStoryboardFromVideoUrl(
  directUrl: string,
  maxPlayableRatio: number,
  signal: AbortSignal,
  onMeta: (durationSeconds: number) => void,
  onFrame: (index: number, frame: StoryboardFrame) => void,
): Promise<void> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';

  const cleanup = () => {
    video.pause();
    video.removeAttribute('src');
    video.load();
  };

  const onAbort = () => cleanup();
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timeout = window.setTimeout(() => {
        detach();
        reject(new Error('Timed out waiting for video metadata.'));
      }, 15000);

      const handleLoaded = () => {
        detach();
        resolve();
      };
      const handleErr = () => {
        detach();
        reject(new Error('Browser could not decode this video format for preview. Click Watch to play.'));
      };
      const handleAbort = () => {
        detach();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const detach = () => {
        window.clearTimeout(timeout);
        video.removeEventListener('loadedmetadata', handleLoaded);
        video.removeEventListener('error', handleErr);
        signal.removeEventListener('abort', handleAbort);
      };

      video.addEventListener('loadedmetadata', handleLoaded, { once: true });
      video.addEventListener('error', handleErr, { once: true });
      signal.addEventListener('abort', handleAbort, { once: true });
      video.src = directUrl;
      video.load();
    });

    if (signal.aborted) return;
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    if (duration <= 0) {
      throw new Error('Video duration unavailable yet for preview.');
    }
    onMeta(duration);

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable.');
    }

    const spanDuration = Math.max(1, duration * Math.max(0.08, Math.min(1, maxPlayableRatio)));
    const sliceTimes = Array.from({ length: STORYBOARD_SLICE_COUNT }, (_, idx) => {
      const ratio = (idx + 0.5) / STORYBOARD_SLICE_COUNT;
      return Math.min(Math.max(0.25, spanDuration - 0.5), Math.max(0.25, spanDuration * ratio));
    });

    for (let idx = 0; idx < sliceTimes.length; idx += 1) {
      if (signal.aborted) return;
      const targetTime = sliceTimes[idx];
      await new Promise<void>((resolve, reject) => {
        const seekTimeout = window.setTimeout(() => {
          detach();
          reject(new Error('Preview seek timed out while loading video chunks.'));
        }, 7000);

        const handleSeeked = () => {
          window.requestAnimationFrame(() => {
            detach();
            resolve();
          });
        };
        const handleErr = () => {
          detach();
          reject(new Error('Could not decode frame at this timestamp.'));
        };
        const handleAbort = () => {
          detach();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const detach = () => {
          window.clearTimeout(seekTimeout);
          video.removeEventListener('seeked', handleSeeked);
          video.removeEventListener('error', handleErr);
          signal.removeEventListener('abort', handleAbort);
        };

        video.addEventListener('seeked', handleSeeked, { once: true });
        video.addEventListener('error', handleErr, { once: true });
        signal.addEventListener('abort', handleAbort, { once: true });
        video.currentTime = targetTime;
      });

      if (signal.aborted) return;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        const targetW = Math.min(480, video.videoWidth);
        const targetH = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * targetW));
        canvas.width = targetW;
        canvas.height = targetH;
        ctx.drawImage(video, 0, 0, targetW, targetH);
        const url = canvas.toDataURL('image/jpeg', 0.78);
        onFrame(idx, {
          url,
          timeSeconds: targetTime,
          label: formatDurationLabel(targetTime),
        });
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    cleanup();
  }
}

interface StoryboardPanelProps {
  item: QueueTorrentDisplayItem;
  board: StoryboardState;
  activeSliceIdx: number;
  hoveredSliceIdx: number | null;
  previewPaused: boolean;
  onTogglePaused: () => void;
  onClose: () => void;
  onWatch: () => void;
  onHoverSlice: (idx: number | null) => void;
  onSelectSlice: (idx: number) => void;
}

export function StoryboardPanel({
  item,
  board,
  activeSliceIdx,
  hoveredSliceIdx,
  previewPaused,
  onTogglePaused,
  onClose,
  onWatch,
  onHoverSlice,
  onSelectSlice,
}: StoryboardPanelProps) {
  const activeFrame =
    board.frames[hoveredSliceIdx ?? activeSliceIdx] ??
    board.frames.find((frame): frame is StoryboardFrame => Boolean(frame)) ??
    null;

  return (
    <div className="ws-dl-preview">
      <div className="bp-row" style={{ marginBottom: '0.55rem' }}>
        <span className="bp-kicker">
          5s storyboard · 1s/cut
          {board.durationSeconds > 0 ? ` · Length ${formatDurationLabel(board.durationSeconds)}` : ''}
          {board.partial ? ' · Working download' : ''}
        </span>
        <div className="bp-nav-actions">
          {board.frames.filter(Boolean).length > 1 ? (
            <button type="button" className="bp-pill bp-pill-ghost" onClick={onTogglePaused}>
              {previewPaused ? 'Play 5s' : 'Pause'}
            </button>
          ) : null}
          <button type="button" className="bp-pill bp-pill-ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      {board.error ? (
        <div className="bp-alert" style={{ fontSize: 13 }}>
          {board.error}
        </div>
      ) : null}

      {activeFrame ? (
        <div className="ws-dl-stage-wrap">
          <button type="button" className="ws-dl-stage" onClick={onWatch} title="Open full player">
            <img src={activeFrame.url} alt={`${item.name} preview at ${activeFrame.label}`} />
            <span className="ws-preview-badge">
              {activeFrame.label}
              {board.durationSeconds > 0 ? ` / ${formatDurationLabel(board.durationSeconds)}` : ''}
              {' · '}Cut {(hoveredSliceIdx ?? activeSliceIdx) + 1}/{STORYBOARD_SLICE_COUNT}
              {board.loading ? ' · Sampling…' : ''}
            </span>
          </button>

          <div
            className="ws-dl-scrub-bar"
            role="group"
            aria-label="5-second storyboard slices"
            onMouseLeave={() => onHoverSlice(null)}
          >
            {board.frames.map((frame, idx) => {
              const isActive = (hoveredSliceIdx ?? activeSliceIdx) === idx;
              return (
                <button
                  key={idx}
                  type="button"
                  className={`ws-dl-scrub-slot ${isActive ? 'is-active' : ''}`}
                  disabled={!frame}
                  onMouseEnter={() => {
                    if (frame) {
                      onHoverSlice(idx);
                      onSelectSlice(idx);
                    }
                  }}
                  onClick={() => {
                    if (frame) onSelectSlice(idx);
                  }}
                  aria-label={frame ? `Jump to preview cut ${idx + 1} at ${frame.label}` : `Loading cut ${idx + 1}`}
                >
                  <span className="ws-dl-scrub-thumb">
                    {frame ? <img src={frame.url} alt="" /> : null}
                  </span>
                  <span className="ws-dl-scrub-time">{frame ? frame.label : `${idx + 1}s`}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : board.loading ? (
        <p className="bp-muted" style={{ margin: '0.25rem 0 0', fontSize: 13 }}>
          Sampling 5 cuts across the movie…
        </p>
      ) : null}
    </div>
  );
}
