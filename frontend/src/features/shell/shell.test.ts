import { describe, expect, it } from 'vitest';
import { calcPlaybackPct, formatCountdown } from './shell';

describe('formatCountdown', () => {
  it('formats seconds as mm:ss and clamps negatives', () => {
    expect(formatCountdown(0)).toBe('00:00');
    expect(formatCountdown(65)).toBe('01:05');
    expect(formatCountdown(900)).toBe('15:00');
    expect(formatCountdown(-12)).toBe('00:00');
  });
});

describe('calcPlaybackPct', () => {
  it('uses explicit progress_pct when present', () => {
    expect(
      calcPlaybackPct({
        item_id: '1',
        title: 'Film',
        position_seconds: 10,
        duration_seconds: 100,
        progress_pct: 42.6,
        completed: false,
      }),
    ).toBe(43);
  });

  it('computes percentage from position and duration when progress_pct is absent', () => {
    expect(
      calcPlaybackPct({
        item_id: '2',
        title: 'Film',
        position_seconds: 45,
        duration_seconds: 180,
        completed: false,
      }),
    ).toBe(25);
  });
});
