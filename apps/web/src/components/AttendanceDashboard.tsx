import { useMemo } from 'react';

import {
  calendarGrid,
  currentStreak,
  longestStreak,
  shanghaiToday,
  totalMinutes,
  type ActivityDay,
} from '../lib/attendance';

import { Collapsible } from './Collapsible.tsx';

/** Format a total minute count as a compact human string. */
function formatMinutes(mins: number): string {
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** Compact `Mon YYYY` label from a `YYYY-MM-DD` string (UTC-safe parse). */
function monthLabel(date: string): string {
  const [y, m] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    year: 'numeric',
  }).format(new Date(Date.UTC(y!, (m ?? 1) - 1, 1)));
}

interface AttendanceDashboardProps {
  days: ActivityDay[];
  loading: boolean;
  inline?: boolean;
}

/** Calm 4-level green intensity scale (opacity steps, not harsh fills). */
const HEAT_BG = [
  'bg-ink-3/50',
  'bg-green/25',
  'bg-green/50',
  'bg-green/85',
];

/**
 * SPEC 1: study attendance rendered as a calm, collapsible TWO-PANEL section —
 * a calendar heatmap on the left and a streak/total summary on the right — so
 * the dashboard does not grow into one long mixed card. Timezone-aware: all day
 * math is anchored to Asia/Shanghai.
 *
 * Collapsed by default to keep the dashboard's first viewport calm; the two
 * panels stay complementary once opened. Stacks on narrow screens.
 */
export function AttendanceDashboard({ days, loading, inline = false }: AttendanceDashboardProps) {
  const today = useMemo(() => shanghaiToday(), []);
  const current = useMemo(() => currentStreak(days, today), [days, today]);
  const longest = useMemo(() => longestStreak(days), [days]);
  const total = useMemo(() => totalMinutes(days), [days]);
  const grid = useMemo(() => calendarGrid(days, today, 35), [days, today]);
  const maxMinutes = useMemo(
    () => days.reduce((max, d) => Math.max(max, d.minutes), 0),
    [days],
  );

  const summary =
    days.length === 0
      ? 'No study days yet'
      : `${current} day${current === 1 ? '' : 's'} streak · ${formatMinutes(total)}`;

  const body = loading ? (
        <p className="font-mono text-[12.5px] text-inv-muted">Loading attendance…</p>
      ) : (
        <div className="grid gap-6 lg:grid-cols-2 lg:divide-x lg:divide-ink-line">
          {/* LEFT panel: the recent-window calendar heatmap. */}
          <div className={days.length > 0 ? 'lg:pr-6' : ''}>
            <div className="mb-3 flex items-baseline justify-between">
              <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-inv-muted">
                Last 5 weeks
              </p>
              <p className="font-mono text-[11px] text-inv-muted">Asia/Shanghai</p>
            </div>
            {days.length === 0 ? (
              <p className="text-[12.5px] text-inv-muted">
                No study days yet. Grade a lab or submit an exam to start a streak.
              </p>
            ) : (
              <>
                <div className="grid grid-cols-7 gap-[4px]">
                  {/* Weekday header row: Sun..Sat matching calendarGrid column order */}
                  {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((w, i) => (
                    <div
                      key={`hdr-${i}`}
                      className="pb-1 text-center font-mono text-[10px] text-inv-muted"
                      aria-hidden
                    >
                      {w}
                    </div>
                  ))}
                  {grid.map((cell, i) =>
                    cell === null ? (
                      <div key={`pad-${i}`} aria-hidden />
                    ) : (
                      <HeatCell key={cell.date} day={cell} maxMinutes={maxMinutes} />
                    ),
                  )}
                </div>
                <div className="mt-4 flex items-center justify-end gap-1.5">
                  <span className="mr-1 font-mono text-[10px] text-inv-muted">Less</span>
                  {[0, 1, 2, 3].map((lvl) => (
                    <span
                      key={`legend-${lvl}`}
                      aria-hidden
                      className={`size-[9px] rounded-[2px] ${HEAT_BG[lvl]}`}
                    />
                  ))}
                  <span className="ml-1 font-mono text-[10px] text-inv-muted">More</span>
                </div>
              </>
            )}
            <p className="mt-3 font-mono text-[11px] text-inv-muted">
              {monthLabel(today)}
            </p>
          </div>

          {/* RIGHT panel: streak + total summary numerals. */}
          <div className="flex flex-col justify-center gap-6 lg:pl-6">
            <Stat
              label="Current streak"
              value={String(current)}
              unit={current === 1 ? 'day' : 'days'}
              accent={current > 0}
            />
            <Stat
              label="Longest streak"
              value={String(longest)}
              unit={longest === 1 ? 'day' : 'days'}
            />
            <Stat label="Total study time" value={formatMinutes(total)} unit="" />
          </div>
        </div>
      );

  if (inline) {
    return (
      <section aria-label="Attendance" className="rounded-lg border border-ink-line bg-ink-2 p-5">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-mono text-[11px] uppercase tracking-[0.14em] text-inv-muted">Attendance</h2>
          <span className="font-mono text-[11.5px] text-inv-muted">{summary}</span>
        </div>
        {body}
      </section>
    );
  }

  return (
    <Collapsible title="Attendance" summary={summary}>
      {body}
    </Collapsible>
  );
}

function Stat({
  label,
  value,
  unit,
  accent,
}: {
  label: string;
  value: string;
  unit: string;
  accent?: boolean;
}) {
  return (
    <div>
      <p className="text-[10.5px] font-medium uppercase tracking-[0.14em] text-inv-muted">
        {label}
      </p>
      <p className="mt-2 font-mono text-[26px] font-light leading-none tracking-tight">
        <span className={accent ? 'text-green' : 'text-inv'}>{value}</span>
        {unit ? (
          <span className="ml-1.5 text-[13px] font-normal tracking-normal text-inv-muted">
            {unit}
          </span>
        ) : null}
      </p>
    </div>
  );
}

function HeatCell({ day, maxMinutes }: { day: ActivityDay; maxMinutes: number }) {
  const isActive = day.minutes > 0;
  const level = isActive && maxMinutes > 0
    ? Math.min(3, Math.ceil((day.minutes / maxMinutes) * 3))
    : 0;
  const dayNum = day.date.slice(8, 10);
  return (
    <div
      role="img"
      aria-label={`${day.date}: ${formatMinutes(day.minutes)} studied`}
      title={`${day.date} — ${formatMinutes(day.minutes)}`}
      className={`relative grid aspect-square place-items-center rounded-[3px] transition duration-150 hover:scale-110 hover:brightness-125 ${HEAT_BG[level]}`}
    >
      <span
        className={`font-mono text-[9.5px] ${
          level >= 2 ? 'text-ink/80' : 'text-inv-muted/80'
        }`}
      >
        {dayNum}
      </span>
    </div>
  );
}
