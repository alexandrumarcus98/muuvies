import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import '../styles/tokens.css';
import { useBackdropDismiss, useDialogEnter } from './Modal';
import { LoadingBar } from './LoadingBar';
import { CloseIcon, DensityIcon, FiltersIcon, MoreIcon, SearchIcon } from './Icons';
import type {
  AiRankingInfo,
  PreviewImageItem,
  PreviewResponse,
  SearchResponse,
  SearchResultItem,
  SuggestionItem,
} from '../types/api';

export interface SearchViewProps {
  vaultUnlocked: boolean;
  initialQuery?: string;
  onOpenPlayer: (itemId: string, title: string) => void;
  onPrefetchManifest: (itemId: string) => void;
  onQueueChanged: () => void;
}

type CategoryKey = 'all' | 'movies' | 'tv' | 'adult';
type FormatKey = 'all' | '2160p' | '1080p' | '720p' | '480p' | 'mp4' | 'hevc' | 'vr';
type SortKey = 'smart' | 'seeders' | 'size_desc' | 'size_asc' | 'newest';

const CATEGORIES: Array<{ key: CategoryKey; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'movies', label: 'Movies' },
  { key: 'tv', label: 'TV' },
  { key: 'adult', label: 'Adult' },
];

const FORMAT_OPTIONS: Array<{ key: FormatKey; label: string; adultOnly?: boolean }> = [
  { key: 'all', label: 'Any format' },
  { key: '2160p', label: '4K' },
  { key: '1080p', label: '1080p' },
  { key: '720p', label: '720p' },
  { key: '480p', label: '480p' },
  { key: 'mp4', label: 'MP4' },
  { key: 'hevc', label: 'HEVC' },
  { key: 'vr', label: 'VR', adultOnly: true },
];

const SORT_OPTIONS: Array<{ key: SortKey; label: string }> = [
  { key: 'smart', label: 'Smart rank' },
  { key: 'seeders', label: 'Most seeders' },
  { key: 'size_desc', label: 'Largest' },
  { key: 'size_asc', label: 'Smallest' },
  { key: 'newest', label: 'Newest' },
];

const PAGE_SIZE = 20;

// One muted line of release facts: resolution, type, indexer, then quality badges
// with the resolution duplicates ("4K UHD" next to "2160p") dropped.
function normRes(v: string): string {
  const t = v.trim().toLowerCase();
  if (/2160|\b4k\b|\buhd\b/.test(t)) return '2160p';
  if (/1080|full hd|\bfhd\b/.test(t)) return '1080p';
  if (/720/.test(t)) return '720p';
  if (/480|\bsd\b/.test(t)) return '480p';
  return t;
}
// Split a scene name into the bit you recognise (title, year, episode) and the
// technical tail (resolution, source, codec, group), so the name reads first.
const TECH_TOKEN =
  /^(2160p|1080p|720p|576p|480p|4k|uhd|hdr|hdr10\+?|dv|remux|bluray|blu-ray|bdrip|brrip|web|web-?dl|webrip|hdtv|dvdrip|remastered|complete|extended|unrated|directors|docu|proper|repack|internal|imax|x26[45]|h\.?26[45]|hevc|avc|amzn|nf|dsnp|hmax|max|atvp|hulu|pcok|soundtrack|flac|10bit|ddp?\d?|dts|truehd|atmos|aac)$/i;
const ANCHOR_TOKEN = /^((19|20)\d{2}|s\d{1,2}(e\d{1,3})*|e\d{1,3})$/i;
function splitReleaseTitle(title: string): [string, string] {
  const parts = title.split(/([._ ]+)/); // keep separators so the text is unchanged
  const words = parts.map((p, i) => (i % 2 === 0 ? p : ''));
  const anchor = words.findIndex((w) => ANCHOR_TOKEN.test(w));
  const from = anchor >= 0 ? anchor + 2 : 2; // parts alternate word, separator
  for (let i = from; i < parts.length; i += 2) {
    if (TECH_TOKEN.test(parts[i])) {
      return [parts.slice(0, i - 1).join(''), parts.slice(i - 1).join('')];
    }
  }
  return [title, ''];
}

// Seed health for the little bar under the seed count: log scale, 100+ seeds is full.
function seedHealth(seeders?: number): { pct: number; weak: boolean } {
  const s = typeof seeders === 'number' && seeders > 0 ? seeders : 0;
  return { pct: Math.min(100, Math.round((Math.log10(s + 1) / 2) * 100)), weak: s < 5 };
}

function releaseFacts(item: SearchResultItem): string {
  const norm = normRes;
  const res = item.res ? norm(item.res) : '';
  const seen = new Set<string>(res ? [res] : []);
  const parts: string[] = [];
  if (item.res) parts.push(item.res.replace(/^4K\s+/i, ''));
  if (item.category) parts.push(item.category);
  if (item.indexer) parts.push(item.indexer);
  for (const badge of item.badges || []) {
    // The API sends {label, color}; rendering the object itself crashed the list (React #31).
    const label = typeof badge === 'string' ? badge : badge?.label;
    if (!label) continue;
    const key = norm(label);
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(label);
  }
  return parts.join(' · ');
}

function isAdultCategory(cat?: string | null): boolean {
  // Prowlarr names include "XXX/HD", "XXX/Other" etc., not just "XXX".
  const c = (cat || '').trim().toLowerCase();
  return c.includes('adult') || c.includes('xxx');
}

function resolveArrTarget(cat?: string | null): 'sonarr' | 'whisparr' | 'radarr' {
  const c = (cat || '').trim().toLowerCase();
  if (c === 'tv' || c === 'shows' || c === 'series') return 'sonarr';
  if (c === 'adult' || c === 'xxx') return 'whisparr';
  return 'radarr';
}

function isEditableElement(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export default function SearchView({
  vaultUnlocked,
  initialQuery = '',
  onOpenPlayer,
  onPrefetchManifest,
  onQueueChanged,
}: SearchViewProps) {
  const [query, setQuery] = useState(initialQuery);
  const [category, setCategory] = useState<CategoryKey>('all');
  const [formatFilter, setFormatFilter] = useState<FormatKey>('all');
  const [sortBy, setSortBy] = useState<SortKey>('smart');
  const [deep, setDeep] = useState(false);

  const [suggestions, setSuggestions] = useState<SuggestionItem[]>([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [activeSuggestIdx, setActiveSuggestIdx] = useState(-1);

  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(0);
  const [totalFound, setTotalFound] = useState(0);
  const [hasSearched, setHasSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [aiRanking, setAiRanking] = useState<AiRankingInfo | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  const [grabbingMap, setGrabbingMap] = useState<Record<string, boolean>>({});
  const [grabbedMap, setGrabbedMap] = useState<Record<string, boolean>>({});
  const [grabNotice, setGrabNotice] = useState<string | null>(null);

  // Inline Adult Preview state keyed by result guid
  const [previewsByGuid, setPreviewsByGuid] = useState<Record<string, PreviewImageItem[]>>({});
  const [previewLoading, setPreviewLoading] = useState<Record<string, boolean>>({});
  const [previewErrors, setPreviewErrors] = useState<Record<string, string>>({});
  const [expandedPreviewGuid, setExpandedPreviewGuid] = useState<string | null>(null);

  // Floating hover preview popover state
  const [hoverPreview, setHoverPreview] = useState<{
    guid: string;
    title: string;
    x: number;
    y: number;
  } | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);

  // Lightbox state
  const [lightbox, setLightbox] = useState<{
    guid: string;
    title: string;
    images: PreviewImageItem[];
    index: number;
  } | null>(null);
  const [lightboxZoom, setLightboxZoom] = useState<number>(1);
  const ZOOM_LEVELS = [1, 1.5, 2, 3] as const;

  const inputRef = useRef<HTMLInputElement | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const suggestAbortRef = useRef<AbortController | null>(null);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const previewAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const latestResultsRef = useRef<SearchResultItem[]>([]);
  latestResultsRef.current = results;
  const lightboxBackdropRef = useRef<HTMLDivElement | null>(null);
  const lightboxPanelRef = useRef<HTMLDivElement | null>(null);
  const closeLightbox = useCallback(() => setLightbox(null), []);
  const lightboxDismiss = useBackdropDismiss(closeLightbox);
  useDialogEnter(lightboxBackdropRef, lightboxPanelRef, Boolean(lightbox && vaultUnlocked));

  // No entrance motion on results: the console shows data as soon as it lands.
  const searchRootRef = useRef<HTMLElement | null>(null);
  const resultsRef = useRef<HTMLDivElement | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [compact, setCompact] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('muuvies.compactRows') === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem('muuvies.compactRows', compact ? '1' : '0');
    } catch {
      /* private mode: the toggle still works for this session */
    }
  }, [compact]);

  // The grab toast clears itself; errors stay until dismissed.
  useEffect(() => {
    if (!grabNotice || /fail|error/i.test(grabNotice)) return;
    const t = window.setTimeout(() => setGrabNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [grabNotice]);

  // Close an open row "more" menu on outside click or Escape.
  useEffect(() => {
    const closeAll = (except?: Node | null) => {
      searchRootRef.current?.querySelectorAll<HTMLDetailsElement>('details.ws-more[open]').forEach((d) => {
        if (!except || !d.contains(except)) d.open = false;
      });
    };
    const onPointer = (e: PointerEvent) => closeAll(e.target as Node);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeAll();
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  const lastInitialQueryRef = useRef<string>('');

  const runSearch = useCallback(
    async (
      qText: string,
      cat: CategoryKey,
      deepFlag: boolean,
      targetPage = 1,
      fmt: FormatKey = formatFilter,
      sort: SortKey = sortBy,
    ) => {
      const trimmed = qText.trim();
      if (!trimmed) return;

      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;

      setSuggestOpen(false);
      setActiveSuggestIdx(-1);
      setHoverPreview(null);
      setSearching(true);
      setSearchError(null);
      setAiRanking(null);
      setAiError(null);
      setGrabNotice(null);

      try {
        const res = await apiFetch<SearchResponse>('/api/search', {
          method: 'POST',
          signal: controller.signal,
          body: JSON.stringify({
            query: trimmed,
            category: cat,
            format_filter: fmt,
            sort_by: sort,
            deep: deepFlag,
            page: targetPage,
            page_size: PAGE_SIZE,
          }),
        });
        if (controller.signal.aborted) return;

        const filtered = vaultUnlocked
          ? res.results || []
          : (res.results || []).filter((r) => !isAdultCategory(r.category) && !r.preview_token);

        setResults(filtered);
        setPage(res.page || targetPage);
        setTotalPages(res.total_pages || 1);
        setTotalFound(vaultUnlocked ? res.total_found ?? filtered.length : filtered.length);
        setAiRanking(res.ai_ranking ?? null);
        setHasSearched(true);
      } catch (err) {
        if (controller.signal.aborted) return;
        setSearchError(err instanceof Error ? err.message : 'Search failed.');
      } finally {
        if (!controller.signal.aborted) {
          setSearching(false);
        }
      }
    },
    [vaultUnlocked, formatFilter, sortBy],
  );

  // Run search automatically when initialQuery prop updates to a new non-empty value
  useEffect(() => {
    const trimmed = initialQuery.trim();
    if (trimmed && trimmed !== lastInitialQueryRef.current) {
      lastInitialQueryRef.current = trimmed;
      setQuery(trimmed);
      void runSearch(trimmed, category, deep, 1);
    }
  }, [initialQuery, category, deep, runSearch]);

  // Security: when vaultUnlocked transitions to false, immediately abort preview fetches,
  // clear all preview images/lightbox state, and clear/filter out adult search results.
  useEffect(() => {
    if (vaultUnlocked) return;

    previewAbortMapRef.current.forEach((ctrl) => ctrl.abort());
    previewAbortMapRef.current.clear();

    setPreviewsByGuid({});
    setPreviewLoading({});
    setPreviewErrors({});
    setExpandedPreviewGuid(null);
    setHoverPreview(null);
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
    setLightbox(null);

    // Library suggestions carry no category, so drop them all and let the next
    // keystroke fetch a locked list.
    setSuggestions([]);
    if (formatFilter === 'vr') {
      setFormatFilter('all');
    }
    if (category === 'adult') {
      // The Adult tab only exists while the vault is open (stealth), so fall back to All.
      setCategory('all');
      setResults([]);
      setTotalFound(0);
      setTotalPages(0);
      setAiRanking(null);
    } else {
      const current = latestResultsRef.current;
      const kept = current.filter((r) => !r.is_adult && !isAdultCategory(r.category) && !r.preview_token);
      if (kept.length !== current.length) {
        setResults(kept);
        setTotalFound((t) => Math.max(0, t - (current.length - kept.length)));
      }
    }
  }, [vaultUnlocked, category, formatFilter]);

  // Global `/` shortcut to focus search bar when not in an input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !isEditableElement(e.target)) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Suggestions fetch with AbortController for q.length >= 2
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      suggestAbortRef.current?.abort();
      setSuggestions([]);
      setActiveSuggestIdx(-1);
      return;
    }

    const timer = window.setTimeout(() => {
      suggestAbortRef.current?.abort();
      const controller = new AbortController();
      suggestAbortRef.current = controller;

      apiFetch<SuggestionItem[] | { suggestions?: SuggestionItem[] }>(
        `/api/suggest?q=${encodeURIComponent(trimmed)}`,
        { signal: controller.signal },
      )
        .then((data) => {
          if (controller.signal.aborted) return;
          const items = Array.isArray(data) ? data : data.suggestions || [];
          const safeItems = vaultUnlocked
            ? items
            : items.filter((s) => !isAdultCategory(s.category));
          setSuggestions(safeItems);
          setActiveSuggestIdx(-1);
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSuggestions([]);
          }
        });
    }, 150);

    return () => {
      window.clearTimeout(timer);
      suggestAbortRef.current?.abort();
    };
  }, [query, vaultUnlocked]);

  // 180ms prefetch when navigating suggestions via arrow keys
  useEffect(() => {
    if (!suggestOpen || activeSuggestIdx < 0 || activeSuggestIdx >= suggestions.length) {
      return;
    }
    const target = suggestions[activeSuggestIdx];
    if (!target?.title) return;

    const timer = window.setTimeout(() => {
      prefetchAbortRef.current?.abort();
      const controller = new AbortController();
      prefetchAbortRef.current = controller;

      apiFetch<SearchResponse>('/api/search', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'X-Prefetch': '1' },
        body: JSON.stringify({
          query: target.title,
          category,
          format_filter: formatFilter,
          sort_by: sortBy,
          deep,
          limit: 60,
        }),
      }).catch(() => {});
    }, 180);

    return () => {
      window.clearTimeout(timer);
      prefetchAbortRef.current?.abort();
    };
  }, [activeSuggestIdx, suggestOpen, suggestions, category, formatFilter, sortBy, deep]);

  // Cleanup all aborts and hover timers on unmount
  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
      suggestAbortRef.current?.abort();
      prefetchAbortRef.current?.abort();
      previewAbortMapRef.current.forEach((ctrl) => ctrl.abort());
      previewAbortMapRef.current.clear();
      if (hoverOpenTimerRef.current !== null) window.clearTimeout(hoverOpenTimerRef.current);
      if (hoverCloseTimerRef.current !== null) window.clearTimeout(hoverCloseTimerRef.current);
    };
  }, []);

  const fetchPreviewForItem = useCallback(
    async (item: SearchResultItem) => {
      if (!vaultUnlocked || !item.preview_token) return;
      if (previewsByGuid[item.guid]?.length || previewLoading[item.guid]) return;

      previewAbortMapRef.current.get(item.guid)?.abort();
      const controller = new AbortController();
      previewAbortMapRef.current.set(item.guid, controller);

      setPreviewLoading((prev) => ({ ...prev, [item.guid]: true }));
      setPreviewErrors((prev) => {
        const next = { ...prev };
        delete next[item.guid];
        return next;
      });

      try {
        const res = await apiFetch<PreviewResponse>(
          `/api/vault/x/preview/${encodeURIComponent(item.preview_token)}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setPreviewsByGuid((prev) => ({ ...prev, [item.guid]: res.images || [] }));
      } catch (err) {
        if (controller.signal.aborted) return;
        const msg =
          err instanceof ApiError && err.status === 429
            ? 'Preview rate limit reached (429). Please wait a moment and try again.'
            : err instanceof Error
              ? err.message
              : 'Failed to load preview.';
        setPreviewErrors((prev) => ({ ...prev, [item.guid]: msg }));
      } finally {
        if (!controller.signal.aborted) {
          setPreviewLoading((prev) => ({ ...prev, [item.guid]: false }));
        }
      }
    },
    [vaultUnlocked, previewsByGuid, previewLoading],
  );

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const scheduleHoverPreview = useCallback(
    (item: SearchResultItem, anchorEl: HTMLElement) => {
      if (!vaultUnlocked || !item.preview_token) return;
      clearHoverTimers();
      const rect = anchorEl.getBoundingClientRect();
      const cardWidth = 340;
      const cardHeight = 290;
      const x = Math.max(12, Math.min(rect.left + 24, window.innerWidth - cardWidth - 16));
      const preferBelow = rect.bottom + cardHeight + 16 <= window.innerHeight;
      const y = preferBelow
        ? rect.bottom + 8
        : Math.max(12, rect.top - cardHeight - 8);
      const delay = previewsByGuid[item.guid]?.length ? 120 : 320;
      hoverOpenTimerRef.current = window.setTimeout(() => {
        setHoverPreview({ guid: item.guid, title: item.title, x, y });
        void fetchPreviewForItem(item);
      }, delay);
    },
    [vaultUnlocked, clearHoverTimers, previewsByGuid, fetchPreviewForItem],
  );

  const scheduleHoverClose = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
    }
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHoverPreview(null);
    }, 160);
  }, []);

  const handleLoadPreview = useCallback(
    async (item: SearchResultItem) => {
      if (!vaultUnlocked || !item.preview_token) return;
      clearHoverTimers();
      setHoverPreview(null);

      if (expandedPreviewGuid === item.guid && previewsByGuid[item.guid]) {
        setExpandedPreviewGuid(null);
        return;
      }

      setExpandedPreviewGuid(item.guid);
      await fetchPreviewForItem(item);
    },
    [vaultUnlocked, expandedPreviewGuid, previewsByGuid, clearHoverTimers, fetchPreviewForItem],
  );

  // Dismiss hover preview on scroll or Escape
  useEffect(() => {
    if (!hoverPreview) return;
    const onScroll = () => setHoverPreview(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHoverPreview(null);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('keydown', onKey);
    };
  }, [hoverPreview]);

  // Lightbox keyboard navigation
  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setLightbox(null);
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setLightboxZoom((z) => ZOOM_LEVELS.find((lvl) => lvl > z) ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1]);
      } else if (e.key === '-') {
        e.preventDefault();
        setLightboxZoom((z) => [...ZOOM_LEVELS].reverse().find((lvl) => lvl < z) ?? 1);
      } else if (e.key === '0') {
        e.preventDefault();
        setLightboxZoom(1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setLightbox((prev) =>
          prev
            ? {
                ...prev,
                index: (prev.index - 1 + prev.images.length) % prev.images.length,
              }
            : null,
        );
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setLightbox((prev) =>
          prev
            ? {
                ...prev,
                index: (prev.index + 1) % prev.images.length,
              }
            : null,
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightbox]);

  useEffect(() => {
    setLightboxZoom(1);
  }, [lightbox?.guid, lightbox?.index]);

  const handleRecommendOne = async () => {
    if (category.toLowerCase() === 'adult' || results.length === 0 || aiLoading) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const res = await apiFetch<AiRankingInfo>('/api/search/ai-pick', {
        method: 'POST',
        body: JSON.stringify({
          query: query.trim(),
          category,
          format_filter: formatFilter,
          candidates: results.slice(0, 15),
        }),
      });
      setAiRanking(res);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI recommendation failed.');
    } finally {
      setAiLoading(false);
    }
  };

  // `stream`: grab in sequential mode and open the player straight away.
  const handleQuickGrab = async (item: SearchResultItem, stream = false) => {
    setGrabbingMap((prev) => ({ ...prev, [item.guid]: true }));
    setGrabNotice(null);
    try {
      const res = await apiFetch<{ info_hash?: string | null }>('/api/grab/quick', {
        method: 'POST',
        body: JSON.stringify({
          guid: item.guid,
          title: item.title,
          download_url: item.download_url,
          magnet_url: item.magnet_url,
          info_hash: item.info_hash,
          category: item.category || category,
          indexer: item.indexer,
          stream,
        }),
      });
      setGrabbedMap((prev) => ({ ...prev, [item.guid]: true }));
      onQueueChanged();
      if (stream && res.info_hash) {
        setGrabNotice(`Streaming "${item.title}". It downloads in order, so playback can start in a moment.`);
        onOpenPlayer(`qb:${res.info_hash.toLowerCase()}`, item.title);
      } else if (stream) {
        setGrabNotice(`Queued "${item.title}" in streaming mode. Open it from Downloads once it starts.`);
      } else {
        setGrabNotice(`Queued "${item.title}" via Quick Grab.`);
      }
    } catch (err) {
      setGrabNotice(err instanceof Error ? err.message : 'Quick Grab failed.');
    } finally {
      setGrabbingMap((prev) => ({ ...prev, [item.guid]: false }));
    }
  };

  const handleArrGrab = async (item: SearchResultItem) => {
    const target = resolveArrTarget(item.category || category);
    setGrabbingMap((prev) => ({ ...prev, [item.guid]: true }));
    setGrabNotice(null);
    try {
      await apiFetch('/api/grab/arr', {
        method: 'POST',
        body: JSON.stringify({
          guid: item.guid,
          title: item.title,
          download_url: item.download_url,
          magnet_url: item.magnet_url,
          info_hash: item.info_hash,
          category: item.category || category,
          indexer: item.indexer,
          target,
        }),
      });
      setGrabbedMap((prev) => ({ ...prev, [item.guid]: true }));
      setGrabNotice(`Sent "${item.title}" to ${target}.`);
      onQueueChanged();
    } catch (err) {
      setGrabNotice(err instanceof Error ? err.message : 'Arr Grab failed.');
    } finally {
      setGrabbingMap((prev) => ({ ...prev, [item.guid]: false }));
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!suggestOpen || suggestions.length === 0) {
      if (e.key === 'ArrowDown' && suggestions.length > 0) {
        setSuggestOpen(true);
        setActiveSuggestIdx(0);
        e.preventDefault();
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveSuggestIdx((prev) => (prev + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveSuggestIdx((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    } else if (e.key === 'Escape') {
      setSuggestOpen(false);
      setActiveSuggestIdx(-1);
    } else if (e.key === 'Enter' && activeSuggestIdx >= 0) {
      e.preventDefault();
      const chosen = suggestions[activeSuggestIdx];
      if (chosen) {
        setQuery(chosen.title);
        setSuggestOpen(false);
        void runSearch(chosen.title, category, deep, 1);
      }
    }
  };

  const recommendDisabled = useMemo(
    () => category.toLowerCase() === 'adult' || results.length === 0 || aiLoading,
    [category, results.length, aiLoading],
  );

  return (
    <section ref={searchRootRef} className="bp-container" aria-label="Search">
      <LoadingBar active={searching} />
      <div className="bp-card ws-search-panel">
        <form
          className="ws-search-bar"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(query, category, deep, 1, formatFilter, sortBy);
          }}
        >
          <div className={`ws-searchbox${filtersOpen ? ' filters-open' : ''}`}>
            <SearchIcon className="ws-searchbox-icon" />
            <label htmlFor="muuvies-search-input" className="sr-only">
              Search media
            </label>
            <input
              id="muuvies-search-input"
              ref={inputRef}
              type="search"
              className="ws-searchbox-input"
              placeholder={
                category === 'adult' && vaultUnlocked
                  ? 'Performer, studio, title…'
                  : 'Movies, shows, releases…'
              }
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSuggestOpen(true);
              }}
              onFocus={() => {
                if (suggestions.length > 0) setSuggestOpen(true);
              }}
              onBlur={() => {
                window.setTimeout(() => setSuggestOpen(false), 140);
              }}
              onKeyDown={handleInputKeyDown}
              aria-autocomplete="list"
              aria-expanded={suggestOpen && suggestions.length > 0}
              aria-controls="muuvies-suggest-list"
            />
            {query ? (
              <button
                type="button"
                className="ws-searchbox-btn"
                aria-label="Clear search query"
                onClick={() => {
                  searchAbortRef.current?.abort();
                  setSearching(false);
                  setQuery('');
                  setSuggestions([]);
                  setSuggestOpen(false);
                  inputRef.current?.focus();
                }}
              >
                <CloseIcon />
              </button>
            ) : (
              <kbd className="ws-search-kbd" aria-hidden="true">/</kbd>
            )}

            <button
              type="button"
              className="ws-searchbox-btn ws-filters-toggle"
              aria-label="Filters"
              aria-expanded={filtersOpen}
              aria-controls="muuvies-search-filters"
              onClick={() => setFiltersOpen((v) => !v)}
            >
              <FiltersIcon />
            </button>

            <div id="muuvies-search-filters" className="ws-searchbox-tools">
              <label htmlFor="muuvies-format-select" className="sr-only">
                Format or resolution
              </label>
              <select
                id="muuvies-format-select"
                className="ws-inline-select"
                value={formatFilter}
                onChange={(e) => {
                  const nextFmt = e.target.value as FormatKey;
                  setFormatFilter(nextFmt);
                  if (query.trim()) {
                    void runSearch(query, category, deep, 1, nextFmt, sortBy);
                  }
                }}
              >
                {FORMAT_OPTIONS.filter((opt) => !opt.adultOnly || (vaultUnlocked && category === 'adult')).map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <label htmlFor="muuvies-sort-select" className="sr-only">
                Sort results
              </label>
              <select
                id="muuvies-sort-select"
                className="ws-inline-select"
                value={sortBy}
                onChange={(e) => {
                  const nextSort = e.target.value as SortKey;
                  setSortBy(nextSort);
                  if (query.trim()) {
                    void runSearch(query, category, deep, 1, formatFilter, nextSort);
                  }
                }}
              >
                {SORT_OPTIONS.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <label className="ws-inline-check" title="Query every indexer, slower">
                <input type="checkbox" checked={deep} onChange={(e) => setDeep(e.target.checked)} />
                Deep
              </label>
            </div>
          </div>

          <button
            type="submit"
            className="bp-pill bp-pill-solid ws-search-submit"
            disabled={searching || !query.trim()}
          >
            {searching ? 'Searching…' : 'Search'}
          </button>

          {suggestOpen && suggestions.length > 0 && (
            <ul id="muuvies-suggest-list" className="ws-suggest-list" role="listbox">
              {suggestions.map((s, idx) => {
                const active = idx === activeSuggestIdx;
                return (
                  <li
                    key={`${s.title}-${idx}`}
                    role="option"
                    aria-selected={active}
                    className={`ws-suggest-item ${active ? 'is-active' : ''}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setQuery(s.title);
                      setSuggestOpen(false);
                      void runSearch(s.title, category, deep, 1, formatFilter, sortBy);
                    }}
                    onMouseEnter={() => setActiveSuggestIdx(idx)}
                  >
                    <span>{s.title}</span>
                    <span className="bp-tag">{[s.year, s.res, s.category].filter(Boolean).join(' · ')}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </form>

        <div
          className="bp-segmented ws-search-cats"
          role="tablist"
          aria-label="Search categories"
          onKeyDown={(e) => {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
            const at = tabs.indexOf(document.activeElement as HTMLButtonElement);
            if (at < 0) return;
            e.preventDefault();
            const next = tabs[(at + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
            next.focus();
            next.click();
          }}
        >
          {CATEGORIES.filter((cat) => cat.key !== 'adult' || vaultUnlocked).map((cat) => {
            const active = category === cat.key;
            return (
              <button
                key={cat.key}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className="bp-seg-btn"
                onClick={() => {
                  const nextFmt: FormatKey = cat.key !== 'adult' && formatFilter === 'vr' ? 'all' : formatFilter;
                  if (nextFmt !== formatFilter) setFormatFilter(nextFmt);
                  setCategory(cat.key);
                  if (query.trim()) {
                    void runSearch(query, cat.key, deep, 1, nextFmt, sortBy);
                  }
                }}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        {searchError && <div className="bp-alert ws-search-alert">{searchError}</div>}
        {aiError && <div className="bp-alert ws-search-alert">{aiError}</div>}
      </div>

      {grabNotice && (
        <div key={grabNotice} role="status" className="ws-toast">
          <span>{grabNotice}</span>
          <button type="button" className="ws-searchbox-btn" aria-label="Dismiss" onClick={() => setGrabNotice(null)}>
            <CloseIcon />
          </button>
        </div>
      )}

      {hasSearched && (
        <div className="bp-card ws-results">
          <div className="bp-panel-head">
            <h2>
              {totalFound} result{totalFound === 1 ? '' : 's'}
            </h2>
            <div className="ws-results-tools">
              <span className="bp-panel-note">
                {totalPages > 1 ? `Page ${page} of ${totalPages} · ` : ''}
                {SORT_OPTIONS.find((o) => o.key === sortBy)?.label}
              </span>
              <button
                type="button"
                className="bp-pill bp-pill-ghost"
                disabled={recommendDisabled}
                onClick={() => void handleRecommendOne()}
                title={
                  category.toLowerCase() === 'adult'
                    ? 'AI pick is disabled for Adult category'
                    : 'Pick the best release from the top 15'
                }
              >
                {aiLoading ? 'Picking…' : 'Pick best'}
              </button>
              <button
                type="button"
                className="bp-icon-btn"
                aria-pressed={compact}
                aria-label="Compact rows"
                title="Compact rows"
                onClick={() => setCompact((v) => !v)}
              >
                <DensityIcon />
              </button>
            </div>
          </div>

          {results.length === 0 && !searching ? (
            <p className="bp-muted" style={{ margin: '4px 0 0' }}>
              No results. Try Deep search in the filters, or a shorter query.
            </p>
          ) : (
            <div ref={resultsRef} className={`ws-result-table${compact ? ' is-compact' : ''}`} role="list">
              <div className="ws-result-headrow" aria-hidden="true">
                <span>Release</span>
                <span className="ws-num">Size</span>
                <span className="ws-num">Seeds</span>
                <span className="ws-num ws-hide-sm">Score</span>
                <span />
              </div>
              {results.map((item) => {
                const isRecommended = aiRanking?.recommended_guid === item.guid;
                const isGrabbing = Boolean(grabbingMap[item.guid]);
                const isGrabbed = Boolean(grabbedMap[item.guid] || item.already_grabbed);
                const arrTarget = resolveArrTarget(item.category || category);
                const arrLabel =
                  arrTarget === 'sonarr'
                    ? 'Sonarr'
                    : arrTarget === 'whisparr'
                      ? 'Whisparr'
                      : 'Radarr';
                const canPlay = Boolean(item.in_library && item.library_item_id !== null && item.library_item_id !== undefined);
                const canPreview = Boolean(vaultUnlocked && item.preview_token);
                const previewImgs = previewsByGuid[item.guid] || [];
                const previewErr = previewErrors[item.guid];
                const isPreviewLoading = Boolean(previewLoading[item.guid]);
                const isPreviewExpanded = expandedPreviewGuid === item.guid;
                const facts = releaseFacts(item);
                const [titleName, titleTail] = splitReleaseTitle(item.title);
                const health = seedHealth(item.seeders);

                return (
                  <article
                    key={item.guid}
                    role="listitem"
                    tabIndex={0}
                    aria-label={item.title}
                    onKeyDown={(e) => {
                      if (isEditableElement(e.target) || e.target !== e.currentTarget) return;
                      if ((e.key === 'p' || e.key === 'P') && canPreview) {
                        e.preventDefault();
                        void handleLoadPreview(item);
                      } else if ((e.key === 'g' || e.key === 'G') && !isGrabbing && !isGrabbed && item.can_grab !== false) {
                        e.preventDefault();
                        void handleQuickGrab(item);
                      }
                    }}
                    className={`ws-result${isRecommended ? ' is-pick' : ''}`}
                  >
                    <div
                      className={`ws-result-main${canPreview ? ' has-preview-hover' : ''}`}
                      onPointerEnter={(e) => {
                        if (e.pointerType !== 'mouse' || !canPreview || isPreviewExpanded) return;
                        scheduleHoverPreview(item, e.currentTarget);
                      }}
                      onPointerLeave={(e) => {
                        if (e.pointerType !== 'mouse' || !canPreview) return;
                        scheduleHoverClose();
                      }}
                    >
                      <h3 className="ws-result-title" title={compact ? item.title : undefined}>
                        <span className="ws-title-name">{titleName}</span>
                        {titleTail && <span className="ws-title-tail">{titleTail}</span>}
                      </h3>
                      <p className="ws-result-sub">
                        {isRecommended && <span className="bp-accent">Best pick · </span>}
                        {facts}
                      </p>
                      {isRecommended && aiRanking?.recommendation_reason && (
                        <p className="ws-result-why">{aiRanking.recommendation_reason}</p>
                      )}
                    </div>
                    <span className="ws-num" data-label="Size">{item.size_formatted || '—'}</span>
                    <span
                      className="ws-num ws-seeds"
                      data-label="Seeds"
                      title={typeof item.leechers === 'number' ? `${item.seeders ?? 0} seeding, ${item.leechers} leeching` : undefined}
                    >
                      {typeof item.seeders === 'number' ? item.seeders : '—'}
                      <span className={`ws-health${health.weak ? ' is-weak' : ''}`} aria-hidden="true">
                        <span style={{ width: `${health.pct}%` }} />
                      </span>
                    </span>
                    <span className="ws-num ws-hide-sm">{typeof item.muuvies_score === 'number' ? item.muuvies_score : '—'}</span>

                    <div className="ws-result-actions">
                      {canPlay && (
                        <button
                          type="button"
                          className="bp-pill bp-pill-ghost"
                          onMouseEnter={() => onPrefetchManifest(String(item.library_item_id))}
                          onFocus={() => onPrefetchManifest(String(item.library_item_id))}
                          onClick={() => onOpenPlayer(String(item.library_item_id), item.title)}
                        >
                          Play
                        </button>
                      )}
                      {canPreview && (
                        <button
                          type="button"
                          className="bp-pill bp-pill-ghost"
                          onClick={() => void handleLoadPreview(item)}
                          title="Toggle inline preview (P)"
                        >
                          {isPreviewLoading ? 'Loading…' : isPreviewExpanded ? 'Hide' : 'Preview'}
                        </button>
                      )}
                      <button
                        type="button"
                        className={`bp-pill ${isRecommended ? 'bp-pill-solid' : 'bp-pill-ghost'}`}
                        disabled={isGrabbing || isGrabbed || item.can_grab === false}
                        onClick={() => void handleQuickGrab(item)}
                        title="Quick grab (G)"
                      >
                        {isGrabbed ? 'Grabbed' : isGrabbing ? 'Grabbing…' : 'Grab'}
                      </button>
                      <details className="ws-more">
                        <summary className="bp-icon-btn" aria-label={`More actions for ${item.title}`}>
                          <MoreIcon />
                        </summary>
                        <div
                          className="ws-more-menu"
                          onClick={(e) => {
                            if ((e.target as HTMLElement).closest('button')) {
                              (e.currentTarget.parentElement as HTMLDetailsElement).open = false;
                            }
                          }}
                        >
                          <button
                            type="button"
                            className="ws-menu-item"
                            disabled={isGrabbed || isGrabbing || item.can_grab === false}
                            onClick={() => void handleQuickGrab(item, true)}
                          >
                            Stream while downloading
                          </button>
                          <button
                            type="button"
                            className="ws-menu-item"
                            disabled={isGrabbing || isGrabbed || item.can_grab === false}
                            onClick={() => void handleArrGrab(item)}
                          >
                            Send to {arrLabel}
                          </button>
                        </div>
                      </details>
                    </div>

                    {canPreview && isPreviewExpanded && (
                      <div className="ws-result-preview">
                        {isPreviewLoading && (
                          <p className="bp-muted" style={{ margin: 0, fontSize: 13 }}>
                            Loading preview frames…
                          </p>
                        )}
                        {previewErr && (
                          <div className="bp-alert" style={{ fontSize: 13 }}>
                            {previewErr}
                          </div>
                        )}
                        {!isPreviewLoading && !previewErr && previewImgs.length > 0 && (
                          <div className="ws-preview-grid">
                            {previewImgs.map((img, idx) => {
                              const isCover = img.role === 'cover' || (idx === 0 && !img.role);
                              return (
                                <button
                                  key={img.id}
                                  type="button"
                                  className={`ws-preview-card ${isCover ? 'is-cover' : ''} ${previewImgs.length > 1 ? 'has-siblings' : ''}`}
                                  onClick={() =>
                                    setLightbox({
                                      guid: item.guid,
                                      title: item.title,
                                      images: previewImgs,
                                      index: idx,
                                    })
                                  }
                                >
                                  <img
                                    src={`/api/vault/x/preview/img/${encodeURIComponent(img.id)}`}
                                    alt={`${item.title} preview ${idx + 1}`}
                                    referrerPolicy="no-referrer"
                                    loading="lazy"
                                  />
                                  <span className="ws-preview-badge">
                                    {isCover ? 'Cover' : `Shot ${idx}`} · Expand
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          {totalPages > 1 && (
            <div className="ws-pager">
              <button
                type="button"
                className="bp-pill bp-pill-ghost"
                disabled={page <= 1 || searching}
                onClick={() => void runSearch(query, category, deep, page - 1)}
              >
                Previous
              </button>
              <span className="bp-panel-note">
                {page} of {totalPages}
              </span>
              <button
                type="button"
                className="bp-pill bp-pill-ghost"
                disabled={page >= totalPages || searching}
                onClick={() => void runSearch(query, category, deep, page + 1)}
              >
                Next
              </button>
            </div>
          )}
        </div>
      )}

      {hoverPreview && vaultUnlocked && !lightbox && (() => {
        const hoverImgs = previewsByGuid[hoverPreview.guid] || [];
        const hoverLoading = Boolean(previewLoading[hoverPreview.guid]);
        const hoverErr = previewErrors[hoverPreview.guid];
        return (
          <div
            className="ws-hover-preview"
            role="tooltip"
            style={{ left: hoverPreview.x, top: hoverPreview.y }}
            onPointerEnter={clearHoverTimers}
            onPointerLeave={scheduleHoverClose}
          >
            {hoverLoading && (
              <div className="ws-hover-preview-empty">Loading preview…</div>
            )}
            {!hoverLoading && hoverErr && (
              <div className="ws-hover-preview-empty">{hoverErr}</div>
            )}
            {!hoverLoading && !hoverErr && hoverImgs.length === 0 && (
              <div className="ws-hover-preview-empty">No preview images found.</div>
            )}
            {!hoverLoading && !hoverErr && hoverImgs.length > 0 && (
              <>
                <button
                  type="button"
                  className="ws-hover-preview-cover"
                  onClick={() => {
                    setHoverPreview(null);
                    setLightbox({
                      guid: hoverPreview.guid,
                      title: hoverPreview.title,
                      images: hoverImgs,
                      index: 0,
                    });
                  }}
                >
                  <img
                    src={`/api/vault/x/preview/img/${encodeURIComponent(hoverImgs[0].id)}`}
                    alt={`${hoverPreview.title} preview cover`}
                    referrerPolicy="no-referrer"
                  />
                  <span className="ws-preview-badge">
                    {hoverImgs.length > 1 ? `1 / ${hoverImgs.length} · Click to zoom` : 'Click to zoom'}
                  </span>
                </button>
                {hoverImgs.length > 1 && (
                  <div className="ws-hover-preview-thumbs">
                    {hoverImgs.slice(1, 5).map((img, i) => (
                      <button
                        key={img.id}
                        type="button"
                        className="ws-hover-preview-thumb"
                        onClick={() => {
                          setHoverPreview(null);
                          setLightbox({
                            guid: hoverPreview.guid,
                            title: hoverPreview.title,
                            images: hoverImgs,
                            index: i + 1,
                          });
                        }}
                      >
                        <img
                          src={`/api/vault/x/preview/img/${encodeURIComponent(img.id)}`}
                          alt=""
                          referrerPolicy="no-referrer"
                        />
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        );
      })()}

      {lightbox && vaultUnlocked && (
        <div
          ref={lightboxBackdropRef}
          className="bp-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Preview lightbox for ${lightbox.title}`}
          onPointerDown={lightboxDismiss.onPointerDown}
          onClick={lightboxDismiss.onClick}
          onTouchStart={(e) => {
            const t = e.touches[0];
            if (t) touchStartRef.current = { x: t.clientX, y: t.clientY };
          }}
          onTouchEnd={(e) => {
            const start = touchStartRef.current;
            const t = e.changedTouches[0];
            touchStartRef.current = null;
            if (!start || !t) return;
            const dx = t.clientX - start.x;
            const dy = t.clientY - start.y;
            if (dy > 60 && Math.abs(dy) > Math.abs(dx)) {
              setLightbox(null);
            } else if (dx > 40) {
              setLightbox((prev) =>
                prev
                  ? { ...prev, index: (prev.index - 1 + prev.images.length) % prev.images.length }
                  : null,
              );
            } else if (dx < -40) {
              setLightbox((prev) =>
                prev ? { ...prev, index: (prev.index + 1) % prev.images.length } : null,
              );
            }
          }}
        >
          <div
            ref={lightboxPanelRef}
            className="bp-modal bp-modal-wide ws-lightbox-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="bp-row">
              <span className="bp-kicker">
                PREVIEW {lightbox.index + 1} / {lightbox.images.length}
                {lightbox.images[lightbox.index]?.role === 'cover' ? ' · COVER' : ''}
              </span>
              <div className="ws-lightbox-controls">
                <button
                  type="button"
                  className="bp-pill bp-pill-ghost"
                  disabled={lightboxZoom <= 1}
                  onClick={() =>
                    setLightboxZoom((z) => [...ZOOM_LEVELS].reverse().find((lvl) => lvl < z) ?? 1)
                  }
                  aria-label="Zoom out"
                  title="Zoom out (-)"
                >
                  −
                </button>
                <button
                  type="button"
                  className="bp-pill bp-pill-ghost"
                  onClick={() => setLightboxZoom((z) => (z === 1 ? 2 : 1))}
                  aria-label="Toggle zoom"
                  title="Toggle fit / 200% (0 to reset)"
                >
                  {lightboxZoom === 1 ? 'Fit' : `${Math.round(lightboxZoom * 100)}%`}
                </button>
                <button
                  type="button"
                  className="bp-pill bp-pill-ghost"
                  disabled={lightboxZoom >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]}
                  onClick={() =>
                    setLightboxZoom(
                      (z) => ZOOM_LEVELS.find((lvl) => lvl > z) ?? ZOOM_LEVELS[ZOOM_LEVELS.length - 1],
                    )
                  }
                  aria-label="Zoom in"
                  title="Zoom in (+)"
                >
                  +
                </button>
                <button
                  type="button"
                  className="bp-pill bp-pill-ghost"
                  onClick={() => setLightbox(null)}
                  aria-label="Close preview lightbox"
                >
                  Close (Esc)
                </button>
              </div>
            </div>

            <div className={`ws-lightbox-stage ${lightboxZoom > 1 ? 'is-zoomed' : ''}`}>
              <img
                src={`/api/vault/x/preview/img/${encodeURIComponent(lightbox.images[lightbox.index].id)}`}
                alt={`${lightbox.title} frame ${lightbox.index + 1}`}
                referrerPolicy="no-referrer"
                onClick={() => setLightboxZoom((z) => (z === 1 ? 2 : 1))}
                style={lightboxZoom > 1 ? { width: `${lightboxZoom * 100}%` } : undefined}
              />
            </div>

            {lightbox.images.length > 1 && (
              <div className="ws-lightbox-strip" role="group" aria-label="Preview thumbnails">
                {lightbox.images.map((thumb, idx) => (
                  <button
                    key={thumb.id}
                    type="button"
                    className={`ws-lightbox-thumb ${idx === lightbox.index ? 'is-active' : ''}`}
                    onClick={() => setLightbox((prev) => (prev ? { ...prev, index: idx } : null))}
                    aria-label={`View frame ${idx + 1}`}
                    aria-current={idx === lightbox.index ? 'true' : undefined}
                  >
                    <img
                      src={`/api/vault/x/preview/img/${encodeURIComponent(thumb.id)}`}
                      alt=""
                      referrerPolicy="no-referrer"
                    />
                  </button>
                ))}
              </div>
            )}

            <div className="bp-row">
              <button
                type="button"
                className="bp-pill bp-pill-ghost"
                onClick={() =>
                  setLightbox((prev) =>
                    prev
                      ? { ...prev, index: (prev.index - 1 + prev.images.length) % prev.images.length }
                      : null,
                  )
                }
              >
                PREV (←)
              </button>
              <button
                type="button"
                className="bp-pill bp-pill-ghost"
                onClick={() =>
                  setLightbox((prev) =>
                    prev ? { ...prev, index: (prev.index + 1) % prev.images.length } : null,
                  )
                }
              >
                Next (→)
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
