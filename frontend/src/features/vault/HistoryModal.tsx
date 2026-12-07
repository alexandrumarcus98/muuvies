import { useEffect, useState } from 'react';
import { Modal } from '@/components/ui';
import { ApiError, apiFetch } from '@/lib/api';
import type { GrabHistoryItem } from '@/types/api';

interface HistoryModalProps {
  open: boolean;
  onClose: () => void;
}

export function HistoryModal({ open, onClose }: HistoryModalProps) {
  const [items, setItems] = useState<GrabHistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiFetch<GrabHistoryItem[]>('/api/grab/history')
      .then((res) => {
        if (!cancelled) setItems(res || []);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : 'Unable to load grab history.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  return (
    <Modal open={open} onClose={onClose} label="Grab History" panelClassName="bp-modal-wide">
      <div className="bp-row">
        <div>
          <p className="bp-kicker">Recent activity</p>
          <h2 style={{ margin: '0.2rem 0 0' }}>Grab history</h2>
        </div>
        <button type="button" className="bp-pill bp-pill-ghost" onClick={onClose}>
          Close
        </button>
      </div>

      {error ? (
        <div className="bp-alert" role="alert" style={{ marginTop: '1rem' }}>
          {error}
        </div>
      ) : null}

      {loading ? (
        <p className="bp-muted" style={{ marginTop: '1rem' }}>
          Loading grab history…
        </p>
      ) : items.length === 0 ? (
        <p className="bp-muted" style={{ marginTop: '1rem' }}>
          No grabs recorded yet.
        </p>
      ) : (
        <div className="bp-list" style={{ marginTop: '1rem' }}>
          {items.map((item, idx) => (
            <div
              key={item.id ?? `${item.title}-${idx}`}
              className="bp-row"
              style={{ paddingTop: '0.7rem', borderTop: '1px solid var(--bp-line)' }}
            >
              <div style={{ flex: '1 1 320px', minWidth: 0 }}>
                <p style={{ margin: 0, fontWeight: 600, wordBreak: 'break-word' }}>{item.title}</p>
                <p className="bp-muted" style={{ margin: '0.2rem 0 0', fontVariantNumeric: 'tabular-nums', fontSize: 13 }}>
                  {[item.category, item.indexer, item.target].filter(Boolean).join(' · ')}
                </p>
              </div>
              {item.created_at ? (
                <span className="bp-tag">{new Date(item.created_at).toLocaleString()}</span>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
