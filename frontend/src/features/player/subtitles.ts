/** Subtitle helpers for the theater player: offset shifting, track choice, remembered language. */

import type { SubtitleTrack } from '@/types/api';

function parseTimestampSeconds(ts: string): number {
  const clean = ts.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  return Number(clean) || 0;
}

function formatVttTimestamp(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = Math.floor(clamped % 60);
  const ms = Math.round((clamped - Math.floor(clamped)) * 1000);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const pad3 = (n: number) => String(n).padStart(3, '0');
  return `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)}.${pad3(ms)}`;
}

export function buildShiftedVtt(rawText: string, offsetSeconds: number): string {
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  const out: string[] = [];
  const hasHeader = lines[0]?.trim().startsWith('WEBVTT');
  if (!hasHeader) {
    out.push('WEBVTT', '');
  }

  // Hours are optional in WebVTT (ffmpeg writes `mm:ss.mmm` for the first hour).
  const timeRangeRe = /^((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})(.*)$/;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(timeRangeRe);
    if (match) {
      const start = parseTimestampSeconds(match[1]) + offsetSeconds;
      const end = parseTimestampSeconds(match[2]) + offsetSeconds;
      out.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(Math.max(start, end))}${match[3] || ''}`);
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

const SUBTITLE_PREF_KEY = 'muuvies.subtitleLanguage';

// The remembered subtitle language is a per-viewer convenience: storage can be
// unavailable (private window, blocked site data) and the player must not care.
export function readSubtitlePref(): string | null {
  try {
    return window.localStorage.getItem(SUBTITLE_PREF_KEY);
  } catch {
    return null;
  }
}

export function writeSubtitlePref(value: string): void {
  try {
    window.localStorage.setItem(SUBTITLE_PREF_KEY, value);
  } catch {
    /* ignore */
  }
}

/** Best track for a remembered language: full subtitles before SDH, never forced-only tracks. */
export function pickSubtitleTrack(tracks: SubtitleTrack[], language: string): SubtitleTrack | undefined {
  const usable = tracks.filter((t) => t.language === language && t.status !== 'failed' && !t.forced);
  return usable.find((t) => !t.sdh) ?? usable[0];
}

export function subtitleOptionLabel(track: SubtitleTrack): string {
  if (track.status === 'extracting') return `${track.label} (${Math.round(track.progress ?? 0)}% ready)`;
  if (track.status === 'queued') return `${track.label} (preparing)`;
  if (track.status === 'failed') return `${track.label} (unavailable)`;
  return track.label;
}
