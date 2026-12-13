/**
 * Dashboard stats overview — four minimalist tiles (attendance, labs, study
 * path, exam trend). Purely presentational; the numbers are derived in
 * `lib/stats.ts` and handed in via props.
 */

import type { MainStats } from '../lib/stats.ts';

interface StatsStripProps {
  stats: MainStats;
  /** Attendance numbers lifted from the attendance data. */
  attendance: { current: number; longest: number; totalMinutes: number };
}

function formatMinutes(mins: number): string {
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function StatsStrip({ stats, attendance }: StatsStripProps) {
  return (
    <div className="grid animate-enter gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {/* Attendance */}
      <Tile label="Attendance">
        <Value value={String(attendance.current)} unit={attendance.current === 1 ? 'day' : 'days'} accent={attendance.current > 0} />
        <Sub>{`longest ${attendance.longest} · ${formatMinutes(attendance.totalMinutes)}`}</Sub>
      </Tile>

      {/* Labs */}
      <Tile label="Labs">
        <Value value={`${stats.completedExercises}/${stats.totalExercises}`} />
        <Sub>
          {stats.totalExercises > 0
            ? `${Math.round((stats.completedExercises / stats.totalExercises) * 100)}% exercise coverage`
            : 'no exercises available'}
        </Sub>
        <Sub>
          {stats.labsAttempted > 0
            ? `${stats.attemptsPassed}/${stats.labsAttempted} passed attempts (${stats.passRate}%)`
            : 'no attempts yet'}
        </Sub>
        <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-track">
          <div
            className="h-full rounded-full bg-green transition-[width] duration-500"
            style={{ width: `${stats.totalExercises > 0 ? (stats.completedExercises / stats.totalExercises) * 100 : 0}%` }}
          />
        </div>
      </Tile>

      {/* Study path */}
      <Tile label="Study path">
        {stats.activePath ? (
          <>
            <Value value={stats.activePath.title} />
        <Sub>{`${stats.activePath.done}/${stats.activePath.total} required exercises · ${stats.activePath.percent}% coverage`}</Sub>
            <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-track">
              <div
                className="h-full rounded-full bg-green transition-[width] duration-500"
                style={{ width: `${stats.activePath.percent}%` }}
              />
            </div>
          </>
        ) : (
          <>
            <Value value="—" />
            <Sub>no active path</Sub>
          </>
        )}
      </Tile>

      {/* Exam trend */}
      <Tile label="Exam trend">
        {stats.examScoresLast5.length > 0 ? (
          <>
            <Value value={`${stats.examScoresLast5[stats.examScoresLast5.length - 1]}%`} accent />
            <Sparkline values={stats.examScoresLast5} />
          </>
        ) : (
          <>
            <Value value="—" />
            <Sub>no exams yet</Sub>
          </>
        )}
      </Tile>
    </div>
  );
}

function Tile({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-card border border-ink-line bg-ink-2 p-3.5">
      <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-inv-muted">{label}</p>
      <div className="mt-1.5">{children}</div>
    </div>
  );
}

function Value({ value, unit, accent }: { value: string; unit?: string; accent?: boolean }) {
  return (
    <p className="truncate font-mono text-[22px] font-semibold leading-none">
      <span className={accent ? 'text-green' : 'text-inv'}>{value}</span>
      {unit ? <span className="ml-1 text-[13px] font-normal text-inv-muted">{unit}</span> : null}
    </p>
  );
}

function Sub({ children }: { children: React.ReactNode }) {
  return <p className="mt-1.5 truncate text-[11.5px] text-inv-muted">{children}</p>;
}

/** Tiny inline area sparkline for the last exam scores (oldest -> newest). */
function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const w = 100;
  const h = 30;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const coords = values.map((v, i) => {
    const x = (i / (values.length - 1)) * w;
    const y = h - ((v - min) / range) * (h - 6) - 3;
    return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)) };
  });
  const points = coords.map((p) => `${p.x},${p.y}`).join(' ');
  const areaPoints = `0,${h} ${points} ${w},${h}`;
  const last = coords[coords.length - 1]!;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="mt-1.5 h-8 w-full text-accent" aria-hidden>
      <polygon points={areaPoints} fill="currentColor" fillOpacity={0.12} />
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx={last.x} cy={last.y} r={2.2} fill="currentColor" />
    </svg>
  );
}
