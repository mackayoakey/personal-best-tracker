// stats.js — pure logic for the Stats page (V42). No DOM, no network.
// An "exercise day" is any day with a Best attempt, an exercise session, a Strava run or ride (passed in), or a day
// marked by hand with Log → Retroactive Exercise (data.exerciseDays).

import * as core from './core.js';

const DAY_MS = 86400000;

// ---------- retroactive exercise days ----------

export function manualDays(data) {
  return new Set(Array.isArray(data.exerciseDays) ? data.exerciseDays.filter(core.isISODate) : []);
}

// Marks (on = true) or unmarks a day. Returns false when nothing changed.
export function setManualDay(data, date, on) {
  const days = manualDays(data);
  if (days.has(date) === on) return false;
  if (on) days.add(date);
  else days.delete(date);
  data.exerciseDays = [...days].sort();
  return true;
}

// Days with something logged in the app itself (so unmarking a retroactive day can't remove them).
export function loggedDays(data) {
  return core.loggedDates(data);
}

export function exerciseDates(data, extra = []) {
  const out = new Set(core.loggedDates(data));
  for (const d of manualDays(data)) out.add(d);
  for (const d of extra) if (core.isISODate(d)) out.add(d);
  return out;
}

// ---------- the days goal ----------

export function dayGoal(data, year) {
  const n = Number(data.dayGoals?.[String(year)]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function setDayGoal(data, year, goal) {
  const goals = { ...(data.dayGoals ?? {}) };
  if (goal == null) delete goals[String(year)];
  else goals[String(year)] = goal;
  data.dayGoals = goals;
  if (goal == null) setDayGoalStart(data, year, null);
}

// Optional start date for a year's goal (V43), for a goal started partway through the year. null means January 1.
export function dayGoalStart(data, year) {
  const d = data.dayGoalStarts?.[String(year)];
  return core.isISODate(d) && d.slice(0, 4) === String(year) && d !== `${year}-01-01` ? d : null;
}

export function setDayGoalStart(data, year, date) {
  const starts = { ...(data.dayGoalStarts ?? {}) };
  if (!date || date === `${year}-01-01`) delete starts[String(year)];
  else starts[String(year)] = date;
  data.dayGoalStarts = starts;
}

export const isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
export const daysInYear = (y) => (isLeap(y) ? 366 : 365);

// Day of the year, 1 for January 1.
export function dayOfYear(iso) {
  const y = Number(iso.slice(0, 4));
  return Math.round((Date.UTC(y, Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) - Date.UTC(y, 0, 1)) / DAY_MS) + 1;
}

// Everything the goal chart and the pace numbers need for one year.
// elapsed: days of the year that have started (today counts). For a past year all of them, for a future year none.
// start: optional start date of the goal (V43). Days before it don't count, and the pace line runs from it.
// series: the running total at the end of each day, from day `startDay` to `elapsed` (series[0] is startDay).
export function yearProgress(dates, year, goal, today = core.todayISO(), start = null) {
  const total = daysInYear(year);
  const cy = Number(today.slice(0, 4));
  const elapsed = year < cy ? total : year > cy ? 0 : dayOfYear(today);
  const startDay = start && Number(start.slice(0, 4)) === year ? dayOfYear(start) : 1;
  const span = total - startDay + 1; // days the goal covers
  const counted = Math.max(0, elapsed - startDay + 1); // days of the goal that have started
  const marks = new Array(total + 1).fill(0);
  for (const d of dates) if (Number(d.slice(0, 4)) === year) marks[dayOfYear(d)] = 1;
  const series = [];
  let run = 0;
  for (let i = startDay; i <= elapsed; i++) {
    run += marks[i];
    series.push(run);
  }
  // Anything logged ahead of today (a future-dated entry) doesn't count yet.
  const done = run;
  const expected = goal ? (goal * counted) / span : null;
  const left = total - elapsed;
  const toGo = goal ? Math.max(0, goal - done) : null;
  return {
    year,
    goal,
    total,
    elapsed,
    startDay,
    span,
    counted,
    started: elapsed >= startDay,
    done,
    series,
    expected,
    // Whole days ahead (+) or behind (−) of the straight line, as of the end of today.
    diff: goal ? Math.round(done - expected) : null,
    toGo,
    reached: goal ? done >= goal : false,
    perWeekNeeded: goal && left > 0 ? (toGo / left) * 7 : null,
    impossible: goal ? toGo > left : false,
    projected: counted >= 7 ? Math.round((done / counted) * span) : null,
    perWeek: counted ? (done / counted) * 7 : null,
  };
}

// ---------- streaks and counts ----------

// current: days in a row ending today (or yesterday, so a day you haven't exercised yet doesn't break it).
export function streaks(dates, today = core.todayISO(), { from = null, to = null } = {}) {
  const sorted = [...dates].filter((d) => (!from || d >= from) && (!to || d <= to) && d <= today).sort();
  let best = 0;
  let run = 0;
  let prev = null;
  for (const d of sorted) {
    run = prev && core.addDaysISO(prev, 1) === d ? run + 1 : 1;
    best = Math.max(best, run);
    prev = d;
  }
  let current = 0;
  let cursor = dates.has(today) ? today : core.addDaysISO(today, -1);
  while (dates.has(cursor)) {
    current += 1;
    cursor = core.addDaysISO(cursor, -1);
  }
  return { current, best };
}

export function countBetween(dates, from, to) {
  let n = 0;
  for (const d of dates) if (d >= from && d <= to) n += 1;
  return n;
}

export function lastDate(dates, today = core.todayISO()) {
  let last = null;
  for (const d of dates) if (d <= today && (!last || d > last)) last = d;
  return last;
}

// Exercise days per month (12 numbers) for one year.
export function monthCounts(dates, year) {
  const out = new Array(12).fill(0);
  for (const d of dates) if (Number(d.slice(0, 4)) === year) out[Number(d.slice(5, 7)) - 1] += 1;
  return out;
}

// Monday = 0 … Sunday = 6.
export function weekdayCounts(dates, year) {
  const out = new Array(7).fill(0);
  for (const d of dates) {
    if (Number(d.slice(0, 4)) !== year) continue;
    out[(new Date(`${d}T00:00:00`).getDay() + 6) % 7] += 1;
  }
  return out;
}

// ---------- KPIs ----------

export const KPIS = [
  ['days', 'Exercise Days'],
  ['pace', 'Vs. Goal Pace'],
  ['thisWeek', 'This Week'],
  ['streak', 'Current Streak'],
  ['perWeek', 'Days Per Week'],
  ['needed', 'Needed Per Week'],
  ['projected', 'On Track For'],
  ['sessions', 'Sessions'],
  ['newBests', 'Personal Bests Set'],
  ['volume', 'Volume Lifted'],
  ['last30', 'Last 30 Days'],
  ['bestStreak', 'Longest Streak'],
  ['since', 'Last Exercised'],
  ['month', 'This Month'],
  ['attempts', 'Best Attempts'],
  ['topSets', 'New Top Sets'],
  ['goalsReached', 'Goals Reached'],
  ['miles', 'Strava Miles'],
  ['weightChange', 'Weight Change'],
  ['topWeekday', 'Favorite Day'],
  ['topExercise', 'Most Logged'],
  ['retro', 'Retroactive Days'],
  // Strava (V43). They show by default once runs or rides come in from Strava.
  ['runs', 'Runs'],
  ['runMiles', 'Miles Run'],
  ['runPace', 'Average Pace'],
  ['longestRun', 'Longest Run'],
  ['rides', 'Rides'],
  ['rideMiles', 'Miles Ridden'],
  ['stravaHours', 'Hours Moving'],
];
export const STRAVA_RUN_KPIS = ['runs', 'runMiles'];
export const STRAVA_RIDE_KPIS = ['rides', 'rideMiles'];
export const DEFAULT_KPIS = ['days', 'pace', 'thisWeek', 'streak', 'perWeek', 'needed', 'projected', 'sessions', 'newBests', 'volume'];
const KNOWN = new Set(KPIS.map(([id]) => id));

// The KPIs shown, in order. Anything not listed is hidden (and can be added back).
// strava: { runs, rides } counts. Until the list is customized, Runs / Miles Run (and Rides / Miles Ridden) join the
// defaults once there are any. Once customized, they appear once in the list when Strava data first arrives
// (data.statsStravaAdded records that, so hiding them afterwards sticks).
export function shownKpis(data, strava = {}) {
  const extra = [...(strava.runs ? STRAVA_RUN_KPIS : []), ...(strava.rides ? STRAVA_RIDE_KPIS : [])];
  const list = Array.isArray(data.statsKpis) ? data.statsKpis.filter((id) => KNOWN.has(id)) : [...DEFAULT_KPIS, ...extra];
  return [...new Set(list)];
}
// The Strava KPIs to add to a customized list now (not added before). Empty when nothing to do.
export function stravaKpisToAdd(data, strava = {}) {
  if (!Array.isArray(data.statsKpis)) return [];
  const done = new Set(data.statsStravaAdded ?? []);
  return [...(strava.runs ? STRAVA_RUN_KPIS : []), ...(strava.rides ? STRAVA_RIDE_KPIS : [])].filter((id) => !done.has(id));
}
export const hiddenKpis = (data, strava = {}) => KPIS.map(([id]) => id).filter((id) => !shownKpis(data, strava).includes(id));
export const kpiLabel = (id) => KPIS.find(([k]) => k === id)?.[1] ?? id;

// Total weight × reps across sessions in a range, in pounds (kg exercises converted). Assisted exercises don't count.
export function volumeLb(data, from, to) {
  let total = 0;
  for (const e of data.exercises ?? []) {
    if (e.assisted) continue;
    const k = e.unit === 'kg' ? 2.20462 : 1;
    for (const s of e.sessions) if (s.date >= from && s.date <= to) for (const x of s.sets) total += x.weight * x.reps * k;
  }
  return total;
}
