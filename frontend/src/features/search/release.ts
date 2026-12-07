import type { MediaPreviewInfo, PreviewImageItem, SearchResultItem } from '@/types/api';
import type { CategoryKey, FormatKey, LightboxImageItem, SortKey } from './types';

export const CATEGORIES: Array<{ key: CategoryKey; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'movies', label: 'Movies' },
  { key: 'tv', label: 'TV' },
  { key: 'adult', label: 'Adult' },
];

export const FORMAT_OPTIONS: Array<{ key: FormatKey; label: string; adultOnly?: boolean }> = [
  { key: 'all', label: 'Any format' },
  { key: '2160p', label: '4K' },
  { key: '1080p', label: '1080p' },
  { key: '720p', label: '720p' },
  { key: '480p', label: '480p' },
  { key: 'mp4', label: 'MP4' },
  { key: 'hevc', label: 'HEVC' },
  { key: 'vr', label: 'VR', adultOnly: true },
];

export const SORT_OPTIONS: Array<{ key: SortKey; label: string }> = [
  { key: 'smart', label: 'Smart rank' },
  { key: 'seeders', label: 'Most seeders' },
  { key: 'size_desc', label: 'Largest' },
  { key: 'size_asc', label: 'Smallest' },
  { key: 'newest', label: 'Newest' },
];

export const PAGE_SIZE = 20;
export const ZOOM_LEVELS = [1, 1.5, 2, 3] as const;

// One muted line of release facts: resolution, type, indexer, then quality badges
// with the resolution duplicates ("4K UHD" next to "2160p") dropped.
export function normRes(v: string): string {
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

export function splitReleaseTitle(title: string): [string, string] {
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
export function seedHealth(seeders?: number): { pct: number; weak: boolean } {
  const s = typeof seeders === 'number' && seeders > 0 ? seeders : 0;
  return { pct: Math.min(100, Math.round((Math.log10(s + 1) / 2) * 100)), weak: s < 5 };
}

export function releaseFacts(item: SearchResultItem): string {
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

export function isAdultCategory(cat?: string | null): boolean {
  // Prowlarr names include "XXX/HD", "XXX/Other" etc., not just "XXX".
  const c = (cat || '').trim().toLowerCase();
  return c.includes('adult') || c.includes('xxx');
}

export function resolveArrTarget(cat?: string | null): 'sonarr' | 'whisparr' | 'radarr' {
  const c = (cat || '').trim().toLowerCase();
  if (c === 'tv' || c === 'shows' || c === 'series') return 'sonarr';
  if (c === 'adult' || c === 'xxx') return 'whisparr';
  return 'radarr';
}

export function isEditableElement(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export function normalizeMediaLookupKey(rawTitle: string, cat?: string | null): string {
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

export function isNonAdultRow(item: SearchResultItem, activeCat: CategoryKey): boolean {
  if (activeCat === 'adult') return false;
  if (item.is_adult || item.preview_token || isAdultCategory(item.category)) return false;
  return true;
}

export function adultToLightboxImages(imgs: PreviewImageItem[]): LightboxImageItem[] {
  return imgs.map((img) => ({
    key: img.id,
    src: `/api/vault/x/preview/img/${encodeURIComponent(img.id)}`,
    role: img.role,
  }));
}

export function mediaToLightboxImages(media: MediaPreviewInfo): LightboxImageItem[] {
  return (media.frames || []).map((frame, i) => ({
    key: frame,
    src: `/api/media/preview/img/${encodeURIComponent(frame)}?size=w780`,
    role: i === 0 ? 'cover' : 'shot',
  }));
}

export function formatMediaSub(media: MediaPreviewInfo): string {
  const parts: string[] = [];
  if (media.year) parts.push(media.year);
  if (typeof media.rating === 'number' && media.rating > 0) parts.push(`★ ${media.rating.toFixed(1)}`);
  parts.push(media.media_type === 'tv' ? 'TV Series' : 'Movie');
  return parts.join(' · ');
}
