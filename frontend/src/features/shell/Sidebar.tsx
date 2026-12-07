import { type ReactNode, type RefObject } from 'react';
import type { PlaybackProgressItem, ThemeMode, WorkspaceTab } from '@/types/api';
import {
  BellIcon,
  ChevronDownIcon,
  DownloadIcon,
  MoonIcon,
  PlayCircleIcon,
  PulseIcon,
  SearchIcon,
  ShieldIcon,
  SidebarIcon,
  SunIcon,
} from '@/components/ui';
import { calcPlaybackPct, formatCountdown } from './shell';

interface SidebarProps {
  collapsed: boolean;
  activeTab: Exclude<WorkspaceTab, 'settings'>;
  isAdmin: boolean;
  vaultUnlocked: boolean;
  vaultExpiresIn: number;
  activityCount: number;
  activityDrawerOpen: boolean;
  activeDownloadsCount: number;
  downloadSpeedFormatted?: string;
  continueWatching: PlaybackProgressItem[];
  cwExpanded: boolean;
  username?: string | null;
  hostLabel: string;
  offlineCount: number;
  theme: ThemeMode;
  menuOpen: boolean;
  desktopMenuRef: RefObject<HTMLDivElement | null>;
  accountMenu: ReactNode;
  onToggleSidebar: () => void;
  onSelectTab: (tab: Exclude<WorkspaceTab, 'settings'>) => void;
  onOpenActivity: () => void;
  onOpenVault: () => void;
  onToggleCwExpanded: () => void;
  onPrefetchManifest: (itemId: string) => void;
  onOpenPlayer: (itemId: string, title: string) => void;
  onToggleMenu: () => void;
  onToggleTheme: () => void;
}

export function Sidebar({
  collapsed,
  activeTab,
  isAdmin,
  vaultUnlocked,
  vaultExpiresIn,
  activityCount,
  activityDrawerOpen,
  activeDownloadsCount,
  downloadSpeedFormatted,
  continueWatching,
  cwExpanded,
  username,
  hostLabel,
  offlineCount,
  theme,
  menuOpen,
  desktopMenuRef,
  accountMenu,
  onToggleSidebar,
  onSelectTab,
  onOpenActivity,
  onOpenVault,
  onToggleCwExpanded,
  onPrefetchManifest,
  onOpenPlayer,
  onToggleMenu,
  onToggleTheme,
}: SidebarProps) {
  return (
    <aside
      className={`ws-sidebar${collapsed ? ' is-collapsed' : ''}`}
      aria-label="Workspace navigation"
    >
      <div className="ws-sb-top">
        <div className="ws-sb-brand">
          <a
            href="/"
            className="bp-brand ws-sb-brand-link"
            onClick={(e) => {
              e.preventDefault();
              onSelectTab('search');
            }}
          >
            <span className="bp-brand-dot" aria-hidden="true" />
            <span>Muuvies</span>
          </a>
          <button
            type="button"
            className="bp-icon-btn ws-sb-collapse-btn"
            onClick={onToggleSidebar}
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            <SidebarIcon />
          </button>
        </div>

        <div className="ws-sb-activity">
          <button
            type="button"
            className="ws-sb-item ws-sb-item--activity"
            aria-expanded={activityDrawerOpen}
            onClick={onOpenActivity}
            title={collapsed ? 'Activity & audit log' : undefined}
          >
            <span className="ws-sb-item-main">
              <BellIcon />
              <span className="ws-sb-item-text">Activity</span>
            </span>
            {!collapsed && activityCount > 0 && (
              <span className="ws-sb-badge">{activityCount}</span>
            )}
          </button>

          {vaultUnlocked && (
            <button
              type="button"
              className="ws-sb-item is-vault"
              onClick={onOpenVault}
              title="Vault unlocked"
            >
              <span className="ws-sb-item-main">
                <ShieldIcon />
                <span className="ws-sb-item-text">
                  Vault {vaultExpiresIn > 0 ? formatCountdown(vaultExpiresIn) : 'open'}
                </span>
              </span>
            </button>
          )}
        </div>

        <nav className="ws-sb-nav" aria-label="Workspace">
          <p className="ws-sb-label">Main menu</p>

          <button
            type="button"
            className="ws-sb-item"
            aria-current={activeTab === 'search' ? 'page' : undefined}
            onClick={() => onSelectTab('search')}
            title={collapsed ? 'Search & Home' : undefined}
          >
            <span className="ws-sb-item-main">
              <SearchIcon />
              <span className="ws-sb-item-text">Search &amp; Home</span>
            </span>
          </button>

          {continueWatching.length > 0 && (
            <div className="ws-sb-group">
              <button
                type="button"
                className="ws-sb-item"
                aria-expanded={collapsed ? undefined : cwExpanded}
                aria-label={collapsed ? 'Continue Watching (open Search & Home)' : undefined}
                onClick={() => {
                  if (collapsed) {
                    onSelectTab('search');
                  } else {
                    onToggleCwExpanded();
                  }
                }}
                title={collapsed ? 'Continue Watching (Search & Home)' : undefined}
              >
                <span className="ws-sb-item-main">
                  <PlayCircleIcon />
                  <span className="ws-sb-item-text">Continue Watching</span>
                </span>
                <ChevronDownIcon className={`ws-sb-chevron${cwExpanded ? '' : ' is-collapsed'}`} />
              </button>

              {cwExpanded && (
                <div className="ws-sb-sublist">
                  {continueWatching.map((item) => {
                    const pct = calcPlaybackPct(item);
                    return (
                      <button
                        key={item.item_id}
                        type="button"
                        className="ws-sb-subitem"
                        onMouseEnter={() => onPrefetchManifest(item.item_id)}
                        onFocus={() => onPrefetchManifest(item.item_id)}
                        onClick={() => onOpenPlayer(item.item_id, item.title)}
                        title={`${item.title} · ${pct}%`}
                      >
                        <span className="ws-sb-subitem-title">{item.title}</span>
                        <span className="ws-sb-subitem-pct">{pct}%</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className="ws-sb-item"
            aria-current={activeTab === 'downloads' ? 'page' : undefined}
            onClick={() => onSelectTab('downloads')}
            title={collapsed ? 'Downloads' : undefined}
          >
            <span className="ws-sb-item-main">
              <DownloadIcon />
              <span className="ws-sb-item-text">Downloads</span>
            </span>
            {activeDownloadsCount > 0 ? (
              <span className="ws-sb-speed">
                {downloadSpeedFormatted || activeDownloadsCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            className="ws-sb-item"
            aria-current={activeTab === 'maintenance' ? 'page' : undefined}
            onClick={() => onSelectTab('maintenance')}
            title={collapsed ? 'Maintenance' : undefined}
          >
            <span className="ws-sb-item-main">
              <PulseIcon />
              <span className="ws-sb-item-text">Maintenance</span>
            </span>
          </button>

          {isAdmin && (
            <button
              type="button"
              className="ws-sb-item"
              aria-current={activeTab === 'admin' ? 'page' : undefined}
              onClick={() => onSelectTab('admin')}
              title={collapsed ? 'Admin' : undefined}
            >
              <span className="ws-sb-item-main">
                <ShieldIcon />
                <span className="ws-sb-item-text">Admin</span>
              </span>
            </button>
          )}
        </nav>
      </div>

      <div className="ws-sb-footer" ref={desktopMenuRef}>
        <button
          type="button"
          className="ws-sb-user-btn"
          aria-label="Account menu"
          aria-haspopup="true"
          aria-expanded={menuOpen}
          aria-controls="ws-account-actions-desktop"
          onClick={onToggleMenu}
        >
          <span className="ws-sb-avatar" aria-hidden="true">
            <span className={`ws-sb-health-dot${offlineCount > 0 ? ' is-warn' : ''}`} />
          </span>
          <span className="ws-sb-user-meta">
            <span className="ws-sb-username">{username || 'Member'}</span>
            <span className="ws-sb-host">{hostLabel}</span>
          </span>
        </button>

        <button
          type="button"
          className="bp-icon-btn ws-sb-theme-btn"
          onClick={onToggleTheme}
          aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
          title={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
        >
          {theme === 'light' ? <MoonIcon /> : <SunIcon />}
        </button>

        {accountMenu}
      </div>
    </aside>
  );
}
