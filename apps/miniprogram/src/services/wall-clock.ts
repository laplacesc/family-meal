export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

// Android's miniprogram JS engine ships without `Intl`, so fixed-offset zones are resolved by table.
const FIXED_OFFSET_MINUTES: Record<string, number> = {
  'Asia/Shanghai': 480,
  'Asia/Chongqing': 480,
  'Asia/Harbin': 480,
  'Asia/Urumqi': 360,
  'Asia/Hong_Kong': 480,
  'Asia/Macau': 480,
  'Asia/Taipei': 480,
  'Asia/Singapore': 480,
  'Asia/Tokyo': 540,
  'Asia/Seoul': 540,
  UTC: 0,
  'Etc/UTC': 0,
};

function intlWallClock(instant: number, timezone: string): WallClock | null {
  if (typeof Intl === 'undefined' || typeof Intl.DateTimeFormat?.prototype.formatToParts !== 'function') return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(instant);
    const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)?.value);
    return { year: value('year'), month: value('month'), day: value('day'), hour: value('hour'), minute: value('minute') };
  } catch {
    return null; // engines without time zone data reject `timeZone`
  }
}

/**
 * The wall clock in the household timezone, independent of the device's timezone. Without `Intl`, an
 * unknown zone falls back to the device offset, which is the household's for families in one place.
 */
export function wallClock(instant: number, timezone: string): WallClock {
  const viaIntl = intlWallClock(instant, timezone);
  if (viaIntl) return viaIntl;
  const offset = FIXED_OFFSET_MINUTES[timezone] ?? -new Date(instant).getTimezoneOffset();
  const shifted = new Date(instant + offset * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}
