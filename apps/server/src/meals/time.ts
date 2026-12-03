import { ERROR_CODES } from '@family-meal/shared';
import { AppError } from '../errors';

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall clock of `instant` in `timezone`, expressed as if it were UTC, in epoch milliseconds. */
function wallClockAsUtc(instant: number, timezone: string): number {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formatters.set(timezone, formatter);
  }
  const part = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
}

/**
 * Interprets `date` (`YYYY-MM-DD`) and `time` (`HH:MM`) as a wall clock in the household timezone, independently of the
 * server process timezone. 422 when that wall-clock time does not exist: a date that is not on the calendar, or a time
 * skipped by a daylight-saving change. Computed here rather than in SQL because CONVERT_TZ needs time zone tables
 * loaded into the server.
 */
export function resolveMealTime(date: string, time: string, timezone: string): Date {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const local = Date.UTC(year!, month! - 1, day!, hour!, minute!);
  // Date.UTC rolls 02-30 over into March; the round trip below would then agree with itself, so check the parts.
  const fields = new Date(local);
  const onCalendar = fields.getUTCFullYear() === year && fields.getUTCMonth() === month! - 1 && fields.getUTCDate() === day &&
    fields.getUTCHours() === hour && fields.getUTCMinutes() === minute;
  // The offset is looked up at the first guess, then again at the corrected instant, which settles it near a change.
  const first = local - (wallClockAsUtc(local, timezone) - local);
  const instant = local - (wallClockAsUtc(first, timezone) - first);
  if (!onCalendar || Number.isNaN(instant) || wallClockAsUtc(instant, timezone) !== local) {
    throw new AppError(422, ERROR_CODES.VALIDATION_FAILED, '开饭时间必须在餐次日期当天');
  }
  return new Date(instant);
}
