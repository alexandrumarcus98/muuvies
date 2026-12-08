import { describe, expect, it } from 'vitest';
import {
  detectQueueResolution,
  formatDurationLabel,
  matchesQueueQuery,
} from './queue';

describe('detectQueueResolution', () => {
  it('detects 4K, 1080p, 720p, 480p, and VR', () => {
    expect(detectQueueResolution('Movie_2025_2160p_WEB')).toEqual({
      key: '2160p',
      label: '4K UHD',
    });
    expect(detectQueueResolution('Movie.1080p.BluRay')).toEqual({
      key: '1080p',
      label: '1080p',
    });
    expect(detectQueueResolution('Show.720p.HDTV')).toEqual({
      key: '720p',
      label: '720p',
    });
    expect(detectQueueResolution('Clip.DVDRip.x264')).toEqual({
      key: '480p',
      label: '480p',
    });
    expect(detectQueueResolution('Scene_VR180_SBS')).toEqual({
      key: 'vr',
      label: 'VR',
    });
    expect(detectQueueResolution('Unknown.Release')).toEqual({
      key: null,
      label: null,
    });
  });
});

describe('formatDurationLabel', () => {
  it('formats durations with or without hours', () => {
    expect(formatDurationLabel(0)).toBe('0:00');
    expect(formatDurationLabel(65)).toBe('1:05');
    expect(formatDurationLabel(3661)).toBe('1:01:01');
    expect(formatDurationLabel(-5)).toBe('0:00');
  });
});

describe('matchesQueueQuery', () => {
  const item = {
    hash: 'abc',
    name: 'Dune_Part_Two_2024_2160p_REMUX',
    size: 45_000_000_000,
    size_formatted: '42 GB',
    progress: 55,
    state: 'downloading',
    category: 'movies',
    download_speed: 1024,
    download_speed_formatted: '1 KB/s',
    upload_speed: 0,
    upload_speed_formatted: '0 B/s',
    eta_seconds: 120,
    eta_formatted: '2m',
    seeds: 10,
    peers: 2,
    streaming: false,
  };

  it('matches tokens against normalized name, category, state, and resolution aliases', () => {
    const res = detectQueueResolution(item.name);
    expect(matchesQueueQuery(item, ['dune', '4k'], res)).toBe(true);
    expect(matchesQueueQuery(item, ['downloading', 'movies'], res)).toBe(true);
    expect(matchesQueueQuery(item, ['1080p'], res)).toBe(false);
    expect(matchesQueueQuery(item, [], res)).toBe(true);
  });
});
