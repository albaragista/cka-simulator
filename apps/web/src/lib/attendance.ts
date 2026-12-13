/**
 * Pure derivation of attendance streaks and daily study time from the
 * backend's per-day activity (`GET /api/attendance`). A day is active only when
 * an attempt was graded on it; minutes are the summed attempt durations.
 */

/** A calendar day with its tracked study minutes. */
export interface ActivityDay {
  /** `YYYY-MM-DD` in Asia/Shanghai. */
  date: string;
  minutes: number;
}

/** Today's `YYYY-MM-DD` in Asia/Shanghai (the app's fixed attendance timezone). */
export function shanghaiToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function datePlusDays(date: string, delta: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

/** Map of `date -> minutes` for the given days. */
export function minutesByDay(days: ActivityDay[]): Map<string, number> {
  return new Map(days.map((d) => [d.date, d.minutes]));
}

/** The set of dates with at least one graded attempt. */
export function activeDaySet(days: ActivityDay[]): Set<string> {
  return new Set(days.map((d) => d.date));
}

/**
 * Longest run of consecutive active days. Empty history → 0.
 */
export function longestStreak(days: ActivityDay[]): number {
  const active = activeDaySet(days);
  let best = 0;
  for (const day of active) {
    // Only start counting at the beginning of a run (previous day inactive).
    if (active.has(datePlusDays(day, -1))) continue;
    let len = 1;
    while (active.has(datePlusDays(day, len))) len++;
    if (len > best) best = len;
  }
  return best;
}

/**
 * Current streak as of `today`. Tolerant: if today has no activity yet, the
 * streak that ended yesterday still counts (the day isn't over). If neither
 * today nor yesterday is active, the streak is broken → 0.
 */
export function currentStreak(days: ActivityDay[], today: string): number {
  const active = activeDaySet(days);
  if (active.size === 0) return 0;
  // Anchor to today if active, else yesterday (today still in progress).
  let anchor: string;
  if (active.has(today)) anchor = today;
  else if (active.has(datePlusDays(today, -1))) anchor = datePlusDays(today, -1);
  else return 0;
  let streak = 1;
  while (active.has(datePlusDays(anchor, -streak))) streak++;
  return streak;
}

/** Total tracked study minutes across all days. */
export function totalMinutes(days: ActivityDay[]): number {
  return days.reduce((sum, d) => sum + d.minutes, 0);
}

/** The last `n` calendar days ending at `today`, oldest first, with minutes. */
export function recentDays(
  days: ActivityDay[],
  today: string,
  n: number,
): ActivityDay[] {
  const byDay = minutesByDay(days);
  const out: ActivityDay[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const date = datePlusDays(today, -i);
    out.push({ date, minutes: byDay.get(date) ?? 0 });
  }
  return out;
}

/**
 * `recentDays` plus leading `null` padding cells so the first day lands in its
 * true weekday column (Sun=0..Sat=6). The result lays out directly into a
 * 7-column calendar grid.
 */
export function calendarGrid(
  days: ActivityDay[],
  today: string,
  n: number,
): (ActivityDay | null)[] {
  const first = datePlusDays(today, -(n - 1));
  const [y, m, d] = first.split('-').map(Number);
  const leading = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  const pad: (ActivityDay | null)[] = new Array(leading).fill(null);
  return [...pad, ...recentDays(days, today, n)];
}
