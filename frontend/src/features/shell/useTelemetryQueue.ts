import { useCallback, useEffect, useRef } from 'react';
import {
  muuviesApi,
  useGetPlaybackProgressQuery,
  useGetQueueQuery,
  useGetTelemetryQuery,
  useLazyGetMaintenanceStatusQuery,
} from '@/app/api';
import { useAppDispatch, useAppSelector } from '@/app/hooks';
import { store } from '@/app/store';
import {
  ensureVaultExpiry,
  resetVaultState,
  setVaultState,
  syncVaultStatusThunk,
  tickVaultCountdown,
} from '@/app/vaultSlice';
import type { WorkspaceTab } from '@/types/api';
import { POLL_INTERVAL_MS } from './shell';

function isKnownNonAdultQb(itemId: string): boolean {
  if (!itemId.startsWith('qb:')) return false;
  const cached = muuviesApi.endpoints.getStreamManifest.select({ itemId })(store.getState())?.data;
  return cached?.is_adult === false;
}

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

  const { data: playbackItems = [], fulfilledTimeStamp: playbackFulfilledAt } =
    useGetPlaybackProgressQuery();

  const [
    triggerMaintenance,
    {
      data: maintenanceReport = null,
      isFetching: maintenanceLoading,
      fulfilledTimeStamp: maintenanceFulfilledAt,
    },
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
  const vaultLockedAtRef = useRef(0);
  const wasVaultUnlocked = prevVaultRef.current;

  useEffect(() => {
    const was = prevVaultRef.current;
    prevVaultRef.current = vaultUnlocked;
    if (was === vaultUnlocked) return;

    if (!vaultUnlocked) {
      vaultLockedAtRef.current = Date.now();
      onVaultLocked();
      dispatch(
        muuviesApi.util.updateQueryData('getPlaybackProgress', undefined, (draft) =>
          draft.filter(
            (p) =>
              !p.item_id.startsWith('whisparr:') &&
              (!p.item_id.startsWith('qb:') || isKnownNonAdultQb(p.item_id)),
          ),
        ),
      );
      for (const arg of [false, true, undefined] as const) {
        dispatch(
          muuviesApi.util.updateQueryData('getMaintenanceStatus', arg, (draft) => {
            draft.stalled_torrents = [];
            draft.arr_warnings = [];
            draft.indexer_issues = [];
            draft.duplicates = [];
            draft.heavy_files = [];
            draft.reclaimable_gb = 0;
            draft.seeding_locked_gb = 0;
            draft.issue_count = 0;
          }),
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

  const playbackIsFromUnlockedSession =
    !vaultUnlocked &&
    (wasVaultUnlocked ||
      (vaultLockedAtRef.current > 0 &&
        (!playbackFulfilledAt || playbackFulfilledAt < vaultLockedAtRef.current)));

  const safePlaybackItems = vaultUnlocked
    ? playbackItems
    : playbackIsFromUnlockedSession
      ? playbackItems.filter(
          (p) =>
            !p.item_id.startsWith('whisparr:') &&
            (!p.item_id.startsWith('qb:') || isKnownNonAdultQb(p.item_id)),
        )
      : playbackItems.filter((p) => !p.item_id.startsWith('whisparr:'));

  const maintenanceIsFromUnlockedSession =
    !vaultUnlocked &&
    (wasVaultUnlocked ||
      (vaultLockedAtRef.current > 0 &&
        (!maintenanceFulfilledAt || maintenanceFulfilledAt < vaultLockedAtRef.current)));

  const safeMaintenanceReport = maintenanceIsFromUnlockedSession ? null : maintenanceReport;

  return {
    telemetry,
    queue,
    queueLoading,
    playbackItems: safePlaybackItems,
    maintenanceReport: safeMaintenanceReport,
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
