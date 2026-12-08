import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  muuviesApi,
  useAiPickMutation,
  useArrGrabMutation,
  useQuickGrabMutation,
} from '@/app/api';
import { useAppDispatch } from '@/app/hooks';
import type {
  AiRankingInfo,
  SearchResultItem,
  SuggestionItem,
} from '@/types/api';
import {
  isAdultCategory,
  PAGE_SIZE,
  resolveArrTarget,
} from './release';
import type { CategoryKey, FormatKey, SearchUrlState, SortKey } from './types';

function buildUrlKey(state: SearchUrlState): string {
  return JSON.stringify({
    q: (state.q ?? '').trim(),
    cat: state.cat ?? 'all',
    fmt: state.fmt ?? 'all',
    sort: state.sort ?? 'smart',
    page: state.page && state.page > 1 ? state.page : 1,
  });
}

interface SearchQueryState {
  query: string;
  category: CategoryKey;
  formatFilter: FormatKey;
  sortBy: SortKey;
  deep: boolean;
  page: number;
}

type SearchQueryAction =
  | { type: 'SET_QUERY'; query: string }
  | { type: 'SET_CATEGORY'; category: CategoryKey; formatFilter?: FormatKey }
  | { type: 'SET_FORMAT'; formatFilter: FormatKey }
  | { type: 'SET_SORT'; sortBy: SortKey }
  | { type: 'SET_DEEP'; deep: boolean }
  | { type: 'SET_PAGE'; page: number }
  | {
      type: 'SET_FROM_URL';
      query: string;
      category: CategoryKey;
      formatFilter: FormatKey;
      sortBy: SortKey;
      page: number;
    }
  | { type: 'VAULT_LOCKED' };

function searchQueryReducer(state: SearchQueryState, action: SearchQueryAction): SearchQueryState {
  switch (action.type) {
    case 'SET_QUERY':
      return { ...state, query: action.query };
    case 'SET_CATEGORY':
      return {
        ...state,
        category: action.category,
        formatFilter: action.formatFilter ?? state.formatFilter,
      };
    case 'SET_FORMAT':
      return { ...state, formatFilter: action.formatFilter };
    case 'SET_SORT':
      return { ...state, sortBy: action.sortBy };
    case 'SET_DEEP':
      return { ...state, deep: action.deep };
    case 'SET_PAGE':
      return { ...state, page: action.page };
    case 'SET_FROM_URL':
      return {
        ...state,
        query: action.query,
        category: action.category,
        formatFilter: action.formatFilter,
        sortBy: action.sortBy,
        page: action.page,
      };
    case 'VAULT_LOCKED':
      return {
        ...state,
        formatFilter: state.formatFilter === 'vr' ? 'all' : state.formatFilter,
        category: state.category === 'adult' ? 'all' : state.category,
      };
    default:
      return state;
  }
}

interface AbortHandle {
  abort: () => void;
  isAborted: () => boolean;
  settled?: Promise<void>;
}

interface UseSearchOptions {
  vaultUnlocked: boolean;
  initialQuery: string;
  urlSearch?: SearchUrlState;
  onSyncSearchParams?: (next: SearchUrlState) => void;
  onOpenPlayer: (itemId: string, title: string) => void;
  onBeforeSearch?: (query: string, category: CategoryKey) => void;
  onClearSearch?: () => void;
  onVaultLockedCleanup?: (isAdultTab: boolean) => void;
}

export function useSearch({
  vaultUnlocked,
  initialQuery,
  urlSearch,
  onSyncSearchParams,
  onOpenPlayer,
  onBeforeSearch,
  onClearSearch,
  onVaultLockedCleanup,
}: UseSearchOptions) {
  const dispatchReq = useAppDispatch();
  const [aiPickMutation] = useAiPickMutation();
  const [quickGrabMutation] = useQuickGrabMutation();
  const [arrGrabMutation] = useArrGrabMutation();

  const [filterState, dispatch] = useReducer(searchQueryReducer, {
    query: urlSearch?.q ?? initialQuery,
    category: urlSearch?.cat ?? 'all',
    formatFilter: urlSearch?.fmt ?? 'all',
    sortBy: urlSearch?.sort ?? 'smart',
    deep: false,
    page: urlSearch?.page ?? 1,
  });

  const { query, category, formatFilter, sortBy, deep, page } = filterState;

  const [suggestions, setSuggestions] = useState<SuggestionItem[]>([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [activeSuggestIdx, setActiveSuggestIdx] = useState(-1);

  const [results, setResults] = useState<SearchResultItem[]>([]);
  const [resultsCategory, setResultsCategory] = useState<string>('all');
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

  const searchAbortRef = useRef<AbortHandle | null>(null);
  const searchSeqRef = useRef(0);
  const suggestAbortRef = useRef<AbortHandle | null>(null);
  const prefetchAbortRef = useRef<AbortHandle | null>(null);
  const latestResultsRef = useRef<SearchResultItem[]>([]);
  latestResultsRef.current = results;
  const vaultUnlockedRef = useRef(vaultUnlocked);
  vaultUnlockedRef.current = vaultUnlocked;
  const lastInitialQueryRef = useRef<string>('');
  const lastUrlKeyRef = useRef<string>(buildUrlKey({}));

  // The grab toast clears itself; errors stay until dismissed.
  useEffect(() => {
    if (!grabNotice || /fail|error/i.test(grabNotice)) return;
    const t = window.setTimeout(() => setGrabNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [grabNotice]);

  const runSearch = useCallback(
    async (
      qText: string,
      cat: CategoryKey,
      deepFlag: boolean,
      targetPage = 1,
      fmt: FormatKey = formatFilter,
      sort: SortKey = sortBy,
      syncUrl = true,
    ) => {
      const trimmed = qText.trim();
      if (!trimmed) return;

      if (syncUrl) {
        const nextUrlState: SearchUrlState = { q: trimmed, cat, fmt, sort, page: targetPage };
        lastUrlKeyRef.current = buildUrlKey(nextUrlState);
        onSyncSearchParams?.(nextUrlState);
      }

      const prevSearch = searchAbortRef.current;
      prevSearch?.abort();
      const seq = ++searchSeqRef.current;

      onBeforeSearch?.(trimmed, cat);
      setSuggestOpen(false);
      setActiveSuggestIdx(-1);
      setSearching(true);
      setSearchError(null);
      setAiRanking(null);
      setAiError(null);
      setGrabNotice(null);

      if (prevSearch?.settled) {
        await prevSearch.settled;
        if (seq !== searchSeqRef.current) return;
      }

      let aborted = false;
      const req = dispatchReq(
        muuviesApi.endpoints.searchMedia.initiate(
          {
            query: trimmed,
            category: cat,
            format_filter: fmt,
            sort_by: sort,
            deep: deepFlag,
            page: targetPage,
            page_size: PAGE_SIZE,
          },
          { forceRefetch: true, subscribe: false },
        ),
      );
      const settled = req.then(
        () => {},
        () => {},
      );
      const handle: AbortHandle = {
        abort: () => {
          aborted = true;
          req.abort();
        },
        isAborted: () => aborted,
        settled,
      };
      searchAbortRef.current = handle;

      try {
        const res = await req.unwrap();
        if (handle.isAborted()) return;

        const isVaultOpen = vaultUnlockedRef.current;
        if (!isVaultOpen && cat === 'adult') return;

        const filtered = isVaultOpen
          ? res.results || []
          : (res.results || []).filter((r) => !isAdultCategory(r.category) && !r.preview_token);

        setResults(filtered);
        setResultsCategory((res.category || cat).toLowerCase());
        dispatch({ type: 'SET_PAGE', page: res.page || targetPage });
        setTotalPages(res.total_pages || 1);
        setTotalFound(isVaultOpen ? res.total_found ?? filtered.length : filtered.length);
        setAiRanking(res.ai_ranking ?? null);
        setHasSearched(true);
      } catch (err) {
        if (handle.isAborted()) return;
        const msg =
          err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
            ? err.message
            : 'Search failed.';
        setSearchError(msg);
      } finally {
        if (!handle.isAborted()) {
          setSearching(false);
        }
      }
    },
    [dispatchReq, formatFilter, sortBy, onBeforeSearch, onSyncSearchParams],
  );

  // Sync URL search params (initial load on /search?q=..., refresh, and Back/Forward)
  useEffect(() => {
    const incomingQ = (urlSearch?.q ?? '').trim();
    const incomingCat = urlSearch?.cat ?? 'all';
    const incomingFmt = urlSearch?.fmt ?? 'all';
    const incomingSort = urlSearch?.sort ?? 'smart';
    const incomingPage = urlSearch?.page && urlSearch.page > 1 ? urlSearch.page : 1;
    const incomingKey = buildUrlKey({
      q: incomingQ,
      cat: incomingCat,
      fmt: incomingFmt,
      sort: incomingSort,
      page: incomingPage,
    });
    if (incomingKey === lastUrlKeyRef.current) return;
    lastUrlKeyRef.current = incomingKey;

    dispatch({
      type: 'SET_FROM_URL',
      query: incomingQ,
      category: incomingCat,
      formatFilter: incomingFmt,
      sortBy: incomingSort,
      page: incomingPage,
    });

    if (incomingQ) {
      void runSearch(incomingQ, incomingCat, deep, incomingPage, incomingFmt, incomingSort, false);
    } else {
      searchSeqRef.current += 1;
      searchAbortRef.current?.abort();
      setSearching(false);
      setResults([]);
      setTotalFound(0);
      setTotalPages(0);
      setHasSearched(false);
      setAiRanking(null);
      setSearchError(null);
    }
  }, [urlSearch?.q, urlSearch?.cat, urlSearch?.fmt, urlSearch?.sort, urlSearch?.page, deep, runSearch]);

  // Run search automatically when initialQuery prop updates to a new non-empty value
  useEffect(() => {
    const trimmed = initialQuery.trim();
    if (trimmed && trimmed !== lastInitialQueryRef.current) {
      lastInitialQueryRef.current = trimmed;
      dispatch({ type: 'SET_QUERY', query: trimmed });
      void runSearch(trimmed, category, deep, 1);
    }
  }, [initialQuery, category, deep, runSearch]);

  // Security: when vaultUnlocked transitions to false, drop adult suggestions/results immediately.
  const prevVaultUnlockedRef = useRef(vaultUnlocked);
  useEffect(() => {
    const wasUnlocked = prevVaultUnlockedRef.current;
    prevVaultUnlockedRef.current = vaultUnlocked;
    if (vaultUnlocked) return;

    if (wasUnlocked && category === 'adult') {
      searchAbortRef.current?.abort();
      setSearching(false);
    }
    onVaultLockedCleanup?.(category === 'adult');
    setSuggestions((prev) => (prev.length === 0 ? prev : []));
    if (formatFilter === 'vr' || category === 'adult') {
      dispatch({ type: 'VAULT_LOCKED' });
    }
    if (category === 'adult') {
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
  }, [vaultUnlocked, category, formatFilter, onVaultLockedCleanup]);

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
      let aborted = false;
      const req = dispatchReq(
        muuviesApi.endpoints.suggestMedia.initiate(trimmed, {
          forceRefetch: true,
          subscribe: false,
        }),
      );
      const handle: AbortHandle = {
        abort: () => {
          aborted = true;
          req.abort();
        },
        isAborted: () => aborted,
      };
      suggestAbortRef.current = handle;

      req
        .unwrap()
        .then((items) => {
          if (handle.isAborted()) return;
          const safeItems = vaultUnlockedRef.current
            ? items
            : items.filter((s) => !isAdultCategory(s.category));
          setSuggestions(safeItems);
          setActiveSuggestIdx(-1);
        })
        .catch(() => {
          if (!handle.isAborted()) {
            setSuggestions([]);
          }
        });
    }, 150);

    return () => {
      window.clearTimeout(timer);
      suggestAbortRef.current?.abort();
    };
  }, [dispatchReq, query, vaultUnlocked]);

  // 180ms prefetch when navigating suggestions via arrow keys
  useEffect(() => {
    if (!suggestOpen || activeSuggestIdx < 0 || activeSuggestIdx >= suggestions.length) {
      return;
    }
    const target = suggestions[activeSuggestIdx];
    if (!target?.title) return;

    const timer = window.setTimeout(() => {
      prefetchAbortRef.current?.abort();
      const req = dispatchReq(
        muuviesApi.endpoints.searchMedia.initiate(
          {
            query: target.title,
            category,
            format_filter: formatFilter,
            sort_by: sortBy,
            deep,
            limit: 60,
            prefetch: true,
          },
          { subscribe: false },
        ),
      );
      prefetchAbortRef.current = {
        abort: () => req.abort(),
        isAborted: () => false,
      };
    }, 180);

    return () => {
      window.clearTimeout(timer);
      prefetchAbortRef.current?.abort();
    };
  }, [dispatchReq, activeSuggestIdx, suggestOpen, suggestions, category, formatFilter, sortBy, deep]);

  useEffect(() => {
    return () => {
      searchSeqRef.current += 1;
      searchAbortRef.current?.abort();
      suggestAbortRef.current?.abort();
      prefetchAbortRef.current?.abort();
    };
  }, []);

  const clearSearch = useCallback(() => {
    searchSeqRef.current += 1;
    searchAbortRef.current?.abort();
    lastUrlKeyRef.current = buildUrlKey({});
    onSyncSearchParams?.({});
    onClearSearch?.();
    setSearching(false);
    dispatch({ type: 'SET_QUERY', query: '' });
    setSuggestions([]);
    setSuggestOpen(false);
  }, [onClearSearch, onSyncSearchParams]);

  const handleRecommendOne = useCallback(async () => {
    if (category.toLowerCase() === 'adult' || results.length === 0 || aiLoading) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const res = await aiPickMutation({
        query: query.trim(),
        category,
        format_filter: formatFilter,
        candidates: results.slice(0, 15),
      }).unwrap();
      setAiRanking(res);
    } catch (err) {
      const msg =
        err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
          ? err.message
          : 'AI recommendation failed.';
      setAiError(msg);
    } finally {
      setAiLoading(false);
    }
  }, [aiPickMutation, category, results, aiLoading, query, formatFilter]);

  const handleQuickGrab = useCallback(
    async (item: SearchResultItem, stream = false) => {
      setGrabbingMap((prev) => ({ ...prev, [item.guid]: true }));
      setGrabNotice(null);
      try {
        const res = await quickGrabMutation({
          guid: item.guid,
          title: item.title,
          download_url: item.download_url,
          magnet_url: item.magnet_url,
          info_hash: item.info_hash,
          category: item.category || category,
          indexer: item.indexer,
          stream,
        }).unwrap();
        setGrabbedMap((prev) => ({ ...prev, [item.guid]: true }));
        if (stream && res.info_hash) {
          setGrabNotice(`Streaming "${item.title}". It downloads in order, so playback can start in a moment.`);
          onOpenPlayer(`qb:${res.info_hash.toLowerCase()}`, item.title);
        } else if (stream) {
          setGrabNotice(`Queued "${item.title}" in streaming mode. Open it from Downloads once it starts.`);
        } else {
          setGrabNotice(`Queued "${item.title}" via Quick Grab.`);
        }
      } catch (err) {
        const msg =
          err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
            ? err.message
            : 'Quick Grab failed.';
        setGrabNotice(msg);
      } finally {
        setGrabbingMap((prev) => ({ ...prev, [item.guid]: false }));
      }
    },
    [category, onOpenPlayer, quickGrabMutation],
  );

  const handleArrGrab = useCallback(
    async (item: SearchResultItem, fallbackCategory: string = resultsCategory) => {
      const rawCat = (item.category || '').trim();
      const effectiveCat = rawCat && rawCat.toLowerCase() !== 'other' ? rawCat : fallbackCategory;
      const target = resolveArrTarget(effectiveCat);
      const arrCategory = target === 'sonarr' ? 'TV Shows' : effectiveCat;
      setGrabbingMap((prev) => ({ ...prev, [item.guid]: true }));
      setGrabNotice(null);
      try {
        await arrGrabMutation({
          guid: item.guid,
          title: item.title,
          download_url: item.download_url,
          magnet_url: item.magnet_url,
          info_hash: item.info_hash,
          category: arrCategory,
          indexer: item.indexer,
          target,
        }).unwrap();
        setGrabbedMap((prev) => ({ ...prev, [item.guid]: true }));
        setGrabNotice(`Sent "${item.title}" to ${target}.`);
      } catch (err) {
        const msg =
          err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
            ? err.message
            : 'Arr Grab failed.';
        setGrabNotice(msg);
      } finally {
        setGrabbingMap((prev) => ({ ...prev, [item.guid]: false }));
      }
    },
    [arrGrabMutation, resultsCategory],
  );

  return {
    query,
    category,
    formatFilter,
    sortBy,
    deep,
    page,
    dispatch,
    suggestions,
    suggestOpen,
    setSuggestOpen,
    activeSuggestIdx,
    setActiveSuggestIdx,
    results,
    resultsCategory,
    totalPages,
    totalFound,
    hasSearched,
    searching,
    searchError,
    aiRanking,
    aiLoading,
    aiError,
    grabbingMap,
    grabbedMap,
    grabNotice,
    setGrabNotice,
    runSearch,
    clearSearch,
    handleRecommendOne,
    handleQuickGrab,
    handleArrGrab,
  };
}
