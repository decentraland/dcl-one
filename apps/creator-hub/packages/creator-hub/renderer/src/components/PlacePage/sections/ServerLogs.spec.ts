import { describe, expect, it } from 'vitest';

import type { LogEntry } from '/@/lib/sceneInsights';

import { mergeLines } from './ServerLogs';

const line = (id: string, message: string): LogEntry => ({
  id,
  timestamp: '2026-12-21T08:59:58Z',
  level: 'info',
  source: 'scene',
  message,
  truncated: false,
});

describe('mergeLines', () => {
  it('should drop a line already shown, by its event id', () => {
    expect(mergeLines([line('a', 'new')], [line('a', 'old'), line('b', 'older')])).toEqual([
      line('a', 'new'),
      line('b', 'older'),
    ]);
  });

  it('should keep every line that has no event id', () => {
    const merged = mergeLines([line('', 'one')], [line('', 'two'), line('', 'three')]);

    expect(merged.map(entry => entry.message)).toEqual(['one', 'two', 'three']);
  });
});
