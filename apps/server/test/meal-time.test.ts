import { describe, expect, it } from 'vitest';
import { resolveMealTime } from '../src/meals/time';

describe('resolveMealTime', () => {
  it('reads the wall clock in the household time zone, whatever the process time zone is', () => {
    expect(resolveMealTime('2026-03-01', '18:30', 'Asia/Shanghai').toISOString()).toBe('2026-03-01T10:30:00.000Z');
    expect(resolveMealTime('2026-03-01', '18:30', 'UTC').toISOString()).toBe('2026-03-01T18:30:00.000Z');
  });

  it('keeps the calendar day across the UTC midnight boundary', () => {
    // 07:30 in Shanghai is still the previous day in UTC.
    expect(resolveMealTime('2026-03-01', '07:30', 'Asia/Shanghai').toISOString()).toBe('2026-02-28T23:30:00.000Z');
    expect(resolveMealTime('2026-12-31', '23:59', 'Asia/Shanghai').toISOString()).toBe('2026-12-31T15:59:00.000Z');
  });

  it('applies the offset in force on that date in a daylight-saving zone', () => {
    expect(resolveMealTime('2026-01-15', '12:00', 'America/New_York').toISOString()).toBe('2026-01-15T17:00:00.000Z');
    expect(resolveMealTime('2026-07-15', '12:00', 'America/New_York').toISOString()).toBe('2026-07-15T16:00:00.000Z');
  });

  it('rejects a local time that a daylight-saving change skips', () => {
    // 2026-03-08 02:30 never happens in New York: clocks jump from 02:00 to 03:00.
    expect(() => resolveMealTime('2026-03-08', '02:30', 'America/New_York'))
      .toThrow(expect.objectContaining({ status: 422, message: '开饭时间必须在餐次日期当天' }));
    expect(resolveMealTime('2026-03-08', '03:30', 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
  });

  it('rejects a date that is not on the calendar instead of rolling it over', () => {
    expect(() => resolveMealTime('2026-02-30', '12:00', 'Asia/Shanghai')).toThrow(expect.objectContaining({ status: 422 }));
  });
});
