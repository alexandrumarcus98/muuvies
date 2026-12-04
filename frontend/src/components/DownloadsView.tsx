import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { prefersReducedMotion } from '@/motion/gsap';
import { useStaggerIn } from '@/motion/useStaggerIn';
import { ApiError, apiFetch } from '@/lib/api';
import { Modal } from './Modal';
import { CloseIcon, PauseIcon, PlayIcon, RefreshIcon, TrashIcon } from './Icons';
import type { QueueTorrentItem, StreamManifestResponse, TelemetryResponse } from '@/types/api';

interface DownloadsViewProps {
  queue: QueueTorrentItem[];
  loading: boolean;
  telemetry: TelemetryResponse | null;
  vaultUnlocked: boolean;
  onRefresh: () => void;
  onOpenPlayer: (itemId: string, title: string) => void;
}

type QueueTorrentDisplayItem = QueueTorrentItem & {
  download_speed_formatted?: string;
  upload_speed_formatted?: string;
};

type QueueAction = 'pause' | 'resume' | 'delete';
type ResolutionKey = 'all' | '2160p' | '1080p' | '720p' | '480p' | 'vr';

interface StoryboardFrame {
  url: string;
  timeSeconds: number;
  label: string;
}

interface StoryboardState {
  frames: Array<StoryboardFrame | null>;
  durationSeconds: number;
  loading: boolean;
  error: string | null;
  partial: boolean;
}

const DOWNLOADS_PAGE_SIZE = 10;
const STORYBOARD_SLICE_COUNT = 5;
const STORYBOARD_SLICE_MS = 1000;

const RESOLUTION_OPTIONS: Array<{ value: ResolutionKey; label: string }> = [
  { value: 'all', label: 'All resolutions' },
  { value: '2160p', label: '4K / 2160p' },
  { value: '1080p', label: '1080p' },
  { value: '720p', label: '720p' },
  { value: '480p', label: '480p / SD' },
  { value: 'vr', label: 'VR / 180°' },
];

function detectQueueResolution(name: string): { key: Exclude<ResolutionKey, 'all'> | null; label: string | null } {
  const norm = (name || '').toLowerCase().replace(/_/g, ' ');
  if (/\b(?:2160p|4k|uhd)\b/.test(norm)) return { key: '2160p', label: '4K UHD' };
  if (/\b(?:1080p|fhd)\b/.test(norm)) return { key: '1080p', label: '1080p' };
  if (/\b720p\b/.test(norm)) return { key: '720p', label: '720p' };
  if (/\b(?:480p|360p|sd|dvdrip|web-?sd)\b/.test(norm)) return { key: '480p', label: '480p' };
  if (/\b(?:vr|vr180|180x180|360x180|sbs|oculus|gearvr)\b/.test(norm)) return { key: 'vr', label: 'VR' };
  return { key: null, label: null };
}

function formatDurationLabel(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

function matchesQueueQuery(
  item: QueueTorrentItem,
  queryTokens: string[],
  resInfo: { key: Exclude<ResolutionKey, 'all'> | null; label: string | null },
): boolean {
  if (queryTokens.length === 0) return true;
  const haystackParts = [
    item.name || '',
    item.category || '',
    item.state || '',
    resInfo.label || '',
    resInfo.key || '',
  ];
  if (resInfo.key === '2160p') haystackParts.push('4k', 'uhd', '2160p');
  if (resInfo.key === '1080p') haystackParts.push('1080p', 'fhd');
  if (resInfo.key === '480p') haystackParts.push('480p', 'sd');
  const norm = haystackParts.join(' ').toLowerCase().replace(/_/g, ' ');
  return queryTokens.every((tok) => norm.includes(tok));
}

async function captureStoryboardFromVideoUrl(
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

export default function DownloadsView({
  queue,
  loading,
  telemetry,
  vaultUnlocked,
  onRefresh,
  onOpenPlayer,
}: DownloadsViewProps) {
  const [busyHash, setBusyHash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteHash, setConfirmDeleteHash] = useState<string | null>(null);
  const [deleteFiles, setDeleteFiles] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [resolutionFilter, setResolutionFilter] = useState<ResolutionKey>('all');
  const [page, setPage] = useState(1);

  const [activePreviewHash, setActivePreviewHash] = useState<string | null>(null);
  const [storyboards, setStoryboards] = useState<Record<string, StoryboardState>>({});
  const [activeSliceIdx, setActiveSliceIdx] = useState(0);
  const [hoveredSliceIdx, setHoveredSliceIdx] = useState<number | null>(null);
  const [previewPaused, setPreviewPaused] = useState(false);

  const previewAbortRef = useRef<AbortController | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const downloadingCount = useMemo(
    () =>
      queue.filter((q) => {
        const s = q.state.toLowerCase();
        if (s.includes('pause') || s.includes('stop')) return false;
        if (s.includes('up') || Number(q.progress || 0) >= 100) return false;
        return true;
      }).length,
    [queue],
  );
  const pausedCount = useMemo(
    () =>
      queue.filter((q) => {
        const s = q.state.toLowerCase();
        return s.includes('pause') || s.includes('stop');
      }).length,
    [queue],
  );
  const confirmDeleteItem = useMemo(
    () => (confirmDeleteHash ? queue.find((q) => q.hash === confirmDeleteHash) ?? null : null),
    [confirmDeleteHash, queue],
  );

  const filteredQueue = useMemo(() => {
    const tokens = searchQuery
      .trim()
      .toLowerCase()
      .replace(/_/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    return queue.filter((item) => {
      const resInfo = detectQueueResolution(item.name);
      if (resolutionFilter !== 'all' && resInfo.key !== resolutionFilter) {
        return false;
      }
      return matchesQueueQuery(item, tokens, resInfo);
    });
  }, [queue, searchQuery, resolutionFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredQueue.length / DOWNLOADS_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedQueue = useMemo(() => {
    const start = (safePage - 1) * DOWNLOADS_PAGE_SIZE;
    return filteredQueue.slice(start, start + DOWNLOADS_PAGE_SIZE);
  }, [filteredQueue, safePage]);

  // Keep page in valid range when filters shrink the list or items finish/delete.
  useEffect(() => {
    setPage(1);
  }, [searchQuery, resolutionFilter]);

  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  // New torrents or new pages rise into view; already shown rows stay still.
  const rootRef = useRef<HTMLElement | null>(null);
  useStaggerIn(rootRef, 'article', [pagedQueue]);

  // Security & hygiene: wipe cached preview storyboards when Vault locks, and abort on unmount.
  useEffect(() => {
    if (vaultUnlocked) return;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    setActivePreviewHash(null);
    setStoryboards({});
  }, [vaultUnlocked]);

  useEffect(() => {
    return () => {
      previewAbortRef.current?.abort();
    };
  }, []);

  // Auto-cycle 1s per cut (5 seconds total across the full movie) unless paused, hovering a slot, or reduced motion.
  useEffect(() => {
    if (!activePreviewHash || previewPaused || hoveredSliceIdx !== null || prefersReducedMotion()) {
      return;
    }
    const board = storyboards[activePreviewHash];
    if (!board) return;
    const readyCount = board.frames.filter(Boolean).length;
    if (readyCount <= 1) return;

    const timer = window.setInterval(() => {
      setActiveSliceIdx((prev) => {
        for (let step = 1; step <= STORYBOARD_SLICE_COUNT; step += 1) {
          const candidate = (prev + step) % STORYBOARD_SLICE_COUNT;
          if (board.frames[candidate]) {
            return candidate;
          }
        }
        return prev;
      });
    }, STORYBOARD_SLICE_MS);
    return () => window.clearInterval(timer);
  }, [activePreviewHash, previewPaused, hoveredSliceIdx, storyboards]);

  const togglePreview = useCallback(
    async (item: QueueTorrentItem) => {
      if (activePreviewHash === item.hash) {
        previewAbortRef.current?.abort();
        previewAbortRef.current = null;
        setActivePreviewHash(null);
        return;
      }

      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;

      setActivePreviewHash(item.hash);
      setActiveSliceIdx(0);
      setHoveredSliceIdx(null);
      setPreviewPaused(false);

      const existing = storyboards[item.hash];
      const existingReady = existing ? existing.frames.filter(Boolean).length : 0;
      const itemProgress = Number(item.progress || 0);
      // Reuse already-captured full-movie preview unless the movie was partial before and finished since.
      if (existing && !existing.error && existingReady === STORYBOARD_SLICE_COUNT && (!existing.partial || itemProgress < 100)) {
        return;
      }

      const isPartial = itemProgress < 100;
      setStoryboards((prev) => ({
        ...prev,
        [item.hash]: {
          frames: Array(STORYBOARD_SLICE_COUNT).fill(null),
          durationSeconds: 0,
          loading: true,
          error: null,
          partial: isPartial,
        },
      }));

      try {
        const manifest = await apiFetch<StreamManifestResponse>(
          `/api/stream/${encodeURIComponent(`qb:${item.hash}`)}/manifest`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (!manifest.direct_url) {
          throw new Error('Direct video stream is not ready for preview yet.');
        }

        const rawPct = manifest.downloading
          ? Number(manifest.playable_progress ?? manifest.download_progress ?? itemProgress)
          : 100;
        const downloadablePct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
        if (manifest.downloading && downloadablePct < 1) {
          throw new Error('Wait until at least 1% has downloaded before previewing.');
        }
        const maxRatio = downloadablePct >= 95 ? 1 : downloadablePct / 100;

        await captureStoryboardFromVideoUrl(
          manifest.direct_url,
          maxRatio,
          controller.signal,
          (durationSeconds) => {
            if (controller.signal.aborted) return;
            setStoryboards((prev) => {
              const cur = prev[item.hash];
              if (!cur) return prev;
              return { ...prev, [item.hash]: { ...cur, durationSeconds } };
            });
          },
          (idx, frame) => {
            if (controller.signal.aborted) return;
            setStoryboards((prev) => {
              const cur = prev[item.hash];
              if (!cur) return prev;
              const nextFrames = [...cur.frames];
              nextFrames[idx] = frame;
              return { ...prev, [item.hash]: { ...cur, frames: nextFrames } };
            });
          },
        );

        if (!controller.signal.aborted) {
          setStoryboards((prev) => {
            const cur = prev[item.hash];
            if (!cur) return prev;
            const captured = cur.frames.filter(Boolean).length;
            return {
              ...prev,
              [item.hash]: {
                ...cur,
                loading: false,
                error: captured === 0 ? 'No decodable video frames returned for preview.' : null,
              },
            };
          });
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        const msg =
          err instanceof ApiError || err instanceof Error
            ? err.message
            : 'Could not generate 5-second preview.';
        setStoryboards((prev) => {
          const cur = prev[item.hash];
          return {
            ...prev,
            [item.hash]: {
              frames: cur?.frames ?? Array(STORYBOARD_SLICE_COUNT).fill(null),
              durationSeconds: cur?.durationSeconds ?? 0,
              loading: false,
              error: msg,
              partial: isPartial,
            },
          };
        });
      }
    },
    [activePreviewHash, storyboards],
  );

  // Finished: just play. Still downloading: switch that torrent to sequential
  // download first, so the start of the file arrives next.
  async function watch(item: QueueTorrentItem) {
    const itemId = `qb:${item.hash}`;
    if (Number(item.progress || 0) >= 100 || item.streaming) {
      onOpenPlayer(itemId, item.name);
      return;
    }
    setBusyHash(item.hash);
    setError(null);
    try {
      await apiFetch(`/api/stream/qb/${encodeURIComponent(item.hash)}/stream-mode`, { method: 'POST' });
      onOpenPlayer(itemId, item.name);
      onRefresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not start streaming this torrent.');
    } finally {
      setBusyHash(null);
    }
  }

  async function runAction(hash: string, action: QueueAction, shouldDeleteFiles = false) {
    setBusyHash(hash);
    setError(null);
    try {
      await apiFetch('/api/queue/action', {
        method: 'POST',
        body: JSON.stringify({
          hashes: [hash],
          action,
          delete_files: action === 'delete' ? shouldDeleteFiles : false,
        }),
      });
      if (action === 'delete') {
        setConfirmDeleteHash(null);
        setDeleteFiles(false);
      }
      onRefresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Queue action failed.');
    } finally {
      setBusyHash(null);
    }
  }

  return (
    <section ref={rootRef} className="bp-container" aria-label="Downloads Queue">
      <header className="ws-page-head">
        <div>
          <nav className="ws-breadcrumb" aria-label="Breadcrumb">
            <span>Muuvies</span>
            <span aria-hidden="true">/</span>
            <span>Downloads</span>
          </nav>
          <h1 className="ws-page-heading">Active Transfer Queue</h1>
        </div>
        <div className="bp-nav-actions">
          <span className="ws-live-pill">
            <span className="ws-live-dot" aria-hidden="true" />
            <span>Live Telemetry: ON</span>
          </span>
          {telemetry?.jellyfin_web_url ? (
            <a
              href={telemetry.jellyfin_web_url}
              target="_blank"
              rel="noreferrer"
              className="bp-pill bp-pill-ghost"
            >
              Open Jellyfin
            </a>
          ) : null}
          <button type="button" className="bp-pill bp-pill-solid" onClick={onRefresh} disabled={loading}>
            <RefreshIcon />
            <span>{loading ? 'Refreshing…' : 'Refresh'}</span>
          </button>
        </div>
      </header>

      <div className="ws-kpi-grid" aria-label="Transfer telemetry summary">
        <article className="ws-kpi-card">
          <p className="ws-kpi-label">Download rate</p>
          <p className="ws-kpi-val">{telemetry?.download_speed_formatted || '0 B/s'}</p>
          <p className="ws-kpi-sub">Active ingress</p>
        </article>
        <article className="ws-kpi-card">
          <p className="ws-kpi-label">Upload rate</p>
          <p className="ws-kpi-val">{telemetry?.upload_speed_formatted || '0 B/s'}</p>
          <p className="ws-kpi-sub">Seeding egress</p>
        </article>
        <article className="ws-kpi-card">
          <p className="ws-kpi-label">Active torrents</p>
          <p className="ws-kpi-val">
            {downloadingCount} / {telemetry?.active_torrents_count ?? queue.length}
          </p>
          <p className="ws-kpi-sub">{pausedCount} paused</p>
        </article>
        <article className="ws-kpi-card">
          <p className="ws-kpi-label">Pool free space</p>
          <p className="ws-kpi-val">{telemetry?.free_disk_space_formatted || '—'}</p>
          <p className="ws-kpi-sub">{telemetry?.seedbox_host || 'Seedbox storage'}</p>
        </article>
      </div>

      {error ? (
        <div className="bp-alert" role="alert" style={{ marginBottom: 16 }}>
          {error}
        </div>
      ) : null}

      <div className="bp-card ws-dl-card">
        <div className="ws-dl-head">
          <div>
            <h2 className="bp-section-title">Transfer queue</h2>
            <p className="bp-panel-note" style={{ margin: '2px 0 0' }}>
              {telemetry?.seedbox_host
                ? `qBittorrent stream via ${telemetry.seedbox_host}`
                : 'Real-time qBittorrent transfer queue'}
            </p>
          </div>
          <div className="ws-dl-badges">
            <span className={`ws-dl-pill${downloadingCount > 0 ? ' is-active' : ''}`}>
              {downloadingCount} Downloading
            </span>
            <span className="ws-dl-pill">{pausedCount} Paused</span>
          </div>
        </div>

        <div className="ws-dl-toolbar">
          <div className="ws-search-field">
            <label htmlFor="downloads-search-input" className="sr-only">
              Search downloads by name or resolution
            </label>
            <input
              id="downloads-search-input"
              ref={searchInputRef}
              type="search"
              className="bp-search-input"
              placeholder="Filter by name or resolution…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery ? (
              <button
                type="button"
                className="ws-search-clear ws-dl-clear"
                aria-label="Clear download filter"
                onClick={() => {
                  setSearchQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <CloseIcon />
              </button>
            ) : null}
          </div>

          <div className="ws-search-select-wrap">
            <select
              className="ws-select"
              aria-label="Filter downloads by resolution"
              value={resolutionFilter}
              onChange={(e) => setResolutionFilter(e.target.value as ResolutionKey)}
            >
              {RESOLUTION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {queue.length > 0 ? (
          <div className="ws-dl-meta-bar">
            <span>
              Showing {filteredQueue.length === 0 ? 0 : (safePage - 1) * DOWNLOADS_PAGE_SIZE + 1}–
              {Math.min(safePage * DOWNLOADS_PAGE_SIZE, filteredQueue.length)} of {filteredQueue.length}
              {filteredQueue.length !== queue.length ? ` matching (${queue.length} total)` : ' torrents'}
            </span>
            {(searchQuery || resolutionFilter !== 'all') ? (
              <button
                type="button"
                className="bp-pill bp-pill-ghost"
                onClick={() => {
                  setSearchQuery('');
                  setResolutionFilter('all');
                }}
              >
                Reset filters
              </button>
            ) : null}
          </div>
        ) : null}

        {loading && queue.length === 0 ? (
          <p className="bp-muted" style={{ padding: '16px 0', margin: 0 }}>
            Loading download queue…
          </p>
        ) : null}

        {!loading && queue.length === 0 ? (
          <p className="bp-muted" style={{ padding: '16px 0', margin: 0 }}>
            The download queue is empty.
          </p>
        ) : null}

        {queue.length > 0 && filteredQueue.length === 0 ? (
          <p className="bp-muted" style={{ padding: '16px 0', margin: 0 }}>
            No downloads match your current name or resolution filter.
          </p>
        ) : null}

        <div className="ws-dl-list">
          {pagedQueue.map((rawItem) => {
            const item = rawItem as QueueTorrentDisplayItem;
            const isBusy = busyHash === item.hash;
            const dlSpeed = item.dlspeed_formatted ?? item.download_speed_formatted ?? '0 B/s';
            const ulSpeed = item.upspeed_formatted ?? item.upload_speed_formatted ?? '0 B/s';
            const progressPct = Math.max(0, Math.min(100, Number(item.progress || 0)));
            const isPaused = item.state.toLowerCase().includes('pause') || item.state.toLowerCase().includes('stop');
            const resInfo = detectQueueResolution(item.name);
            const previewOpen = activePreviewHash === item.hash;
            const board = storyboards[item.hash];
            const shownIdx = hoveredSliceIdx ?? activeSliceIdx;
            const activeFrame =
              board?.frames[shownIdx] ?? board?.frames.find((frame): frame is StoryboardFrame => Boolean(frame)) ?? null;

            return (
              <article key={item.hash} className="ws-dl-row">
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
                      {typeof item.ratio === 'number' ? ` · Ratio ${item.ratio.toFixed(2)}` : ''}
                    </p>
                  </div>

                  <div className="ws-dl-row-right">
                    <button
                      type="button"
                      className="bp-pill bp-pill-ghost"
                      disabled={isBusy || progressPct <= 0}
                      onClick={() => void togglePreview(item)}
                      title={
                        progressPct <= 0
                          ? 'Preview unlocks as soon as the torrent downloads initial video chunks'
                          : 'Generate a 5-second storyboard preview across the full movie'
                      }
                    >
                      {previewOpen ? 'Hide 5s' : 'Preview 5s'}
                    </button>
                    <button
                      type="button"
                      className="bp-pill bp-pill-ghost"
                      disabled={isBusy}
                      onClick={() => void watch(item)}
                      title={progressPct >= 100 ? 'Play' : 'Play the downloaded part; it downloads in order from now on'}
                    >
                      <PlayIcon />
                      <span>{progressPct >= 100 ? 'Watch' : 'Watch now'}</span>
                    </button>
                    {isPaused ? (
                      <button
                        type="button"
                        className="bp-pill bp-pill-ghost"
                        disabled={isBusy}
                        onClick={() => runAction(item.hash, 'resume')}
                      >
                        <PlayIcon />
                        <span>Resume</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="bp-pill bp-pill-ghost"
                        disabled={isBusy}
                        onClick={() => runAction(item.hash, 'pause')}
                      >
                        <PauseIcon />
                        <span>Pause</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="bp-pill bp-pill-ghost"
                      disabled={isBusy}
                      aria-label={`Delete ${item.name}`}
                      onClick={() => {
                        setConfirmDeleteHash(item.hash);
                        setDeleteFiles(false);
                      }}
                    >
                      <TrashIcon />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>

                {previewOpen && board ? (
                  <div className="ws-dl-preview">
                    <div className="bp-row" style={{ marginBottom: '0.55rem' }}>
                      <span className="bp-kicker">
                        5s storyboard · 1s/cut
                        {board.durationSeconds > 0 ? ` · Length ${formatDurationLabel(board.durationSeconds)}` : ''}
                        {board.partial ? ' · Working download' : ''}
                      </span>
                      <div className="bp-nav-actions">
                        {board.frames.filter(Boolean).length > 1 ? (
                          <button
                            type="button"
                            className="bp-pill bp-pill-ghost"
                            onClick={() => setPreviewPaused((p) => !p)}
                          >
                            {previewPaused ? 'Play 5s' : 'Pause'}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="bp-pill bp-pill-ghost"
                          onClick={() => void togglePreview(item)}
                        >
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
                        <button
                          type="button"
                          className="ws-dl-stage"
                          onClick={() => void watch(item)}
                          title="Open full player"
                        >
                          <img
                            src={activeFrame.url}
                            alt={`${item.name} preview at ${activeFrame.label}`}
                          />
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
                          onMouseLeave={() => setHoveredSliceIdx(null)}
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
                                    setHoveredSliceIdx(idx);
                                    setActiveSliceIdx(idx);
                                  }
                                }}
                                onClick={() => {
                                  if (frame) {
                                    setActiveSliceIdx(idx);
                                  }
                                }}
                                aria-label={frame ? `Jump to preview cut ${idx + 1} at ${frame.label}` : `Loading cut ${idx + 1}`}
                              >
                                <span className="ws-dl-scrub-thumb">
                                  {frame ? <img src={frame.url} alt="" /> : null}
                                </span>
                                <span className="ws-dl-scrub-time">
                                  {frame ? frame.label : `${idx + 1}s`}
                                </span>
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
                ) : null}

                <div
                  className="ws-dl-progress"
                  aria-label={`Progress ${progressPct.toFixed(1)}%`}
                >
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
          })}
        </div>

        {totalPages > 1 ? (
          <div className="ws-dl-pager">
            <button
              type="button"
              className="bp-pill bp-pill-ghost"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </button>
            <span>
              {safePage} of {totalPages}
            </span>
            <button
              type="button"
              className="bp-pill bp-pill-ghost"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              Next
            </button>
          </div>
        ) : null}
      </div>

      <Modal
        open={Boolean(confirmDeleteItem)}
        onClose={() => {
          setConfirmDeleteHash(null);
          setDeleteFiles(false);
        }}
        label="Confirm torrent deletion"
      >
        {confirmDeleteItem && (
          <div className="ws-detail-modal">
            <div className="ws-detail-head">
              <div style={{ minWidth: 0 }}>
                <h2 className="ws-detail-title">Remove transfer from queue?</h2>
                <p className="ws-detail-raw">
                  {confirmDeleteItem.size_formatted ? `${confirmDeleteItem.size_formatted} · ` : ''}
                  {confirmDeleteItem.state}
                </p>
              </div>
              <button
                type="button"
                className="bp-icon-btn"
                aria-label="Close confirmation"
                onClick={() => {
                  setConfirmDeleteHash(null);
                  setDeleteFiles(false);
                }}
              >
                <CloseIcon />
              </button>
            </div>

            <div className="ws-confirm-box">{confirmDeleteItem.name}</div>

            {error ? (
              <div className="bp-alert" role="alert">
                {error}
              </div>
            ) : null}

            <label className="ws-confirm-check">
              <input
                type="checkbox"
                checked={deleteFiles}
                onChange={(e) => setDeleteFiles(e.target.checked)}
              />
              <span>Also delete downloaded files from disk</span>
            </label>

            <div className="ws-detail-footer">
              <div className="ws-detail-footer-actions">
                <button
                  type="button"
                  className="bp-pill bp-pill-ghost"
                  disabled={busyHash === confirmDeleteItem.hash}
                  onClick={() => {
                    setConfirmDeleteHash(null);
                    setDeleteFiles(false);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="bp-pill bp-pill-accent"
                  disabled={busyHash === confirmDeleteItem.hash}
                  onClick={() => void runAction(confirmDeleteItem.hash, 'delete', deleteFiles)}
                >
                  {busyHash === confirmDeleteItem.hash
                    ? 'Removing…'
                    : deleteFiles
                      ? 'Delete with files'
                      : 'Remove torrent'}
                </button>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
