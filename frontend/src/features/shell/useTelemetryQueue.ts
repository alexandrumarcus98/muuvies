import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import type {
  MaintenanceReport,
  PlaybackProgressItem,
  QueueTorrentItem,
  StreamManifestResponse,
  TelemetryResponse,
  VaultStatusResponse,
  WorkspaceTab,
} from '@/types/api';
import { MANIFEST_CACHE_TTL_MS, POLL_INTERVAL_MS } from './shell';

interface ManifestCacheEntry {
  data: StreamManifestResponse;
  fetchedAt: number;
}

interface UseTelemetryQueueOptions {
  initialVaultUnlocked: boolean;
  vaultTimeoutMinutes: number;
  activeTab: Exclude<WorkspaceTab, 'settings'>;
  onVaultLocked: (getCachedManifest: (itemId: string) => StreamManifestResponse | null) => void;
}

export function useTelemetryQueue({
  initialVaultUnlocked,
  vaultTimeoutMinutes,
  activeTab,
  onVaultLocked,
}: UseTelemetryQueueOptions) {
  const [telemetry, setTelemetry] = useState<TelemetryResponse | null>(null);
  const [queue, setQueue] = useState<QueueTorrentItem[]>([]);
  const [queueLoading, setQueueLoading] = useState(true);
  const [playbackItems, setPlaybackItems] = useState<PlaybackProgressItem[]>([]);

  const [maintenanceReport, setMaintenanceReport] = useState<MaintenanceReport | null>(null);
  const [maintenanceLoading, setMaintenanceLoading] = useState(false);

  const [vaultUnlocked, setVaultUnlocked] = useState<boolean>(initialVaultUnlocked);
  const [vaultExpiresIn, setVaultExpiresIn] = useState<number>(0);

  const manifestCacheRef = useRef<Map<string, ManifestCacheEntry>>(new Map());
  const manifestInFlightRef = useRef<Map<string, Promise<StreamManifestResponse | null>>>(new Map());
  const vaultGenRef = useRef(0);
  const playbackAbortRef = useRef<AbortController | null>(null);

  const fetchTelemetryAndQueue = useCallback(async (signal?: AbortSignal) => {
    const [telRes, queueRes] = await Promise.allSettled([
      apiFetch<TelemetryResponse>('/api/telemetry', { signal }),
      apiFetch<QueueTorrentItem[]>('/api/queue', { signal }),
    ]);

    if (signal?.aborted) return;

    if (telRes.status === 'fulfilled') {
      setTelemetry(telRes.value);
      setVaultUnlocked(Boolean(telRes.value.vault_unlocked));
    }
    if (queueRes.status === 'fulfilled') {
      setQueue(Array.isArray(queueRes.value) ? queueRes.value : []);
    }
    setQueueLoading(false);
  }, []);

  const fetchPlaybackProgress = useCallback(async (signal?: AbortSignal) => {
    const reqGen = vaultGenRef.current;
    playbackAbortRef.current?.abort();
    const localController = new AbortController();
    playbackAbortRef.current = localController;
    const onParentAbort = () => localController.abort();
    if (signal) {
      if (signal.aborted) {
        localController.abort();
        return;
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    try {
      const res = await apiFetch<PlaybackProgressItem[] | { items?: PlaybackProgressItem[] }>(
        '/api/playback/progress',
        { signal: localController.signal },
      );
      if (localController.signal.aborted || reqGen !== vaultGenRef.current) return;
      const list = Array.isArray(res) ? res : res.items || [];
      setPlaybackItems(list);
    } catch {
      // ignore playback fetch errors
    } finally {
      if (signal) signal.removeEventListener('abort', onParentAbort);
      if (playbackAbortRef.current === localController) {
        playbackAbortRef.current = null;
      }
    }
  }, []);

  const fetchMaintenanceReport = useCallback(async (force = false) => {
    setMaintenanceLoading(true);
    try {
      // The backend parameter is `refresh`; `force` was ignored and served the 120 s cache.
      const path = force ? '/api/maintenance/status?refresh=true' : '/api/maintenance/status';
      const report = await apiFetch<MaintenanceReport>(path);
      setMaintenanceReport(report);
    } catch {
      // ignore maintenance errors
    } finally {
      setMaintenanceLoading(false);
    }
  }, []);

  const syncVaultStatus = useCallback(async (signal?: AbortSignal) => {
    try {
      const status = await apiFetch<VaultStatusResponse>('/api/vault/status', { signal });
      if (signal?.aborted) return;
      setVaultUnlocked(Boolean(status.unlocked));
      setVaultExpiresIn(status.unlocked ? Math.max(0, status.expires_in_seconds || 0) : 0);
    } catch {
      // 404 is expected when user is not vault-eligible (stealth mode)
    }
  }, []);

  // Poll /api/telemetry and /api/queue when document.hidden === false
  useEffect(() => {
    const controller = new AbortController();

    if (!document.hidden) {
      void fetchTelemetryAndQueue(controller.signal);
    }
    void fetchPlaybackProgress(controller.signal);
    void syncVaultStatus(controller.signal);

    const intervalId = window.setInterval(() => {
      if (document.hidden === false) {
        void fetchTelemetryAndQueue(controller.signal);
      }
    }, POLL_INTERVAL_MS);

    const onVisibilityChange = () => {
      if (document.hidden === false) {
        void fetchTelemetryAndQueue(controller.signal);
        void syncVaultStatus(controller.signal);
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      controller.abort();
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [fetchTelemetryAndQueue, fetchPlaybackProgress, syncVaultStatus]);

  // Fetch maintenance report when switching to maintenance tab if not loaded yet
  useEffect(() => {
    if (activeTab === 'maintenance' && !maintenanceReport && !maintenanceLoading) {
      void fetchMaintenanceReport(false);
    }
  }, [activeTab, maintenanceReport, maintenanceLoading, fetchMaintenanceReport]);

  // Vault countdown timer
  useEffect(() => {
    if (!vaultUnlocked || vaultExpiresIn <= 0) return;

    const timerId = window.setInterval(() => {
      setVaultExpiresIn((prev) => {
        if (prev <= 1) {
          setVaultUnlocked(false);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => window.clearInterval(timerId);
  }, [vaultUnlocked, vaultExpiresIn > 0]);

  const getCachedManifest = useCallback((itemId: string): StreamManifestResponse | null => {
    const entry = manifestCacheRef.current.get(itemId);
    if (!entry) return null;
    if (Date.now() - entry.fetchedAt > MANIFEST_CACHE_TTL_MS) {
      manifestCacheRef.current.delete(itemId);
      return null;
    }
    return entry.data;
  }, []);

  const handlePrefetchManifest = useCallback(
    (itemId: string) => {
      if (!itemId || getCachedManifest(itemId)) return;
      if (manifestInFlightRef.current.has(itemId)) return;

      const req = apiFetch<StreamManifestResponse>(
        `/api/stream/${encodeURIComponent(itemId)}/manifest`,
      )
        .then((manifest) => {
          manifestCacheRef.current.set(itemId, {
            data: manifest,
            fetchedAt: Date.now(),
          });
          return manifest;
        })
        .catch(() => null)
        .finally(() => {
          manifestInFlightRef.current.delete(itemId);
        });

      manifestInFlightRef.current.set(itemId, req);
    },
    [getCachedManifest],
  );

  // Whenever the vault opens or closes, everything that depends on it is
  // dropped and fetched again. On lock, adult rows disappear at once instead
  // of lingering until the next poll.
  const prevVaultRef = useRef(vaultUnlocked);
  useEffect(() => {
    const was = prevVaultRef.current;
    prevVaultRef.current = vaultUnlocked;
    if (was === vaultUnlocked) return;
    vaultGenRef.current += 1;
    playbackAbortRef.current?.abort();
    if (!vaultUnlocked) {
      onVaultLocked(getCachedManifest);
      setPlaybackItems((items) =>
        items.filter((p) => !p.item_id.startsWith('whisparr:') && !p.item_id.startsWith('qb:')),
      );
    }
    manifestCacheRef.current.clear();
    setMaintenanceReport(null);
    void fetchPlaybackProgress();
    void fetchTelemetryAndQueue();
  }, [vaultUnlocked, getCachedManifest, fetchPlaybackProgress, fetchTelemetryAndQueue, onVaultLocked]);

  const handleVaultChanged = useCallback(() => {
    void syncVaultStatus();
    void fetchTelemetryAndQueue();
    if (vaultTimeoutMinutes > 0) {
      setVaultExpiresIn((prev) => (prev > 0 ? prev : vaultTimeoutMinutes * 60));
    }
  }, [vaultTimeoutMinutes, fetchTelemetryAndQueue, syncVaultStatus]);

  const resetSessionState = useCallback(() => {
    vaultGenRef.current += 1;
    playbackAbortRef.current?.abort();
    manifestCacheRef.current.clear();
    manifestInFlightRef.current.clear();
    setTelemetry(null);
    setQueue([]);
    setPlaybackItems([]);
    setMaintenanceReport(null);
    setVaultUnlocked(false);
    setVaultExpiresIn(0);
  }, []);

  return {
    telemetry,
    queue,
    queueLoading,
    playbackItems,
    maintenanceReport,
    maintenanceLoading,
    vaultUnlocked,
    vaultExpiresIn,
    fetchTelemetryAndQueue,
    fetchPlaybackProgress,
    fetchMaintenanceReport,
    getCachedManifest,
    handlePrefetchManifest,
    handleVaultChanged,
    resetSessionState,
  };
}
