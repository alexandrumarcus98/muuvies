import {
  formatDurationLabel,
  STORYBOARD_SLICE_COUNT,
  type QueueTorrentDisplayItem,
  type StoryboardFrame,
  type StoryboardState,
} from './queue';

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
