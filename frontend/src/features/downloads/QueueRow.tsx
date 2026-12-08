import { InfoTooltip, PlayIcon, RowActionMenu } from '@/components/ui';
import {
  detectQueueResolution,
  type QueueAction,
  type QueueTorrentDisplayItem,
  type StoryboardState,
} from './queue';
import { StoryboardPanel } from './Storyboard';

interface QueueRowProps {
  item: QueueTorrentDisplayItem;
  isBusy: boolean;
  previewOpen: boolean;
  board?: StoryboardState;
  activeSliceIdx: number;
  hoveredSliceIdx: number | null;
  previewPaused: boolean;
  onTogglePreview: (item: QueueTorrentDisplayItem) => void;
  onWatch: (item: QueueTorrentDisplayItem) => void;
  onAction: (hash: string, action: QueueAction) => void;
  onRequestDelete: (hash: string) => void;
  onTogglePaused: () => void;
  onHoverSlice: (idx: number | null) => void;
  onSelectSlice: (idx: number) => void;
}

export function QueueRow({
  item,
  isBusy,
  previewOpen,
  board,
  activeSliceIdx,
  hoveredSliceIdx,
  previewPaused,
  onTogglePreview,
  onWatch,
  onAction,
  onRequestDelete,
  onTogglePaused,
  onHoverSlice,
  onSelectSlice,
}: QueueRowProps) {
  const dlSpeed = item.download_speed_formatted || '0 B/s';
  const ulSpeed = item.upload_speed_formatted || '0 B/s';
  const progressPct = Math.max(0, Math.min(100, Number(item.progress || 0)));
  const isPaused = item.state.toLowerCase().includes('pause') || item.state.toLowerCase().includes('stop');
  const resInfo = detectQueueResolution(item.name);

  return (
    <article className="ws-dl-row">
      <div className="ws-dl-row-top">
        <div className="ws-dl-row-main">
          <div className="ws-dl-row-tags">
            <span className={`ws-detail-badge${!isPaused && progressPct < 100 ? ' is-accent' : ''}`}>
              {item.state}
            </span>
            {resInfo.label ? <span className="ws-detail-badge">{resInfo.label}</span> : null}
            {item.category ? <span className="ws-detail-badge">{item.category}</span> : null}
            {item.size_formatted ? <span className="ws-detail-badge">{item.size_formatted}</span> : null}
            {item.streaming && progressPct < 100 ? <span className="ws-detail-badge is-ok">Streaming</span> : null}
          </div>
          <h3 className="ws-dl-row-title">{item.name}</h3>
          <p className="ws-dl-row-sub">
            {progressPct.toFixed(1)}% · DL {dlSpeed} · UL {ulSpeed}
            {item.eta_formatted ? ` · ETA ${item.eta_formatted}` : ''}
          </p>
        </div>

        <div className="ws-dl-row-right">
          <InfoTooltip
            content={
              progressPct >= 100
                ? 'Play'
                : 'Play the downloaded part; it downloads in order from now on'
            }
          >
            <button
              type="button"
              className="bp-pill bp-pill-ghost"
              disabled={isBusy}
              onClick={() => onWatch(item)}
            >
              <PlayIcon />
              <span>{progressPct >= 100 ? 'Watch' : 'Watch now'}</span>
            </button>
          </InfoTooltip>
          <RowActionMenu
            label={`More actions for ${item.name}`}
            items={[
              {
                label: previewOpen ? 'Hide 5s preview' : 'Preview 5s',
                disabled: isBusy || progressPct <= 0,
                onSelect: () => onTogglePreview(item),
              },
              {
                label: isPaused ? 'Resume' : 'Pause',
                disabled: isBusy,
                onSelect: () => onAction(item.hash, isPaused ? 'resume' : 'pause'),
              },
              {
                label: 'Delete',
                disabled: isBusy,
                danger: true,
                onSelect: () => onRequestDelete(item.hash),
              },
            ]}
          />
        </div>
      </div>

      {previewOpen && board ? (
        <StoryboardPanel
          item={item}
          board={board}
          activeSliceIdx={activeSliceIdx}
          hoveredSliceIdx={hoveredSliceIdx}
          previewPaused={previewPaused}
          onTogglePaused={onTogglePaused}
          onClose={() => onTogglePreview(item)}
          onWatch={() => onWatch(item)}
          onHoverSlice={onHoverSlice}
          onSelectSlice={onSelectSlice}
        />
      ) : null}

      <div className="ws-dl-progress" aria-label={`Progress ${progressPct.toFixed(1)}%`}>
        <div
          className="ws-dl-progress-fill"
          style={{
            width: `${progressPct}%`,
            background:
              progressPct >= 100
                ? 'var(--bp-ok)'
                : isPaused
                  ? 'var(--bp-muted)'
                  : 'var(--bp-accent)',
          }}
        />
      </div>
    </article>
  );
}
