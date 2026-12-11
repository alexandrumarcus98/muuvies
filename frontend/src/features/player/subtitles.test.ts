import { describe, expect, it } from 'vitest';
import type { SubtitleTrack } from '@/types/api';
import { buildShiftedVtt, pickSubtitleTrack, subtitleOptionLabel } from './subtitles';

function track(partial: Partial<SubtitleTrack>): SubtitleTrack {
  return {
    id: 'e2',
    label: 'English · built-in',
    language: 'en',
    source: 'embedded',
    sdh: false,
    forced: false,
    status: 'ready',
    progress: null,
    url: '/api/stream/subtitles/t/e2.vtt',
    ...partial,
  };
}

describe('buildShiftedVtt', () => {
  it('shifts cues with and without an hours part', () => {
    const vtt = 'WEBVTT\n\n00:01.000 --> 00:02.500\nHi\n\n01:00:03.000 --> 01:00:04.000 line:90%\nBye\n';
    const out = buildShiftedVtt(vtt, 1.5);
    expect(out).toContain('00:00:02.500 --> 00:00:04.000\nHi');
    expect(out).toContain('01:00:04.500 --> 01:00:05.500 line:90%');
  });

  it('adds a header and converts SRT commas', () => {
    const out = buildShiftedVtt('1\r\n00:00:01,000 --> 00:00:02,000\r\nHi\r\n', -0.5);
    expect(out.startsWith('WEBVTT\n\n')).toBe(true);
    expect(out).toContain('00:00:00.500 --> 00:00:01.500');
  });
});

describe('pickSubtitleTrack', () => {
  it('prefers full subtitles over SDH and never picks forced or failed tracks', () => {
    const tracks = [
      track({ id: 'e3', sdh: true }),
      track({ id: 'e4', forced: true }),
      track({ id: 'e2' }),
      track({ id: 'f0', language: 'ro', source: 'file' }),
    ];
    expect(pickSubtitleTrack(tracks, 'en')?.id).toBe('e2');
    expect(pickSubtitleTrack(tracks, 'ro')?.id).toBe('f0');
    expect(pickSubtitleTrack([track({ status: 'failed' })], 'en')).toBeUndefined();
    expect(pickSubtitleTrack(tracks, 'de')).toBeUndefined();
  });
});

describe('subtitleOptionLabel', () => {
  it('shows extraction progress', () => {
    expect(subtitleOptionLabel(track({ status: 'extracting', progress: 41.9 }))).toBe('English · built-in (42% ready)');
    expect(subtitleOptionLabel(track({}))).toBe('English · built-in');
  });
});
