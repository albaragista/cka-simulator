import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shanghaiToday,
  activeDaySet,
  minutesByDay,
  longestStreak,
  currentStreak,
  totalMinutes,
  recentDays,
  type ActivityDay,
} from '../src/lib/attendance.ts';

test('shanghaiToday formats a UTC instant as Asia/Shanghai date', () => {
  // 2026-01-15 20:00 UTC is 2026-01-16 04:00 in Shanghai.
  assert.equal(shanghaiToday(new Date('2026-01-15T20:00:00Z')), '2026-01-16');
  // 2026-01-15 15:00 UTC is still 2026-01-15 23:00 in Shanghai.
  assert.equal(shanghaiToday(new Date('2026-01-15T15:00:00Z')), '2026-01-15');
});

test('activeDaySet and minutesByDay reflect per-day totals', () => {
  const days: ActivityDay[] = [
    { date: '2026-01-01', minutes: 30 },
    { date: '2026-01-03', minutes: 45 },
  ];
  assert.deepEqual([...activeDaySet(days)].sort(), ['2026-01-01', '2026-01-03']);
  assert.equal(minutesByDay(days).get('2026-01-03'), 45);
  assert.equal(minutesByDay(days).get('2026-01-02'), undefined);
});

test('longestStreak counts runs of consecutive active days', () => {
  assert.equal(longestStreak([]), 0);
  const days: ActivityDay[] = [
    { date: '2026-01-01', minutes: 10 },
    { date: '2026-01-02', minutes: 10 },
    { date: '2026-01-03', minutes: 10 },
    // gap
    { date: '2026-01-06', minutes: 10 },
    { date: '2026-01-07', minutes: 10 },
  ];
  assert.equal(longestStreak(days), 3);
});

test('currentStreak is tolerant of today having no activity yet', () => {
  const days: ActivityDay[] = [
    { date: '2026-01-04', minutes: 10 },
    { date: '2026-01-05', minutes: 10 },
  ];
  // Today is the last active day.
  assert.equal(currentStreak(days, '2026-01-05'), 2);
  // Today has no activity yet but yesterday does -> streak still counts.
  assert.equal(currentStreak(days, '2026-01-06'), 2);
  // A full day passed with no activity -> broken.
  assert.equal(currentStreak(days, '2026-01-07'), 0);
});

test('currentStreak returns 0 for empty history', () => {
  assert.equal(currentStreak([], '2026-01-05'), 0);
});

test('totalMinutes sums the daily minutes', () => {
  const days: ActivityDay[] = [
    { date: '2026-01-01', minutes: 20 },
    { date: '2026-01-02', minutes: 35 },
  ];
  assert.equal(totalMinutes(days), 55);
  assert.equal(totalMinutes([]), 0);
});

test('recentDays returns the trailing window oldest-first, zero-filled', () => {
  const days: ActivityDay[] = [
    { date: '2026-01-04', minutes: 10 },
    { date: '2026-01-06', minutes: 30 },
  ];
  const out = recentDays(days, '2026-01-06', 5);
  assert.deepEqual(
    out.map((d) => d.date),
    ['2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05', '2026-01-06'],
  );
  assert.deepEqual(
    out.map((d) => d.minutes),
    [0, 0, 10, 0, 30],
  );
});
