import { useCallback, useEffect, useRef } from 'react';
import {
  muuviesApi,
  useGetPlaybackProgressQuery,
  useGetQueueQuery,
  useGetTelemetryQuery,
  useLazyGetMaintenanceStatusQuery,
} from '@/app/api';
import { useAppDispatch, useAppSelector } from '@/app/hooks';
import {
  ensureVaultExpiry,
  resetVaultState,
  setVaultState,
  syncVaultStatusThunk,
  tickVaultCountdown,
} from '@/app/vaultSlice';
import type { MaintenanceReport, WorkspaceTab } from '@/types/api';
import { POLL_INTERVAL_MS } from './shell';

interface UseTelemetryQueueOptions {
  initialVaultUnlocked: boolean;
  vaultTimeoutMinutes: number;
  activeTab: Exclude<WorkspaceTab, 'settings'>;
  onVaultLocked: () => void;
}

export function useTelemetryQueue({
  initialVaultUnlocked,
  vaultTimeoutMinutes,
  activeTab,
  onVaultLocked,
}: UseTelemetryQueueOptions) {
  const dispatch = useAppDispatch();
  const vaultUnlocked = useAppSelector((state) => state.vault.unlocked);
  const vaultExpiresIn = useAppSelector((state) => state.vault.expiresIn);

  const {
    data: telemetry = null,
    refetch: refetchTelemetry,
  } = useGetTelemetryQuery(undefined, {
    pollingInterval: POLL_INTERVAL_MS,
    skipPollingIfUnfocused: true,
  });

  const {
    data: queue = [],
    isLoading: queueLoading,
    refetch: refetchQueue,
  } = useGetQueueQuery(undefined, {
    pollingInterval: POLL_INTERVAL_MS,
    skipPollingIfUnfocused: true,
  });

  const { data: playbackItems = [] } = useGetPlaybackProgressQuery();

  const [
    triggerMaintenance,
    { data: maintenanceReport = null, isFetching: maintenanceLoading },
  ] = useLazyGetMaintenanceStatusQuery();

  // Initialize vault state from initial auth payload and sync status once on mount
  useEffect(() => {
    if (initialVaultUnlocked) {
      dispatch(setVaultState({ unlocked: true }));
    }
    const statusPromise = dispatch(syncVaultStatusThunk(undefined));
    return () => {
      statusPromise.abort();
    };
  }, [dispatch, initialVaultUnlocked]);

  // Keep vaultUnlocked in sync with telemetry responses
  useEffect(() => {
    if (telemetry && typeof telemetry.vault_unlocked === 'boolean') {
      dispatch(setVaultState({ unlocked: telemetry.vault_unlocked }));
    }
  }, [dispatch, telemetry]);

  const fetchTelemetryAndQueue = useCallback(() => {
    void refetchTelemetry();
    void refetchQueue();
  }, [refetchQueue, refetchTelemetry]);

  const fetchMaintenanceReport = useCallback(
    async (force = false) => {
      await triggerMaintenance(force, !force);
    },
    [triggerMaintenance],
  );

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
      dispatch(tickVaultCountdown());
    }, 1000);
    return () => window.clearInterval(timerId);
  }, [dispatch, vaultUnlocked, vaultExpiresIn > 0]);

  const handlePrefetchManifest = useCallback(
    (itemId: string) => {
      if (!itemId) return;
      dispatch(muuviesApi.util.prefetch('getStreamManifest', { itemId }, { ifOlderThan: 60 }));
    },
    [dispatch],
  );

  // Whenever the vault opens or closes, invalidate everything that depends on it.
  // On lock, adult rows/caches are scrubbed synchronously before refetching.
  const prevVaultRef = useRef(vaultUnlocked);
  useEffect(() => {
    const was = prevVaultRef.current;
    prevVaultRef.current = vaultUnlocked;
    if (was === vaultUnlocked) return;

    if (!vaultUnlocked) {
      onVaultLocked();
      dispatch(
        muuviesApi.util.updateQueryData('getPlaybackProgress', undefined, (draft) =>
          draft.filter((p) => !p.item_id.startsWith('whisparr:') && !p.item_id.startsWith('qb:')),
        ),
      );
      for (const arg of [false, true, undefined] as const) {
        dispatch(
          muuviesApi.util.updateQueryData(
            'getMaintenanceStatus',
            arg,
            () => undefined as unknown as MaintenanceReport,
          ),
        );
      }
    }
    dispatch(
      muuviesApi.util.invalidateTags([
        'Manifest',
        'Playback',
        'Maintenance',
        'Telemetry',
        'Queue',
        'Search',
      ]),
    );
  }, [dispatch, vaultUnlocked, onVaultLocked]);

  const handleVaultChanged = useCallback(async () => {
    await dispatch(syncVaultStatusThunk(undefined));
    fetchTelemetryAndQueue();
    if (vaultTimeoutMinutes > 0) {
      dispatch(ensureVaultExpiry(vaultTimeoutMinutes * 60));
    }
  }, [dispatch, fetchTelemetryAndQueue, vaultTimeoutMinutes]);

  const resetSessionState = useCallback(() => {
    dispatch(resetVaultState());
    dispatch(muuviesApi.util.resetApiState());
  }, [dispatch]);

  const safePlaybackItems = vaultUnlocked
    ? playbackItems
    : playbackItems.filter((p) => !p.item_id.startsWith('whisparr:') && !p.item_id.startsWith('qb:'));

  return {
    telemetry,
    queue,
    queueLoading,
    playbackItems: safePlaybackItems,
    maintenanceReport,
    maintenanceLoading,
    vaultUnlocked,
    vaultExpiresIn,
    fetchTelemetryAndQueue,
    fetchMaintenanceReport,
    handlePrefetchManifest,
    handleVaultChanged,
    resetSessionState,
  };
}
