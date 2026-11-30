import { afterEach, describe, expect, it, vi } from 'vitest';
import { mealTime } from '../src/pages/meal/shared';
import { wallClock } from '../src/services/wall-clock';

// 2026-11-30 16:05 UTC is 2026-12-01 00:05 in Shanghai.
const instant = Date.parse('2026-11-30T16:05:00Z');

describe('wallClock', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the household timezone through Intl when available', () => {
    expect(wallClock(instant, 'Asia/Shanghai')).toEqual({ year: 2026, month: 12, day: 1, hour: 0, minute: 5 });
  });

  it('works on engines without Intl, as on Android', () => {
    vi.stubGlobal('Intl', undefined);
    expect(wallClock(instant, 'Asia/Shanghai')).toEqual({ year: 2026, month: 12, day: 1, hour: 0, minute: 5 });
    expect(mealTime('2026-11-30T10:30:00Z', 'Asia/Shanghai')).toBe('18:30');
  });
});
