import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, apiFetch } from '@/lib/api';
import { Modal, useBackdropDismiss, useDialogEnter } from './Modal';
import { LoadingBar } from './LoadingBar';
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DensityIcon,
  MoreIcon,
  SearchIcon,
  SparklesIcon,
} from './Icons';
import { prefersReducedMotion } from '@/motion/gsap';
import type {
  AiRankingInfo,
  MediaPreviewInfo,
  MediaPreviewResponse,
  PreviewImageItem,
  PreviewResponse,
  SearchResponse,
  SearchResultItem,
  SuggestionItem,
} from '@/types/api';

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

function normalizeMediaLookupKey(rawTitle: string, cat?: string | null): string {
  const cleaned = (rawTitle || '')
    .trim()
    .replace(/\.(?:mkv|mp4|avi|mov|m4v|ts|wmv|iso|webm)$/i, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\b(?:s\d{1,2}(?:\s*e\d{1,3})?|season\s*\d{1,2}|complete\s+series)\b.*$/i, '')
    .replace(
      /\b(?:2160p|1080p|720p|576p|480p|360p|4k|uhd|fhd|sd|hdr10\+?|hdr|dv|dovi|remux|blu-?ray|bdrip|brrip|web-?dl|webdl|webrip|hdtv|dvdrip|x264|x265|h\.?264|h\.?265|hevc|av1|atmos|truehd|dts|ddp?\d(?:\.\d)?|aac)\b.*$/i,
      '',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const c = (cat || 'all').trim().toLowerCase();
  const bucket = c.includes('tv') || c === 'shows' || c === 'series' ? 'tv' : c.includes('movie') ? 'movie' : 'multi';
  return `${bucket}:${cleaned}`;
}

function isNonAdultRow(item: SearchResultItem, activeCat: CategoryKey): boolean {
  if (activeCat === 'adult') return false;
  if (item.is_adult || item.preview_token || isAdultCategory(item.category)) return false;
  return true;
}

interface LightboxImageItem {
  key: string;
  src: string;
  role?: string;
}

function adultToLightboxImages(imgs: PreviewImageItem[]): LightboxImageItem[] {
  return imgs.map((img) => ({
    key: img.id,
    src: `/api/vault/x/preview/img/${encodeURIComponent(img.id)}`,
    role: img.role,
  }));
}

function mediaToLightboxImages(media: MediaPreviewInfo): LightboxImageItem[] {
  return (media.frames || []).map((frame, i) => ({
    key: frame,
    src: `/api/media/preview/img/${encodeURIComponent(frame)}?size=w780`,
    role: i === 0 ? 'cover' : 'shot',
  }));
}

function formatMediaSub(media: MediaPreviewInfo): string {
  const parts: string[] = [];
  if (media.year) parts.push(media.year);
  if (typeof media.rating === 'number' && media.rating > 0) parts.push(`★ ${media.rating.toFixed(1)}`);
  parts.push(media.media_type === 'tv' ? 'TV Series' : 'Movie');
  return parts.join(' · ');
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
  const [resultsCategory, setResultsCategory] = useState<string>('all');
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

  // TMDB movie/TV preview state (non-adult only)
  const [mediaPreviewsByKey, setMediaPreviewsByKey] = useState<Record<string, MediaPreviewInfo | null>>({});
  const [mediaLoadingKeys, setMediaLoadingKeys] = useState<Record<string, boolean>>({});
  const [expandedMediaRow, setExpandedMediaRow] = useState<{ guid: string; key: string } | null>(null);
  const [queryMediaPreview, setQueryMediaPreview] = useState<MediaPreviewInfo | null>(null);

  // Floating hover preview popover state (shared by Adult Vault and TMDB stills)
  const [hoverPreview, setHoverPreview] = useState<{
    mode: 'adult' | 'media';
    guid: string;
    title: string;
    lookupKey?: string;
    x: number;
    y: number;
  } | null>(null);
  const [hoverFrameIdx, setHoverFrameIdx] = useState(0);
  const [hoverFramePaused, setHoverFramePaused] = useState(false);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);

  // Lightbox state
  const [lightbox, setLightbox] = useState<{
    kind: 'adult' | 'media';
    guid: string;
    title: string;
    images: LightboxImageItem[];
    index: number;
  } | null>(null);
  const [lightboxZoom, setLightboxZoom] = useState<number>(1);
  const ZOOM_LEVELS = [1, 1.5, 2, 3] as const;

  const inputRef = useRef<HTMLInputElement | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const suggestAbortRef = useRef<AbortController | null>(null);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const queryMediaAbortRef = useRef<AbortController | null>(null);
  const previewAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const mediaAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const mediaCacheRef = useRef<Map<string, MediaPreviewInfo | null>>(new Map());
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const latestResultsRef = useRef<SearchResultItem[]>([]);
  latestResultsRef.current = results;
  const lightboxBackdropRef = useRef<HTMLDivElement | null>(null);
  const lightboxPanelRef = useRef<HTMLDivElement | null>(null);
  const closeLightbox = useCallback(() => setLightbox(null), []);
  const lightboxDismiss = useBackdropDismiss(closeLightbox);
  useDialogEnter(
    lightboxBackdropRef,
    lightboxPanelRef,
    Boolean(lightbox && (lightbox.kind === 'media' || vaultUnlocked)),
  );

  // No entrance motion on results: the console shows data as soon as it lands.
  const searchRootRef = useRef<HTMLElement | null>(null);
  const resultsRef = useRef<HTMLDivElement | null>(null);
  const rankPopoverRef = useRef<HTMLDivElement | null>(null);
  const rankTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [detailItem, setDetailItem] = useState<SearchResultItem | null>(null);
  const [detailCategory, setDetailCategory] = useState<string>('all');
  const [copiedLink, setCopiedLink] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!filtersOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setFiltersOpen(false);
        rankTriggerRef.current?.focus();
      }
    };
    const onPointer = (e: PointerEvent) => {
      if (rankPopoverRef.current && !rankPopoverRef.current.contains(e.target as Node)) {
        setFiltersOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [filtersOpen]);

  useEffect(() => {
    setCopiedLink(false);
    setCopyError(null);
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [detailItem]);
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

      queryMediaAbortRef.current?.abort();
      setQueryMediaPreview(null);
      setExpandedMediaRow(null);
      setSuggestOpen(false);
      setActiveSuggestIdx(-1);
      setHoverPreview(null);
      setSearching(true);
      setSearchError(null);
      setAiRanking(null);
      setAiError(null);
      setGrabNotice(null);

      // Fetch query-level TMDB movie/TV card in parallel for non-adult searches (on page 1).
      if (cat !== 'adult' && !isAdultCategory(trimmed)) {
        const mediaCtrl = new AbortController();
        queryMediaAbortRef.current = mediaCtrl;
        apiFetch<MediaPreviewResponse>(
          `/api/media/preview?title=${encodeURIComponent(trimmed)}&category=${encodeURIComponent(cat)}`,
          { signal: mediaCtrl.signal },
        )
          .then((mRes) => {
            if (mediaCtrl.signal.aborted) return;
            if (mRes.found && mRes.preview) {
              setQueryMediaPreview(mRes.preview);
              const qKey = normalizeMediaLookupKey(trimmed, cat);
              mediaCacheRef.current.set(qKey, mRes.preview);
              setMediaPreviewsByKey((prev) => ({ ...prev, [qKey]: mRes.preview }));
            }
          })
          .catch(() => {});
      }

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
        setResultsCategory((res.category || cat).toLowerCase());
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
    setHoverPreview((prev) => (prev?.mode === 'adult' ? null : prev));
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
    setLightbox((prev) => (prev?.kind === 'adult' ? null : prev));
    setDetailItem((prev) =>
      prev && (prev.is_adult || isAdultCategory(prev.category) || Boolean(prev.preview_token) || category === 'adult')
        ? null
        : prev,
    );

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
      queryMediaAbortRef.current?.abort();
      previewAbortMapRef.current.forEach((ctrl) => ctrl.abort());
      previewAbortMapRef.current.clear();
      mediaAbortMapRef.current.forEach((ctrl) => ctrl.abort());
      mediaAbortMapRef.current.clear();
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

  const fetchMediaPreviewForKey = useCallback(
    async (lookupKey: string, title: string, itemCategory: string) => {
      if (mediaCacheRef.current.has(lookupKey) || mediaAbortMapRef.current.has(lookupKey)) {
        return;
      }
      const controller = new AbortController();
      mediaAbortMapRef.current.set(lookupKey, controller);
      setMediaLoadingKeys((prev) => ({ ...prev, [lookupKey]: true }));

      try {
        const res = await apiFetch<MediaPreviewResponse>(
          `/api/media/preview?title=${encodeURIComponent(title)}&category=${encodeURIComponent(itemCategory)}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        const val = res.found && res.preview ? res.preview : null;
        mediaCacheRef.current.set(lookupKey, val);
        setMediaPreviewsByKey((prev) => ({ ...prev, [lookupKey]: val }));
      } catch {
        if (controller.signal.aborted) return;
      } finally {
        mediaAbortMapRef.current.delete(lookupKey);
        if (!controller.signal.aborted) {
          setMediaLoadingKeys((prev) => ({ ...prev, [lookupKey]: false }));
        }
      }
    },
    [],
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
      const canAdult = Boolean(vaultUnlocked && item.preview_token);
      const canMedia = !canAdult && isNonAdultRow(item, category);
      if (!canAdult && !canMedia) return;

      clearHoverTimers();
      const rect = anchorEl.getBoundingClientRect();
      const cardWidth = 340;
      const cardHeight = canMedia ? 330 : 290;
      const x = Math.max(12, Math.min(rect.left + 24, window.innerWidth - cardWidth - 16));
      const preferBelow = rect.bottom + cardHeight + 16 <= window.innerHeight;
      const y = preferBelow
        ? rect.bottom + 8
        : Math.max(12, rect.top - cardHeight - 8);

      if (canAdult) {
        const delay = previewsByGuid[item.guid]?.length ? 120 : 320;
        hoverOpenTimerRef.current = window.setTimeout(() => {
          setHoverFrameIdx(0);
          setHoverFramePaused(false);
          setHoverPreview({ mode: 'adult', guid: item.guid, title: item.title, x, y });
          void fetchPreviewForItem(item);
        }, delay);
      } else {
        const rowCat = item.category || category;
        const lookupKey = normalizeMediaLookupKey(item.title, rowCat);
        const alreadyCached = mediaCacheRef.current.has(lookupKey);
        const delay = alreadyCached ? 120 : 320;
        hoverOpenTimerRef.current = window.setTimeout(() => {
          setHoverFrameIdx(0);
          setHoverFramePaused(false);
          setHoverPreview({ mode: 'media', guid: item.guid, title: item.title, lookupKey, x, y });
          void fetchMediaPreviewForKey(lookupKey, item.title, rowCat);
        }, delay);
      }
    },
    [vaultUnlocked, category, clearHoverTimers, previewsByGuid, fetchPreviewForItem, fetchMediaPreviewForKey],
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

  const handleToggleMediaFrames = useCallback(
    async (item: SearchResultItem) => {
      if (!isNonAdultRow(item, category)) return;
      clearHoverTimers();
      setHoverPreview(null);
      const rowCat = item.category || category;
      const lookupKey = normalizeMediaLookupKey(item.title, rowCat);
      if (expandedMediaRow?.guid === item.guid) {
        setExpandedMediaRow(null);
        return;
      }
      setExpandedMediaRow({ guid: item.guid, key: lookupKey });
      await fetchMediaPreviewForKey(lookupKey, item.title, rowCat);
    },
    [category, expandedMediaRow, clearHoverTimers, fetchMediaPreviewForKey],
  );

  // Cycle stills automatically every ~1.1s on TMDB hover cards unless paused or reduced-motion.
  useEffect(() => {
    if (!hoverPreview || hoverPreview.mode !== 'media' || hoverFramePaused || prefersReducedMotion()) {
      return;
    }
    const media = hoverPreview.lookupKey ? mediaPreviewsByKey[hoverPreview.lookupKey] : null;
    const count = media?.frames?.length ?? 0;
    if (count <= 1) return;
    const timer = window.setInterval(() => {
      setHoverFrameIdx((prev) => (prev + 1) % count);
    }, 1100);
    return () => window.clearInterval(timer);
  }, [hoverPreview, hoverFramePaused, mediaPreviewsByKey]);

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

  const handleArrGrab = async (item: SearchResultItem, fallbackCategory: string = resultsCategory) => {
    const rawCat = (item.category || '').trim();
    const effectiveCat = rawCat && rawCat.toLowerCase() !== 'other' ? rawCat : fallbackCategory;
    const target = resolveArrTarget(effectiveCat);
    const arrCategory = target === 'sonarr' ? 'TV Shows' : effectiveCat;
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
          category: arrCategory,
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

  const hasActiveRankFilters = formatFilter !== 'all' || sortBy !== 'smart' || deep;

  const handleCopyReleaseLink = useCallback(async (item: SearchResultItem) => {
    const link = item.magnet_url || item.download_url;
    if (!link) return;
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(link);
      setCopiedLink(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      setCopiedLink(false);
      setCopyError('Could not copy link to clipboard.');
    }
  }, []);

  return (
    <section ref={searchRootRef} className="bp-container" aria-label="Search">
      <LoadingBar active={searching} />
      <header className="ws-page-head">
        <div>
          <nav className="ws-breadcrumb" aria-label="Breadcrumb">
            <span>Muuvies</span>
            <span aria-hidden="true">/</span>
            <span>Search &amp; Home</span>
          </nav>
          <h1 className="ws-page-heading">Media Discovery &amp; Library</h1>
        </div>
      </header>

      <div className="bp-card ws-search-panel">
        <form
          className="ws-search-bar"
          onSubmit={(e) => {
            e.preventDefault();
            setFiltersOpen(false);
            void runSearch(query, category, deep, 1, formatFilter, sortBy);
          }}
        >
          <div className="ws-searchbox">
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
                  : 'Search movies, shows, releases…'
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
                  queryMediaAbortRef.current?.abort();
                  setQueryMediaPreview(null);
                  setExpandedMediaRow(null);
                  setHoverPreview(null);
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
          </div>

          <div className="ws-rank-wrap" ref={rankPopoverRef}>
            <button
              ref={rankTriggerRef}
              type="button"
              className={`bp-pill bp-pill-ghost ws-rank-btn${hasActiveRankFilters ? ' has-active' : ''}`}
              aria-haspopup="true"
              aria-expanded={filtersOpen}
              aria-controls="muuvies-search-filters"
              onClick={() => setFiltersOpen((v) => !v)}
            >
              <SparklesIcon />
              <span>Smart Rank</span>
            </button>

            {filtersOpen && (
              <div id="muuvies-search-filters" className="ws-rank-popover" role="region" aria-label="Smart Rank options">
                <div className="ws-rank-field">
                  <label htmlFor="muuvies-format-select" className="ws-rank-label">
                    Format / Resolution
                  </label>
                  <select
                    id="muuvies-format-select"
                    className="ws-rank-select"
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
                </div>

                <div className="ws-rank-field">
                  <label htmlFor="muuvies-sort-select" className="ws-rank-label">
                    Sort order
                  </label>
                  <select
                    id="muuvies-sort-select"
                    className="ws-rank-select"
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
                </div>

                <label className="ws-rank-check" title="Query every indexer, slower">
                  <input type="checkbox" checked={deep} onChange={(e) => setDeep(e.target.checked)} />
                  <span>Deep search (all indexers)</span>
                </label>
              </div>
            )}
          </div>

          <button
            type="submit"
            className="bp-pill bp-pill-accent ws-search-submit"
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

          {queryMediaPreview && results.length > 0 && category !== 'adult' && (
            <div className="ws-media-card" aria-label={`Media details for ${queryMediaPreview.title}`}>
              <div className="ws-media-card-body">
                {queryMediaPreview.poster && (
                  <img
                    className="ws-media-poster"
                    src={`/api/media/preview/img/${encodeURIComponent(queryMediaPreview.poster)}?size=w342`}
                    alt={`${queryMediaPreview.title} poster`}
                    referrerPolicy="no-referrer"
                    loading="lazy"
                  />
                )}
                <div className="ws-media-meta">
                  <h3 className="ws-media-meta-title">{queryMediaPreview.title}</h3>
                  <p className="ws-media-meta-sub">{formatMediaSub(queryMediaPreview)}</p>
                  {queryMediaPreview.overview && (
                    <p className="ws-media-overview">{queryMediaPreview.overview}</p>
                  )}
                </div>
              </div>
              {queryMediaPreview.frames.length > 0 && (
                <div className="ws-media-strip">
                  {queryMediaPreview.frames.map((frame, fIdx) => (
                    <button
                      key={frame}
                      type="button"
                      className="ws-media-frame-btn"
                      onClick={() =>
                        setLightbox({
                          kind: 'media',
                          guid: `query:${queryMediaPreview.tmdb_id}`,
                          title: queryMediaPreview.title,
                          images: mediaToLightboxImages(queryMediaPreview),
                          index: fIdx,
                        })
                      }
                      aria-label={`View ${queryMediaPreview.title} frame ${fIdx + 1}`}
                    >
                      <img
                        src={`/api/media/preview/img/${encodeURIComponent(frame)}?size=w780`}
                        alt={`${queryMediaPreview.title} still ${fIdx + 1}`}
                        referrerPolicy="no-referrer"
                        loading="lazy"
                      />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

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
                const rawRowCat = (item.category || '').trim();
                const effectiveRowCat = rawRowCat && rawRowCat.toLowerCase() !== 'other' ? rawRowCat : resultsCategory;
                const arrTarget = resolveArrTarget(effectiveRowCat);
                const arrLabel =
                  arrTarget === 'sonarr'
                    ? 'Sonarr'
                    : arrTarget === 'whisparr'
                      ? 'Whisparr'
                      : 'Radarr';
                const canPlay = Boolean(item.in_library && item.library_item_id !== null && item.library_item_id !== undefined);
                const canPreview = Boolean(vaultUnlocked && item.preview_token);
                const canMediaFrames = !canPreview && isNonAdultRow(item, category);
                const isAdultRow = arrTarget === 'whisparr' || !isNonAdultRow(item, category);
                const isMagnetOnly = !item.download_url && Boolean(item.magnet_url || item.info_hash);
                const useQuickGrabDefault = isAdultRow || isMagnetOnly;
                const canHover = canPreview || canMediaFrames;
                const rowMediaKey = canMediaFrames ? normalizeMediaLookupKey(item.title, item.category || category) : '';
                const rowMedia = rowMediaKey ? mediaPreviewsByKey[rowMediaKey] : undefined;
                const isMediaLoading = Boolean(rowMediaKey && mediaLoadingKeys[rowMediaKey]);
                const isMediaExpanded = Boolean(canMediaFrames && expandedMediaRow?.guid === item.guid);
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
                      } else if ((e.key === 'p' || e.key === 'P') && canMediaFrames) {
                        e.preventDefault();
                        void handleToggleMediaFrames(item);
                      } else if ((e.key === 'g' || e.key === 'G') && !isGrabbing && !isGrabbed && item.can_grab !== false) {
                        e.preventDefault();
                        void (useQuickGrabDefault ? handleQuickGrab(item) : handleArrGrab(item));
                      }
                    }}
                    className={`ws-result${isRecommended ? ' is-pick' : ''}`}
                  >
                    <div
                      className={`ws-result-main${canHover ? ' has-preview-hover' : ''}`}
                      onPointerEnter={(e) => {
                        if (e.pointerType !== 'mouse' || !canHover || isPreviewExpanded || isMediaExpanded) return;
                        scheduleHoverPreview(item, e.currentTarget);
                      }}
                      onPointerLeave={(e) => {
                        if (e.pointerType !== 'mouse' || !canHover) return;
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
                      {canMediaFrames && (
                        <button
                          type="button"
                          className="bp-pill bp-pill-ghost ws-media-frames-btn"
                          onClick={() => void handleToggleMediaFrames(item)}
                          title="Toggle frames preview (P)"
                        >
                          {isMediaLoading ? 'Loading…' : isMediaExpanded ? 'Hide' : 'Frames'}
                        </button>
                      )}
                      <button
                        type="button"
                        className={`bp-pill ${isRecommended ? 'bp-pill-solid' : 'bp-pill-ghost'}`}
                        disabled={isGrabbing || isGrabbed || item.can_grab === false}
                        onClick={() => void (useQuickGrabDefault ? handleQuickGrab(item) : handleArrGrab(item))}
                        title={useQuickGrabDefault ? 'Quick grab (G)' : `Send to ${arrLabel} (G)`}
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
                            onClick={() => {
                              setDetailCategory(resultsCategory);
                              setDetailItem(item);
                            }}
                          >
                            Release details
                          </button>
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
                            onClick={() => void handleQuickGrab(item)}
                          >
                            Direct to qBittorrent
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
                                      kind: 'adult',
                                      guid: item.guid,
                                      title: item.title,
                                      images: adultToLightboxImages(previewImgs),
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

                    {canMediaFrames && isMediaExpanded && (
                      <div className="ws-result-preview">
                        {isMediaLoading && (
                          <p className="bp-muted" style={{ margin: 0, fontSize: 13 }}>
                            Loading preview frames…
                          </p>
                        )}
                        {!isMediaLoading && (!rowMedia || rowMedia.frames.length === 0) && (
                          <p className="bp-muted" style={{ margin: 0, fontSize: 13 }}>
                            No preview frames found for this title.
                          </p>
                        )}
                        {!isMediaLoading && rowMedia && (rowMedia.frames.length > 0 || rowMedia.poster) && (
                          <div>
                            <div style={{ marginBottom: 8 }}>
                              <strong style={{ fontSize: 13.5 }}>{rowMedia.title}</strong>{' '}
                              <span className="bp-muted" style={{ fontSize: 12.5 }}>
                                · {formatMediaSub(rowMedia)}
                              </span>
                              {rowMedia.overview && (
                                <p className="ws-media-overview">{rowMedia.overview}</p>
                              )}
                            </div>
                            {rowMedia.frames.length > 0 && (
                              <div className="ws-media-strip">
                                {rowMedia.frames.map((frame, fIdx) => (
                                  <button
                                    key={frame}
                                    type="button"
                                    className="ws-media-frame-btn"
                                    onClick={() =>
                                      setLightbox({
                                        kind: 'media',
                                        guid: item.guid,
                                        title: rowMedia.title,
                                        images: mediaToLightboxImages(rowMedia),
                                        index: fIdx,
                                      })
                                    }
                                    aria-label={`View ${rowMedia.title} frame ${fIdx + 1}`}
                                  >
                                    <img
                                      src={`/api/media/preview/img/${encodeURIComponent(frame)}?size=w780`}
                                      alt={`${rowMedia.title} still ${fIdx + 1}`}
                                      referrerPolicy="no-referrer"
                                      loading="lazy"
                                    />
                                  </button>
                                ))}
                              </div>
                            )}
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

      {hoverPreview && !lightbox && (hoverPreview.mode === 'media' || vaultUnlocked) && (() => {
        if (hoverPreview.mode === 'media') {
          const media = hoverPreview.lookupKey ? mediaPreviewsByKey[hoverPreview.lookupKey] : undefined;
          const mLoading = Boolean(hoverPreview.lookupKey && mediaLoadingKeys[hoverPreview.lookupKey]);
          const frames = media?.frames || [];
          const activeIdx = frames.length > 0 ? hoverFrameIdx % frames.length : 0;
          const activeFrame = frames[activeIdx];
          return (
            <div
              className="ws-hover-preview"
              role="tooltip"
              style={{ left: hoverPreview.x, top: hoverPreview.y }}
              onPointerEnter={clearHoverTimers}
              onPointerLeave={scheduleHoverClose}
            >
              {mLoading && (
                <div className="ws-hover-preview-empty">Loading frames…</div>
              )}
              {!mLoading && (!media || (frames.length === 0 && !media.poster)) && (
                <div className="ws-hover-preview-empty">No TMDB preview found.</div>
              )}
              {!mLoading && media && (frames.length > 0 || media.poster) && (
                <>
                  <div className="ws-hover-media-head">
                    <p className="ws-hover-media-title">{media.title}</p>
                    <p className="ws-hover-media-sub">{formatMediaSub(media)}</p>
                    {media.overview && <p className="ws-media-overview">{media.overview}</p>}
                  </div>
                  {activeFrame ? (
                    <button
                      type="button"
                      className="ws-hover-preview-cover"
                      onMouseEnter={() => setHoverFramePaused(true)}
                      onMouseLeave={() => setHoverFramePaused(false)}
                      onClick={() => {
                        setHoverPreview(null);
                        setLightbox({
                          kind: 'media',
                          guid: hoverPreview.guid,
                          title: media.title,
                          images: mediaToLightboxImages(media),
                          index: activeIdx,
                        });
                      }}
                    >
                      <img
                        src={`/api/media/preview/img/${encodeURIComponent(activeFrame)}?size=w780`}
                        alt={`${media.title} frame ${activeIdx + 1}`}
                        referrerPolicy="no-referrer"
                      />
                      <span className="ws-preview-badge">
                        {frames.length > 1
                          ? `${activeIdx + 1} / ${frames.length} · Click to zoom`
                          : 'Click to zoom'}
                      </span>
                    </button>
                  ) : media.poster ? (
                    <div className="ws-hover-preview-cover">
                      <img
                        src={`/api/media/preview/img/${encodeURIComponent(media.poster)}?size=w342`}
                        alt={`${media.title} poster`}
                        referrerPolicy="no-referrer"
                      />
                    </div>
                  ) : null}
                  {frames.length > 1 && (
                    <div className="ws-hover-preview-thumbs">
                      {frames.slice(0, 5).map((frame, i) => (
                        <button
                          key={frame}
                          type="button"
                          className={`ws-hover-preview-thumb ${i === activeIdx ? 'is-active' : ''}`}
                          onMouseEnter={() => {
                            setHoverFramePaused(true);
                            setHoverFrameIdx(i);
                          }}
                          onMouseLeave={() => setHoverFramePaused(false)}
                          onClick={() => {
                            setHoverPreview(null);
                            setLightbox({
                              kind: 'media',
                              guid: hoverPreview.guid,
                              title: media.title,
                              images: mediaToLightboxImages(media),
                              index: i,
                            });
                          }}
                        >
                          <img
                            src={`/api/media/preview/img/${encodeURIComponent(frame)}?size=w780`}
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
        }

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
                      kind: 'adult',
                      guid: hoverPreview.guid,
                      title: hoverPreview.title,
                      images: adultToLightboxImages(hoverImgs),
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
                            kind: 'adult',
                            guid: hoverPreview.guid,
                            title: hoverPreview.title,
                            images: adultToLightboxImages(hoverImgs),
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

      {lightbox && (lightbox.kind === 'media' || vaultUnlocked) && (
        <div
          ref={lightboxBackdropRef}
          className="bp-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Preview lightbox for ${lightbox.title}`}
          onPointerDown={lightboxDismiss.onPointerDown}
          onClick={lightboxDismiss.onClick}
          onTouchStart={(e) => {
            if (lightboxZoom > 1) {
              touchStartRef.current = null;
              return;
            }
            const t = e.touches[0];
            if (t) touchStartRef.current = { x: t.clientX, y: t.clientY };
          }}
          onTouchEnd={(e) => {
            const start = touchStartRef.current;
            touchStartRef.current = null;
            if (lightboxZoom > 1) return;
            const t = e.changedTouches[0];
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
                Preview {lightbox.index + 1} / {lightbox.images.length}
                {lightbox.images[lightbox.index]?.role === 'cover' ? ' · Cover' : ''}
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
                src={lightbox.images[lightbox.index].src}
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
                    key={thumb.key}
                    type="button"
                    className={`ws-lightbox-thumb ${idx === lightbox.index ? 'is-active' : ''}`}
                    onClick={() => setLightbox((prev) => (prev ? { ...prev, index: idx } : null))}
                    aria-label={`View frame ${idx + 1}`}
                    aria-current={idx === lightbox.index ? 'true' : undefined}
                  >
                    <img
                      src={thumb.src}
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
                Prev (←)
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

      <Modal
        open={Boolean(detailItem)}
        onClose={() => setDetailItem(null)}
        label={detailItem ? `Release details for ${detailItem.title}` : 'Release details'}
      >
        {detailItem && (() => {
          const [detailName, detailTail] = splitReleaseTitle(detailItem.title);
          const detailCanPlay = Boolean(
            detailItem.in_library &&
              detailItem.library_item_id !== null &&
              detailItem.library_item_id !== undefined,
          );
          const detailGrabbing = Boolean(grabbingMap[detailItem.guid]);
          const detailGrabbed = Boolean(grabbedMap[detailItem.guid] || detailItem.already_grabbed);
          const detailRecommended = aiRanking?.recommended_guid === detailItem.guid;
          const detailHasLink = Boolean(detailItem.magnet_url || detailItem.download_url);
          const rawDetailCat = (detailItem.category || '').trim();
          const effectiveDetailCat =
            rawDetailCat && rawDetailCat.toLowerCase() !== 'other' ? rawDetailCat : detailCategory;
          const detailArrTarget = resolveArrTarget(effectiveDetailCat);
          const detailArrLabel =
            detailArrTarget === 'sonarr'
              ? 'Sonarr'
              : detailArrTarget === 'whisparr'
                ? 'Whisparr'
                : 'Radarr';

          return (
            <div className="ws-detail-modal">
              <div className="ws-detail-head">
                <div style={{ minWidth: 0 }}>
                  <div className="ws-detail-badges">
                    {detailItem.indexer && (
                      <span className="ws-detail-badge">{detailItem.indexer}</span>
                    )}
                    {detailItem.res && (
                      <span className="ws-detail-badge">{detailItem.res}</span>
                    )}
                    {detailCanPlay && (
                      <span className="ws-detail-badge is-ok">Direct Play</span>
                    )}
                    {detailRecommended && (
                      <span className="ws-detail-badge is-accent">Best pick</span>
                    )}
                  </div>
                  <h2 className="ws-detail-title">{detailName || detailItem.title}</h2>
                  {detailTail && <p className="ws-detail-raw">{detailItem.title}</p>}
                </div>
                <button
                  type="button"
                  className="bp-icon-btn"
                  aria-label="Close release details"
                  onClick={() => setDetailItem(null)}
                >
                  <CloseIcon />
                </button>
              </div>

              <div className="ws-detail-stats">
                <div className="ws-detail-stat">
                  <span className="ws-detail-stat-label">File Size</span>
                  <span className="ws-detail-stat-val">{detailItem.size_formatted || '—'}</span>
                </div>
                <div className="ws-detail-stat">
                  <span className="ws-detail-stat-label">Seeds / Peers</span>
                  <span className="ws-detail-stat-val">
                    {typeof detailItem.seeders === 'number' ? detailItem.seeders : '—'}
                    {typeof detailItem.leechers === 'number' ? ` / ${detailItem.leechers}` : ''}
                  </span>
                </div>
                <div className="ws-detail-stat">
                  <span className="ws-detail-stat-label">Rank Score</span>
                  <span className="ws-detail-stat-val">
                    {typeof detailItem.muuvies_score === 'number' ? detailItem.muuvies_score : '—'}
                  </span>
                </div>
              </div>

              {detailRecommended && aiRanking?.recommendation_reason && (
                <p className="ws-detail-note">{aiRanking.recommendation_reason}</p>
              )}

              {copyError && (
                <div className="bp-alert" role="alert">
                  {copyError}
                </div>
              )}

              {grabNotice && (
                <div className="bp-alert" role="status">
                  {grabNotice}
                </div>
              )}

              <div className="ws-detail-footer">
                {detailHasLink && (
                  <button
                    type="button"
                    className="bp-pill bp-pill-ghost"
                    onClick={() => void handleCopyReleaseLink(detailItem)}
                  >
                    {copiedLink ? <CheckIcon /> : <CopyIcon />}
                    <span>{copiedLink ? 'Copied' : 'Copy link'}</span>
                  </button>
                )}

                <div className="ws-detail-footer-actions">
                  <button
                    type="button"
                    className="bp-pill bp-pill-ghost"
                    onClick={() => setDetailItem(null)}
                  >
                    Close
                  </button>

                  {detailCanPlay ? (
                    <button
                      type="button"
                      className="bp-pill bp-pill-accent"
                      onMouseEnter={() => onPrefetchManifest(String(detailItem.library_item_id))}
                      onFocus={() => onPrefetchManifest(String(detailItem.library_item_id))}
                      onClick={() => {
                        const id = String(detailItem.library_item_id);
                        const title = detailItem.title;
                        setDetailItem(null);
                        onOpenPlayer(id, title);
                      }}
                    >
                      Play Direct
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="bp-pill bp-pill-ghost"
                        disabled={detailGrabbing || detailGrabbed || detailItem.can_grab === false}
                        onClick={() => void handleArrGrab(detailItem, detailCategory)}
                      >
                        Send to {detailArrLabel}
                      </button>
                      <button
                        type="button"
                        className="bp-pill bp-pill-accent"
                        disabled={detailGrabbing || detailGrabbed || detailItem.can_grab === false}
                        onClick={() => void handleQuickGrab(detailItem, true)}
                      >
                        {detailGrabbed
                          ? 'Grabbed'
                          : detailGrabbing
                            ? 'Grabbing…'
                            : 'Stream & Grab'}
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          );
        })()}
      </Modal>
    </section>
  );
}
