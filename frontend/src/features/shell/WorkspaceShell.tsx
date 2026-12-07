import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api';
import type {
  AuthConfigResponse,
  AuthMeResponse,
  StreamManifestResponse,
  ThemeMode,
  WorkspaceTab,
} from '@/types/api';
import { DownloadsView } from '@/features/downloads';
import { IdleLibraryView, SearchView } from '@/features/search';
import { MaintenanceView } from '@/features/maintenance';
import { AdminView } from '@/features/admin';
import { TheaterModal } from '@/features/player';
import {
  HistoryModal,
  PasskeysModal,
  SettingsModal,
  VaultModal,
} from '@/features/vault';
import { LoadingBar } from '@/components/ui';
import { gsap, useGSAP, prefersReducedMotion } from '@/motion/gsap';
import '@/styles/motion.scss';
import '@/styles/workspace.scss';
import ActivityDrawer from './ActivityDrawer';
import { AccountMenu } from './AccountMenu';
import { MobileHeader, MobileNav } from './MobileNav';
import { Sidebar } from './Sidebar';
import {
  readActivitySeenMs,
  readInitialQuery,
  readSidebarCollapsed,
  saveActivitySeenMs,
  saveSidebarCollapsed,
} from './shell';
import { useTelemetryQueue } from './useTelemetryQueue';

interface WorkspaceShellProps {
  auth: AuthMeResponse;
  authConfig: AuthConfigResponse;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onLoggedOut: () => void;
}

export default function WorkspaceShell({
  auth,
  authConfig,
  theme,
  onToggleTheme,
  onLoggedOut,
}: WorkspaceShellProps) {
  const isAdmin = auth.role === 'admin';

  const [activeTab, setActiveTab] = useState<Exclude<WorkspaceTab, 'settings'>>('search');
  const [searchQuery, setSearchQuery] = useState<string>(readInitialQuery);
  const [searchRunKey, setSearchRunKey] = useState(0);

  const [theaterTarget, setTheaterTarget] = useState<{ itemId: string; title: string } | null>(null);
  const [vaultModalOpen, setVaultModalOpen] = useState(false);
  const [passkeysModalOpen, setPasskeysModalOpen] = useState(false);
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [activityDrawerOpen, setActivityDrawerOpen] = useState(false);
  const [activitySeenMs, setActivitySeenMs] = useState<number>(readActivitySeenMs);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const handleCloseActivityDrawer = useCallback(() => {
    setActivityDrawerOpen(false);
  }, []);

  const handleMarkActivityRead = useCallback((seenAtMs: number) => {
    setActivitySeenMs(seenAtMs);
    saveActivitySeenMs(seenAtMs);
  }, []);

  const handleVaultLocked = useCallback(
    (getCachedManifest: (itemId: string) => StreamManifestResponse | null) => {
      setTheaterTarget((target) => {
        if (!target) return target;
        const cached = getCachedManifest(target.itemId);
        const adultOrUnknown =
          target.itemId.startsWith('whisparr:') || (target.itemId.startsWith('qb:') && cached?.is_adult !== false);
        return adultOrUnknown ? null : target;
      });
      setHistoryModalOpen(false);
      setActivityDrawerOpen(false);
    },
    [],
  );

  const {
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
  } = useTelemetryQueue({
    initialVaultUnlocked: Boolean(auth.vault_unlocked),
    vaultTimeoutMinutes: authConfig.vault_timeout_minutes,
    activeTab,
    onVaultLocked: handleVaultLocked,
  });

  const handleOpenPlayer = useCallback(
    (itemId: string, title: string) => {
      handlePrefetchManifest(itemId);
      setTheaterTarget({ itemId, title });
    },
    [handlePrefetchManifest],
  );

  const handleRunSearch = useCallback((q: string) => {
    setSearchQuery(q);
    setSearchRunKey((k) => k + 1);
    setActiveTab('search');
  }, []);

  const handleLogout = useCallback(async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear local state regardless of network outcome
    } finally {
      resetSessionState();
      setTheaterTarget(null);
      setVaultModalOpen(false);
      setPasskeysModalOpen(false);
      setHistoryModalOpen(false);
      setSettingsModalOpen(false);
      setSearchQuery('');
      try {
        sessionStorage.removeItem('muuvies_pending_q');
      } catch {
        // ignore storage errors
      }
      setLoggingOut(false);
      onLoggedOut();
    }
  }, [loggingOut, onLoggedOut, resetSessionState]);

  const activeDownloadsCount = telemetry?.active_torrents_count ?? queue.length;
  const offlineServices = (telemetry?.services || []).filter((svc) => !svc.connected);
  const continueWatching = playbackItems.filter((p) => !p.completed).slice(0, 4);
  const hostLabel = telemetry?.seedbox_host || (typeof window !== 'undefined' ? window.location.hostname : 'Seedbox');

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readSidebarCollapsed);
  const [cwExpanded, setCwExpanded] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const desktopMenuRef = useRef<HTMLDivElement>(null);
  const mobileMenuRef = useRef<HTMLDivElement>(null);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      saveSidebarCollapsed(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!desktopMenuRef.current?.contains(target) && !mobileMenuRef.current?.contains(target)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [menuOpen]);

  // Short fade-and-rise when switching sections.
  const mainRef = useRef<HTMLElement>(null);
  useGSAP(
    () => {
      if (!mainRef.current || prefersReducedMotion()) return;
      gsap.fromTo(
        mainRef.current.children,
        { autoAlpha: 0, y: 16 },
        { autoAlpha: 1, y: 0, duration: 0.5, ease: 'expo.out', stagger: 0.06, clearProps: 'transform,opacity,visibility' },
      );
    },
    { dependencies: [activeTab], scope: mainRef },
  );

  const renderAccountMenu = (id: string, upward = false) => (
    <AccountMenu
      id={id}
      upward={upward}
      menuOpen={menuOpen}
      username={auth.username}
      email={auth.email}
      isAdmin={isAdmin}
      vaultUnlocked={vaultUnlocked}
      loggingOut={loggingOut}
      onCloseMenu={() => setMenuOpen(false)}
      onOpenVault={() => setVaultModalOpen(true)}
      onOpenHistory={() => setHistoryModalOpen(true)}
      onOpenPasskeys={() => setPasskeysModalOpen(true)}
      onOpenSettings={() => setSettingsModalOpen(true)}
      onLogout={() => void handleLogout()}
    />
  );

  return (
    <div className="bp-shell ws-layout">
      <Sidebar
        collapsed={sidebarCollapsed}
        activeTab={activeTab}
        isAdmin={isAdmin}
        vaultUnlocked={vaultUnlocked}
        vaultExpiresIn={vaultExpiresIn}
        activityCount={queue.length + offlineServices.length}
        activityDrawerOpen={activityDrawerOpen}
        activeDownloadsCount={activeDownloadsCount}
        downloadSpeedFormatted={telemetry?.download_speed_formatted}
        continueWatching={continueWatching}
        cwExpanded={cwExpanded}
        username={auth.username}
        hostLabel={hostLabel}
        offlineCount={offlineServices.length}
        theme={theme}
        menuOpen={menuOpen}
        desktopMenuRef={desktopMenuRef}
        accountMenu={renderAccountMenu('ws-account-actions-desktop', true)}
        onToggleSidebar={toggleSidebar}
        onSelectTab={setActiveTab}
        onOpenActivity={() => setActivityDrawerOpen(true)}
        onOpenVault={() => setVaultModalOpen(true)}
        onToggleCwExpanded={() => setCwExpanded((v) => !v)}
        onPrefetchManifest={handlePrefetchManifest}
        onOpenPlayer={handleOpenPlayer}
        onToggleMenu={() => setMenuOpen((v) => !v)}
        onToggleTheme={onToggleTheme}
      />

      <MobileHeader
        vaultUnlocked={vaultUnlocked}
        vaultExpiresIn={vaultExpiresIn}
        username={auth.username}
        email={auth.email}
        activityDrawerOpen={activityDrawerOpen}
        theme={theme}
        menuOpen={menuOpen}
        mobileMenuRef={mobileMenuRef}
        accountMenu={renderAccountMenu('ws-account-actions-mobile', false)}
        onSelectSearch={() => setActiveTab('search')}
        onOpenVault={() => setVaultModalOpen(true)}
        onOpenActivity={() => setActivityDrawerOpen(true)}
        onToggleTheme={onToggleTheme}
        onToggleMenu={() => setMenuOpen((v) => !v)}
      />

      {/* Main Workspace Column */}
      <div className="ws-main-col">
        <LoadingBar active={activeTab === 'maintenance' && maintenanceLoading} />

        <main ref={mainRef} className="ws-main">
          {activeTab === 'search' && (
            <div className="bp-list" style={{ gap: '16px' }}>
              <SearchView
                key={searchRunKey}
                vaultUnlocked={vaultUnlocked}
                initialQuery={searchQuery}
                onOpenPlayer={handleOpenPlayer}
                onPrefetchManifest={handlePrefetchManifest}
                onQueueChanged={() => void fetchTelemetryAndQueue()}
              />
              <IdleLibraryView
                vaultUnlocked={vaultUnlocked}
                playbackItems={playbackItems}
                onOpenPlayer={handleOpenPlayer}
                onPrefetchManifest={handlePrefetchManifest}
                onRunSearch={handleRunSearch}
              />
            </div>
          )}

          {activeTab === 'downloads' && (
            <DownloadsView
              queue={queue}
              loading={queueLoading}
              telemetry={telemetry}
              vaultUnlocked={vaultUnlocked}
              onRefresh={() => void fetchTelemetryAndQueue()}
              onOpenPlayer={handleOpenPlayer}
            />
          )}

          {activeTab === 'maintenance' && (
            <MaintenanceView
              report={maintenanceReport}
              loading={maintenanceLoading}
              telemetry={telemetry}
              onRefresh={(force) => void fetchMaintenanceReport(Boolean(force))}
              onQueueChanged={() => void fetchTelemetryAndQueue()}
            />
          )}

          {activeTab === 'admin' && isAdmin && (
            <AdminView
              currentUsername={auth.username}
              onOpenSettings={() => setSettingsModalOpen(true)}
            />
          )}
        </main>

        {/* Status line (dashboard .status-meta): seedbox facts, and services only when one is down. */}
        <footer className="ws-footer">
          <span>{telemetry?.seedbox_host || 'Seedbox'}</span>
          <span>DL {telemetry?.download_speed_formatted ?? '0 B/s'}</span>
          <span>UL {telemetry?.upload_speed_formatted ?? '0 B/s'}</span>
          <span>{telemetry?.free_disk_space_formatted ?? '—'} free</span>
          {telemetry?.services && telemetry.services.length > 0 && (
            offlineServices.length === 0 ? (
              <span>All services up</span>
            ) : (
              offlineServices.map((svc) => (
                <span key={svc.name} className="bp-accent" title={svc.detail || 'Offline'}>
                  {svc.name} offline
                </span>
              ))
            )
          )}
          {telemetry?.jellyfin_web_url && (
            <a href={telemetry.jellyfin_web_url} target="_blank" rel="noopener noreferrer" className="ws-footer-link">
              Jellyfin
            </a>
          )}
        </footer>
      </div>

      <MobileNav
        activeTab={activeTab}
        isAdmin={isAdmin}
        activeDownloadsCount={activeDownloadsCount}
        onSelectTab={setActiveTab}
      />

      {/* Modals */}
      <TheaterModal
        itemId={theaterTarget?.itemId ?? null}
        title={theaterTarget?.title ?? ''}
        prefetchedManifest={theaterTarget ? getCachedManifest(theaterTarget.itemId) : null}
        onClose={() => setTheaterTarget(null)}
        onProgressSaved={() => void fetchPlaybackProgress()}
      />

      <VaultModal
        open={vaultModalOpen}
        unlocked={vaultUnlocked}
        onClose={() => setVaultModalOpen(false)}
        onChanged={handleVaultChanged}
      />

      <PasskeysModal open={passkeysModalOpen} onClose={() => setPasskeysModalOpen(false)} />

      <HistoryModal open={historyModalOpen} onClose={() => setHistoryModalOpen(false)} />

      <ActivityDrawer
        open={activityDrawerOpen}
        onClose={handleCloseActivityDrawer}
        username={auth.username}
        queue={queue}
        telemetry={telemetry}
        vaultUnlocked={vaultUnlocked}
        theme={theme}
        onToggleTheme={onToggleTheme}
        lastSeenMs={activitySeenMs}
        onMarkAllRead={handleMarkActivityRead}
      />

      {isAdmin && (
        <SettingsModal
          open={settingsModalOpen}
          isAdmin={isAdmin}
          onClose={() => setSettingsModalOpen(false)}
          onSaved={() => void fetchTelemetryAndQueue()}
        />
      )}
    </div>
  );
}
