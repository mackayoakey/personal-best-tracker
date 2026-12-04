// Body weight: weigh-ins, a smoothed trend, and progress toward a goal. No DOM here.
//
// Day-to-day weight jumps around by a pound or more (water, food, time of day), so the app reads a
// smoothed trend instead of single weigh-ins: an exponential moving average where each day pulls the
// trend 10% of the way toward the scale (the approach from The Hacker's Diet). Rates and projections
// come from the trend, not the raw numbers.

import * as core from './core.js';

export const UNITS = ['lb', 'kg'];
export const LB_PER_KG = 2.20462;
const SMOOTHING = 0.1; // share of the gap the trend closes per day
const RATE_WINDOW_DAYS = 28; // the weekly rate is measured over the last 4 weeks
const MIN_RATE_SPAN_DAYS = 10;
const MIN_RATE_POINTS = 4;

const round1 = (v) => Math.round(v * 10) / 10;

export function emptyWeight() {
  return { unit: 'lb', entries: [], goal: null, goalHistory: [] };
}

function cleanGoal(g) {
  if (!g || !Number.isFinite(Number(g.target)) || !Number.isFinite(Number(g.startValue))) return null;
  return {
    target: Number(g.target),
    date: typeof g.date === 'string' && g.date ? g.date : null,
    startValue: Number(g.startValue),
    startDate: typeof g.startDate === 'string' ? g.startDate : core.todayISO(),
    reachedOn: typeof g.reachedOn === 'string' ? g.reachedOn : null,
  };
}

export function normalizeWeight(raw) {
  if (!raw || typeof raw !== 'object') return emptyWeight();
  const w = {
    unit: raw.unit === 'kg' ? 'kg' : 'lb',
    entries: (Array.isArray(raw.entries) ? raw.entries : [])
      .filter((e) => e && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && Number(e.value) > 0)
      .map((e) => ({ id: e.id ?? core.newId(), date: e.date, value: Number(e.value), note: typeof e.note === 'string' ? e.note : '' })),
    goal: cleanGoal(raw.goal),
    goalHistory: (Array.isArray(raw.goalHistory) ? raw.goalHistory : [])
      .map((g) => (cleanGoal(g) ? { ...cleanGoal(g), endedOn: typeof g.endedOn === 'string' ? g.endedOn : null } : null))
      .filter(Boolean),
  };
  return refreshGoal(w);
}

export const sorted = (entries) => [...entries].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
export const latest = (w) => sorted(w.entries).at(-1) ?? null;
export const entryOn = (w, date) => w.entries.find((e) => e.date === date) ?? null;

// One point per weigh-in, in date order, each with the smoothed trend up to that day.
export function trendSeries(entries) {
  const out = [];
  let trend = null;
  let prevX = null;
  for (const e of sorted(entries)) {
    const x = core.dayNumber(e.date);
    if (trend == null) trend = e.value;
    else {
      const gap = Math.max(1, x - prevX);
      trend += (1 - (1 - SMOOTHING) ** gap) * (e.value - trend);
    }
    prevX = x;
    out.push({ ...e, x, trend });
  }
  return out;
}

// Least squares on the trend over the last 4 weeks. Per day; negative means losing.
export function ratePerDay(series, today = core.todayISO()) {
  const since = core.dayNumber(today) - RATE_WINDOW_DAYS;
  const pts = series.filter((p) => p.x >= since);
  if (pts.length < MIN_RATE_POINTS) return null;
  const span = pts.at(-1).x - pts[0].x;
  if (span < MIN_RATE_SPAN_DAYS) return null;
  const n = pts.length;
  const mx = pts.reduce((s, p) => s + p.x, 0) / n;
  const my = pts.reduce((s, p) => s + p.trend, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (const p of pts) {
    sxx += (p.x - mx) ** 2;
    sxy += (p.x - mx) * (p.trend - my);
  }
  return sxx ? sxy / sxx : null;
}

// Trend change over the last `days` days (null if there is no weigh-in that far back).
export function changeOver(series, days, today = core.todayISO()) {
  if (series.length < 2) return null;
  const cutoff = core.dayNumber(today) - days;
  const before = [...series].reverse().find((p) => p.x <= cutoff);
  if (!before) return null;
  return series.at(-1).trend - before.trend;
}

// Whether a weight meets the goal: at or below it when losing, at or above when gaining.
export const losing = (goal) => goal.target < goal.startValue;
export const meets = (goal, value) => (losing(goal) ? value <= goal.target : value >= goal.target);

// Everything the goal panel needs.
//   state: 'reached' | 'on-pace' | 'behind' | 'wrong-way' | 'steady' | 'no-data' | 'past-date'
export function goalStatus(w, today = core.todayISO()) {
  const goal = w.goal;
  if (!goal) return null;
  const series = trendSeries(w.entries);
  const current = series.length ? series.at(-1).trend : goal.startValue;
  const total = goal.target - goal.startValue;
  const done = current - goal.startValue;
  const progress = total === 0 ? 1 : Math.max(0, Math.min(1, done / total));
  const remaining = goal.target - current; // signed: negative = still to lose
  const out = { goal, current, progress, remaining, toGo: Math.abs(remaining), rate: null, projectedDate: null, neededPerWeek: null, daysLeft: null, state: 'no-data' };
  if (goal.reachedOn) return { ...out, progress: 1, toGo: 0, state: 'reached' };

  const rate = ratePerDay(series, today);
  out.rate = rate;
  if (goal.date) {
    out.daysLeft = core.dayNumber(goal.date) - core.dayNumber(today);
    if (out.daysLeft > 0) out.neededPerWeek = (remaining / out.daysLeft) * 7;
  }
  if (rate == null) return out;
  const towardGoal = Math.sign(rate) === Math.sign(remaining) && Math.abs(rate * 7) >= 0.05;
  if (!towardGoal) {
    out.state = Math.abs(rate * 7) < 0.05 ? 'steady' : 'wrong-way';
    return out;
  }
  const days = Math.ceil(remaining / rate);
  out.projectedDate = core.addDaysISO(today, days);
  if (!goal.date) out.state = 'on-pace';
  else if (out.daysLeft <= 0) out.state = 'past-date';
  else out.state = out.projectedDate <= goal.date ? 'on-pace' : 'behind';
  return out;
}

// Keeps the goal in step with the weigh-ins. Two things are worked out again every time, never trusted from before:
//  - Which way the goal goes. It is read from where the goal started versus the target. A goal set before any weigh-in
//    starts AT its target, which reads as "gain" and made a goal look reached while you were still far above it, so
//    that start is replaced by the first weigh-in on or after the goal began.
//  - Whether it is reached: the first weigh-in on or after the start that meets the target. Deleting or fixing that
//    weigh-in (a typo, say) takes the "reached" back, instead of leaving it on for good.
export function refreshGoal(w) {
  const g = w.goal;
  if (!g) return w;
  const list = sorted(w.entries);
  if (g.startValue === g.target && list.length) {
    const first = list.find((e) => e.date >= g.startDate) ?? list.at(-1);
    if (first.value !== g.target) g.startValue = first.value;
  }
  const hit = list.find((e) => e.date >= g.startDate && meets(g, e.value));
  g.reachedOn = hit ? hit.date : null;
  return w;
}

// After a weigh-in: returns true when the goal was just reached by it.
export function checkReached(w) {
  const g = w.goal;
  if (!g) return false;
  const was = Boolean(g.reachedOn);
  refreshGoal(w);
  return !was && Boolean(g.reachedOn);
}

// Saving a weigh-in for a date that already has one replaces it (one weigh-in per day keeps the trend honest).
export function upsertEntry(w, { date, value, note = '' }, id = null) {
  const existing = id ? w.entries.find((e) => e.id === id) : entryOn(w, date);
  if (existing) {
    // Moving an edited entry onto a day that already has a different one: the edited one wins.
    if (id) w.entries = w.entries.filter((e) => e === existing || e.date !== date);
    Object.assign(existing, { date, value, note });
    return { entry: existing, replaced: !id };
  }
  const entry = { id: core.newId(), date, value, note };
  w.entries.push(entry);
  return { entry, replaced: false };
}

export function setGoal(w, { target, date }, today = core.todayISO()) {
  const series = trendSeries(w.entries);
  const startValue = series.length ? round1(series.at(-1).trend) : target;
  if (w.goal) w.goalHistory.push({ ...w.goal, endedOn: today });
  w.goal = { target, date: date || null, startValue, startDate: today, reachedOn: null };
  checkReached(w);
  return w.goal;
}

// Changing the target or date keeps where the goal started, so progress stays measured from the same point.
export function editGoal(w, { target, date }) {
  if (!w.goal) return null;
  Object.assign(w.goal, { target, date: date || null, reachedOn: null });
  checkReached(w);
  return w.goal;
}

export function removeGoal(w, today = core.todayISO()) {
  if (!w.goal) return null;
  const g = w.goal;
  w.goalHistory.push({ ...g, endedOn: today });
  w.goal = null;
  return g;
}

// Switching between lb and kg converts every number, so nothing has to be typed again.
export function convertUnit(w, unit) {
  if (unit === w.unit || !UNITS.includes(unit)) return;
  const f = unit === 'kg' ? 1 / LB_PER_KG : LB_PER_KG;
  // Two decimals, so switching back and forth returns the same numbers (178 lb → 80.74 kg → 178 lb).
  const c = (v) => Math.round(v * f * 100) / 100;
  for (const e of w.entries) e.value = c(e.value);
  for (const g of [w.goal, ...w.goalHistory].filter(Boolean)) {
    g.target = c(g.target);
    g.startValue = c(g.startValue);
  }
  w.unit = unit;
}

export function parseWeight(text) {
  const v = Number(String(text ?? '').replace(',', '.').trim());
  return Number.isFinite(v) && v > 20 && v < 1500 ? round1(v) : null;
}
