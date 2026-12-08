import { describe, expect, it } from 'vitest';
import {
  isAdultCategory,
  isNonAdultRow,
  normalizeMediaLookupKey,
  normRes,
  releaseFacts,
  resolveArrTarget,
  seedHealth,
  splitReleaseTitle,
} from './release';

describe('normRes', () => {
  it('normalizes 4K/2160p/UHD variants', () => {
    expect(normRes('4K')).toBe('2160p');
    expect(normRes('UHD')).toBe('2160p');
    expect(normRes('2160p')).toBe('2160p');
  });

  it('normalizes 1080p/FHD, 720p, and 480p/SD variants', () => {
    expect(normRes('Full HD')).toBe('1080p');
    expect(normRes('FHD')).toBe('1080p');
    expect(normRes('720p')).toBe('720p');
    expect(normRes('SD')).toBe('480p');
  });
});

describe('splitReleaseTitle', () => {
  it('splits scene release title into readable name and technical tail', () => {
    const [name, tail] = splitReleaseTitle('Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.H.265-GRP');
    expect(name).toBe('Dune.Part.Two.2024');
    expect(tail).toBe('.2160p.WEB-DL.DDP5.1.H.265-GRP');
  });

  it('keeps original title intact when no technical token follows', () => {
    const [name, tail] = splitReleaseTitle('The Bear S03E01');
    expect(name).toBe('The Bear S03E01');
    expect(tail).toBe('');
  });
});

describe('seedHealth', () => {
  it('computes log-scale percentage and weak flag', () => {
    expect(seedHealth(0)).toEqual({ pct: 0, weak: true });
    expect(seedHealth(4).weak).toBe(true);
    expect(seedHealth(5).weak).toBe(false);
    expect(seedHealth(99)).toEqual({ pct: 100, weak: false });
    expect(seedHealth(500)).toEqual({ pct: 100, weak: false });
  });
});

function makeSearchItem(overrides: { guid: string; title: string; category: string } & Record<string, unknown>) {
  return {
    ai_pick: false,
    already_grabbed: false,
    can_grab: true,
    in_library: false,
    indexer: 'NZBgeek',
    leechers: 0,
    seeders: 1,
    size: 1024,
    size_formatted: '1 KB',
    ...overrides,
  };
}

describe('releaseFacts', () => {
  it('deduplicates resolution badges and formats facts line', () => {
    const line = releaseFacts(
      makeSearchItem({
        guid: 'g1',
        title: 'Test Movie',
        res: '4K 2160p',
        category: 'Movies',
        indexer: 'NZBgeek',
        badges: [
          { label: '4K UHD', color: 'gold' },
          { label: 'HDR', color: 'blue' },
          'HEVC' as never,
        ],
      }),
    );
    expect(line).toBe('2160p · Movies · NZBgeek · HDR · HEVC');
  });
});

describe('resolveArrTarget and adult category guards', () => {
  it('routes categories to radarr, sonarr, or whisparr', () => {
    expect(resolveArrTarget('Movies')).toBe('radarr');
    expect(resolveArrTarget('TV')).toBe('sonarr');
    expect(resolveArrTarget('Shows')).toBe('sonarr');
    expect(resolveArrTarget('Adult')).toBe('whisparr');
    expect(resolveArrTarget('xxx')).toBe('whisparr');
  });

  it('detects adult categories and non-adult rows accurately', () => {
    expect(isAdultCategory('XXX/HD')).toBe(true);
    expect(isAdultCategory('Movies/HD')).toBe(false);
    expect(
      isNonAdultRow(makeSearchItem({ guid: '1', title: 'Movie', category: 'Movies' }), 'all'),
    ).toBe(true);
    expect(
      isNonAdultRow(makeSearchItem({ guid: '2', title: 'Clip', category: 'XXX/HD' }), 'all'),
    ).toBe(false);
    expect(
      isNonAdultRow(makeSearchItem({ guid: '3', title: 'Movie', category: 'Movies' }), 'adult'),
    ).toBe(false);
  });
});

describe('normalizeMediaLookupKey', () => {
  it('strips scene tags and buckets by tv/movie/multi', () => {
    expect(normalizeMediaLookupKey('Severance.S02E01.1080p.ATVP.WEB-DL.mkv', 'TV')).toBe(
      'tv:severance',
    );
    expect(normalizeMediaLookupKey('Oppenheimer.2023.2160p.REMUX.HEVC.mkv', 'Movies')).toBe(
      'movie:oppenheimer 2023',
    );
  });
});
