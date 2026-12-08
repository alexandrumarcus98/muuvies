import { useEffect, useMemo, useRef, useState } from 'react';
import { BellIcon, CloseIcon, MoonIcon, SunIcon } from '@/components/ui';
import { apiFetch } from '@/lib/api';
import type { GrabHistoryItem, QueueTorrentItem, TelemetryResponse } from '@/types/api';

export type ActivityFilter = 'all' | 'snatches' | 'transfers' | 'system';

interface ActivityEvent {
  id: string;
  kind: Exclude<ActivityFilter, 'all'>;
  initials: string;
  accent?: boolean;
  actor: string;
  action: string;
  detail: string;
  meta: string;
  timestampMs: number;
}

export interface ActivityDrawerProps {
  open: boolean;
  onClose: () => void;
  username?: string | null;
  queue: QueueTorrentItem[];
  telemetry: TelemetryResponse | null;
  vaultUnlocked: boolean;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  lastSeenMs: number;
  onMarkAllRead: (seenAtMs: number) => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getInitials(name?: string | null, fallback = 'MV'): string {
  const clean = (name || '').trim();
  if (!clean) return fallback;
  const parts = clean.split(/[\s_.-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

function formatRelativeTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'now';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function parseIsoMs(raw?: string): number {
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

export default function ActivityDrawer({
  open,
  onClose,
  username,
  queue,
  telemetry,
  vaultUnlocked,
  theme,
  onToggleTheme,
  lastSeenMs,
  onMarkAllRead,
}: ActivityDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const eventTsRef = useRef<Map<string, { sig: string; ts: number }>>(new Map());

  const [filter, setFilter] = useState<ActivityFilter>('all');
  const [history, setHistory] = useState<GrabHistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Fetch grab history when drawer opens or vault lock state changes.
  // Clear cached history immediately when the vault locks so private items cannot linger.
  useEffect(() => {
    if (!vaultUnlocked) {
      setHistory([]);
    }
    if (!open) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    apiFetch<GrabHistoryItem[]>('/api/grab/history?limit=25', { signal: ctrl.signal })
      .then((rows) => {
        if (!ctrl.signal.aborted) {
          setHistory(Array.isArray(rows) ? rows : []);
        }
      })
      .catch((err) => {
        if ((err as Error)?.name === 'AbortError' || ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Unable to load activity log');
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [open, vaultUnlocked]);

  // Body scroll lock, focus save/restore, Escape & Tab focus trap.
  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const rafId = requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab' || !panelRef.current) return;
      const nodes = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter((el) => el.offsetParent !== null);
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !panelRef.current.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (
        document.activeElement === last ||
        !panelRef.current.contains(document.activeElement)
      ) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
      previousFocusRef.current?.focus?.();
    };
  }, [open]);

  const userInitials = getInitials(username, 'MV');
  const actorLabel = (username || 'member').trim() || 'member';

  const events = useMemo<ActivityEvent[]>(() => {
    const out: ActivityEvent[] = [];
    const now = Date.now();
    const seenIds = new Set<string>();

    const stableTs = (id: string, sig: string, fallbackTs = now): number => {
      seenIds.add(id);
      const prev = eventTsRef.current.get(id);
      if (prev && prev.sig === sig) return prev.ts;
      eventTsRef.current.set(id, { sig, ts: fallbackTs });
      return fallbackTs;
    };

    // Active qBittorrent transfers
    queue.forEach((item, idx) => {
      const pct = Math.round((item.progress ?? 0) * 100);
      const stateLabel = item.state || 'active';
      const id = `tx-${item.hash}`;
      const ts = stableTs(id, `${stateLabel}:${pct}`, now - idx);
      out.push({
        id,
        kind: 'transfers',
        initials: 'DL',
        accent: item.state?.toLowerCase().includes('error') || item.state?.toLowerCase().includes('stalled'),
        actor: 'qBittorrent',
        action: `${pct}% · ${stateLabel}`,
        detail: item.name,
        meta: `${item.category || 'transfer'}${item.size_formatted ? ` · ${item.size_formatted}` : ''}`,
        timestampMs: ts,
      });
    });

    // Grab history entries (shared records without an actor field use a neutral label)
    history.forEach((entry, idx) => {
      const isPrivate =
        entry.category?.toLowerCase().includes('adult') ||
        entry.target?.toLowerCase() === 'whisparr';
      if (!vaultUnlocked && isPrivate) return;
      const ts = parseIsoMs(entry.created_at);
      out.push({
        id: `snatch-${entry.id ?? idx}-${entry.title}`,
        kind: 'snatches',
        initials: 'SN',
        actor: 'Snatch',
        action: `via ${entry.indexer || 'indexer'}`,
        detail: entry.title,
        meta: `${formatRelativeTime(ts)} · ${entry.target || entry.category || 'Queue'}`,
        timestampMs: ts,
      });
    });

    // Service health & vault state
    const services = telemetry?.services ?? [];
    services.forEach((svc) => {
      const offline = !svc.connected;
      const id = `svc-${svc.name}`;
      const probeNote =
        svc.latency_ms != null
          ? `${svc.latency_ms} ms${svc.version ? ` · v${svc.version}` : ''}`
          : svc.status_code
            ? `HTTP ${svc.status_code}`
            : '';
      const ts = stableTs(
        id,
        `${svc.connected ? '1' : '0'}:${probeNote}`,
        offline ? now : now - 60_000,
      );
      out.push({
        id,
        kind: 'system',
        initials: offline ? '!' : 'OK',
        accent: offline,
        actor: svc.name,
        action: offline ? 'service unreachable' : 'service healthy',
        detail: probeNote || (offline ? 'Check service configuration' : 'Responding normally'),
        meta: `${offline ? 'offline' : 'online'} · Service probe`,
        timestampMs: ts,
      });
    });

    if (vaultUnlocked) {
      const id = 'sys-vault-open';
      const ts = stableTs(id, 'open', now);
      out.push({
        id,
        kind: 'system',
        initials: userInitials,
        accent: true,
        actor: actorLabel,
        action: 'vault session unlocked',
        detail: 'Private catalog access active for this session',
        meta: 'live · Vault',
        timestampMs: ts,
      });
    }

    for (const key of Array.from(eventTsRef.current.keys())) {
      if (!seenIds.has(key)) eventTsRef.current.delete(key);
    }

    return out.sort((a, b) => b.timestampMs - a.timestampMs);
  }, [queue, history, telemetry, vaultUnlocked, userInitials, actorLabel]);

  const filteredEvents = useMemo(() => {
    if (filter === 'all') return events;
    return events.filter((ev) => ev.kind === filter);
  }, [events, filter]);

  const unreadCount = useMemo(
    () => events.filter((ev) => ev.timestampMs > lastSeenMs).length,
    [events, lastSeenMs],
  );

  const handleExport = () => {
    const payload = JSON.stringify(filteredEvents, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `muuvies-activity-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  if (!open) return null;

  return (
    <div
      className="ws-drawer-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="ws-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ws-activity-title"
      >
        <div className="ws-drawer-head">
          <div className="ws-drawer-title-wrap">
            <span className="ws-drawer-icon" aria-hidden="true">
              <BellIcon />
            </span>
            <h2 id="ws-activity-title" className="ws-drawer-title">
              Activity &amp; Audit Log
            </h2>
            {unreadCount > 0 && (
              <span className="ws-drawer-badge">{unreadCount} new</span>
            )}
          </div>
          <div className="ws-drawer-head-actions">
            <button
              type="button"
              className="bp-icon-btn"
              onClick={onToggleTheme}
              aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
              title={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
            >
              {theme === 'light' ? <MoonIcon /> : <SunIcon />}
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="bp-icon-btn"
              onClick={onClose}
              aria-label="Close activity log"
              title="Close"
            >
              <CloseIcon />
            </button>
          </div>
        </div>

        <div className="ws-drawer-filters" role="tablist" aria-label="Filter activity">
          {(
            [
              ['all', 'All'],
              ['snatches', 'Snatches'],
              ['transfers', 'Transfers'],
              ['system', 'System'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={`ws-drawer-filter${filter === key ? ' is-active' : ''}`}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="ws-drawer-feed">
          {error && (
            <p className="bp-alert ws-drawer-error" role="alert">
              {error}
            </p>
          )}
          {loading && filteredEvents.length === 0 ? (
            <p className="ws-drawer-empty">Loading activity…</p>
          ) : filteredEvents.length === 0 && !error ? (
            <p className="ws-drawer-empty">No recent events in this view.</p>
          ) : (
            filteredEvents.map((ev) => {
              const isUnread = ev.timestampMs > lastSeenMs;
              return (
                <div
                  key={ev.id}
                  className={`ws-drawer-event${isUnread ? ' is-unread' : ''}`}
                >
                  <span
                    className={`ws-drawer-avatar${ev.accent ? ' is-accent' : ''}`}
                    aria-hidden="true"
                  >
                    {ev.initials}
                  </span>
                  <div className="ws-drawer-event-body">
                    <p className="ws-drawer-event-line">
                      <strong>{ev.actor}</strong> {ev.action}
                    </p>
                    <p className="ws-drawer-event-detail">{ev.detail}</p>
                    <p className="ws-drawer-event-meta">{ev.meta}</p>
                  </div>
                  {isUnread && <span className="ws-drawer-dot" aria-label="Unread" />}
                </div>
              );
            })
          )}
        </div>

        <div className="ws-drawer-footer">
          <button
            type="button"
            className="ws-drawer-mark"
            onClick={() => onMarkAllRead(Date.now())}
            disabled={unreadCount === 0}
          >
            Mark all read
          </button>
          <button
            type="button"
            className="bp-pill bp-pill-ghost"
            onClick={handleExport}
            disabled={filteredEvents.length === 0}
          >
            Export Log
          </button>
        </div>
      </div>
    </div>
  );
}
