// running.js — pure logic for Strava runs: linking efforts to Bests, automatic bests, and running trends.
// No DOM, no network. Runs come from strava/runs.json, written by the sync in the data repository.

import * as core from './core.js';

export const METERS_PER_MILE = 1609.344;
const DAY_MS = 86400000;

// Strava's "best efforts": the fastest stretch of each distance inside a run (a 1 mile split of a 2.5 mile run counts).
export const EFFORTS = [
  ['400m', '400 m', 400],
  ['1/2 mile', '½ Mile', 804.672],
  ['1K', '1K', 1000],
  ['1 mile', 'Mile', 1609.344],
  ['2 mile', '2 Mile', 3218.688],
  ['5K', '5K', 5000],
  ['10K', '10K', 10000],
  ['15K', '15K', 15000],
  ['10 mile', '10 Mile', 16093.44],
  ['20K', '20K', 20000],
  ['Half-Marathon', 'Half Marathon', 21097.5],
  ['30K', '30K', 30000],
  ['Marathon', 'Marathon', 42195],
  ['50K', '50K', 50000],
];
export const effortLabel = (key) => EFFORTS.find(([k]) => k === key)?.[1] ?? key;
export const RACE_EFFORTS = ['1 mile', '5K', '10K'];

// Name patterns used to link existing Bests the first time Strava data arrives.
const AUTO_LINK = [
  ['1 mile', /^(1\s*|one\s*)?mile\b/i],
  ['5K', /\b5\s*k\b/i],
  ['10K', /\b10\s*k\b/i],
];

const TIME_FACTOR = { sec: 1, min: 60, hr: 3600 };

export function secondsToUnit(secs, unit) {
  const f = TIME_FACTOR[core.normalizeUnit(unit)] ?? 60;
  return Math.round((secs / f) * 1e6) / 1e6;
}

export function unitToSeconds(value, unit) {
  return value * (TIME_FACTOR[core.normalizeUnit(unit)] ?? 60);
}

// ---------- links between Strava efforts and Bests ----------

export function stravaSettings(data) {
  if (!data.strava || typeof data.strava !== 'object') data.strava = {};
  if (!data.strava.links || typeof data.strava.links !== 'object') data.strava.links = null;
  return data.strava;
}

// The first time, link Bests named like "1 Mile", "5K Run" and "10K Run". Returns true when something changed.
export function ensureLinks(data) {
  const s = stravaSettings(data);
  if (s.links) return false;
  s.links = {};
  for (const [effort, re] of AUTO_LINK) {
    const a = data.activities.find((x) => !x.archived && re.test(x.name) && canLink(x));
    s.links[effort] = a ? a.id : null;
    if (a) prepareForLink(a);
  }
  return true;
}

// An activity can hold Strava times when it is measured in time, or is still empty (its unit can be set).
export function canLink(a) {
  return core.isTimeUnit(a.unit) || !a.attempts.length;
}

// Times need a time unit, and lower is better.
export function prepareForLink(a) {
  if (!core.isTimeUnit(a.unit)) a.unit = 'min';
  a.direction = 'lower';
}

export function linkedEffort(data, activityId) {
  const links = data.strava?.links ?? {};
  return Object.keys(links).find((k) => links[k] === activityId) ?? null;
}

// ---------- automatic bests ----------
// A Strava effort becomes an attempt on its own only when it was a best at the time: the best of its year so far
// (so the first run of each year counts), which also covers every new Personal Best. Other runs stay out of Bests
// unless you log them yourself from the run's page. Automatic attempts are worked out again on every sync, so the
// result is the same whatever order Strava's details arrive in.

const sortRuns = (runs) => [...runs].sort((a, b) => ((a.startUtc || a.start) < (b.startUtc || b.start) ? -1 : 1));

function yearBestBefore(a, fixed, chosen, run, value) {
  const year = core.yearOf(run.date);
  let best = a.startBest && core.yearOf(a.startBest.date) === year && a.startBest.date <= run.date ? a.startBest.value : null;
  const consider = (v) => {
    if (best === null || core.isBetter(v, best, a.direction)) best = v;
  };
  for (const t of fixed) if (core.yearOf(t.date) === year && t.date <= run.date) consider(t.result);
  for (const c of chosen) if (core.yearOf(c.date) === year) consider(c.result);
  return best === null || core.isBetter(value, best, a.direction);
}

// Brings automatic attempts in line with the runs. Returns { changed, added: [{ activity, attempt }] }.
export function syncAutoAttempts(data, runs, now = Date.now()) {
  const out = { changed: ensureLinks(data), added: [] };
  const links = data.strava.links;
  for (const [effort, activityId] of Object.entries(links)) {
    const a = activityId && core.findActivity(data, activityId);
    if (!a || !core.isTimeUnit(a.unit)) continue;
    const dismissed = new Set(a.stravaDismissed ?? []);
    const fixed = a.attempts.filter((t) => !t.strava?.auto);
    const taken = new Set(fixed.filter((t) => t.strava).map((t) => t.strava.id));
    const previous = new Map(a.attempts.filter((t) => t.strava?.auto).map((t) => [t.strava.id, t]));
    const chosen = [];
    for (const r of sortRuns(runs)) {
      const secs = r.efforts?.[effort];
      if (!secs || r.manual || dismissed.has(r.id) || taken.has(r.id)) continue;
      const value = secondsToUnit(secs, a.unit);
      if (!yearBestBefore(a, fixed, chosen, r, value)) continue;
      const old = previous.get(r.id);
      const attempt = old
        ? { ...old, date: r.date, result: value }
        : {
            id: core.newId(),
            date: r.date,
            result: value,
            notes: `From Strava: ${r.name}`,
            tags: ['Strava'],
            createdAt: Date.parse(`${r.startUtc || r.start}Z`) || now,
            strava: { id: r.id, effort, auto: true },
          };
      chosen.push(attempt);
      if (!old) out.added.push({ activity: a, attempt });
    }
    const next = [...fixed, ...chosen];
    if (JSON.stringify(core.sortAttempts(next)) !== JSON.stringify(core.sortAttempts(a.attempts))) {
      a.attempts = next;
      core.refreshFlags(a);
      out.changed = true;
    }
  }
  return out;
}

// Logs a run's effort as an attempt you chose (kept even if it was not a best).
export function logEffort(data, activityId, run, effort) {
  const a = core.findActivity(data, activityId);
  if (!a || !run.efforts?.[effort]) return null;
  a.stravaDismissed = (a.stravaDismissed ?? []).filter((id) => id !== run.id);
  const auto = a.attempts.find((t) => t.strava?.id === run.id);
  if (auto) {
    auto.strava = { ...auto.strava, auto: false };
    return { attempt: auto, events: {} };
  }
  const result = core.addAttempt(a, {
    date: run.date,
    result: secondsToUnit(run.efforts[effort], a.unit),
    notes: `From Strava: ${run.name}`,
    tags: ['Strava'],
  });
  result.attempt.strava = { id: run.id, effort, auto: false };
  return result;
}

// Editing a Strava attempt by hand keeps it as yours.
export function pinAttempt(attempt) {
  if (attempt?.strava?.auto) attempt.strava = { ...attempt.strava, auto: false };
}

// Deleting a Strava attempt stops it from coming back on the next sync (undo restores it).
export function dismissAttempt(activity, attempt) {
  if (!attempt?.strava) return;
  activity.stravaDismissed = [...new Set([...(activity.stravaDismissed ?? []), attempt.strava.id])];
}

export function undismissAttempt(activity, attempt) {
  if (!attempt?.strava) return;
  activity.stravaDismissed = (activity.stravaDismissed ?? []).filter((id) => id !== attempt.strava.id);
}

// ---------- run numbers ----------

export const miles = (r) => r.distance / METERS_PER_MILE;
export const paceSecPerMile = (r) => (r.distance > 0 && r.moving > 0 ? r.moving / miles(r) : null);
// Distance covered per heartbeat. When it goes up, you run faster for the same effort.
export const metersPerBeat = (r) => (r.hr && r.moving > 0 && r.distance > 0 ? r.distance / r.moving / (r.hr / 60) : null);

// ---------- sports: runs and rides ----------

export const sportOf = (r) => (r.sport === 'ride' ? 'ride' : 'run');
export const isRide = (r) => sportOf(r) === 'ride';
export const mph = (r) => (r.distance > 0 && r.moving > 0 ? miles(r) / (r.moving / 3600) : null);

// The Running tab's toggle: Running, Cycling or Both.
export const SPORTS = {
  run: { label: 'Running', short: 'Running', icon: '🏃', noun: 'run', plural: 'runs', match: (r) => !isRide(r) },
  ride: { label: 'Cycling', short: 'Cycling', icon: '🚴', noun: 'ride', plural: 'rides', match: isRide },
  both: { label: 'Running & Cycling', short: 'Both', icon: '🏃🚴', noun: 'activity', plural: 'activities', match: () => true },
};

// Pace makes sense for runs, speed for rides. With both shown, only measures that compare across them.
export function metricsFor(sport) {
  if (sport === 'ride') return { speed: RIDE_METRICS.speed, efficiency: METRICS.efficiency, hr: METRICS.hr, distance: { ...METRICS.distance, help: 'Distance of each ride.' } };
  if (sport === 'both') return { hr: METRICS.hr, distance: { ...METRICS.distance, help: 'Distance of each run and ride.' }, time: RIDE_METRICS.time };
  return METRICS;
}

export function bandsFor(sport) {
  if (sport === 'ride') return RIDE_BANDS;
  if (sport === 'both') return { all: DISTANCE_BANDS.all };
  return DISTANCE_BANDS;
}

export const METRICS = {
  pace: { label: 'Pace', unit: '/mi', lowerBetter: true, get: paceSecPerMile, fmt: (v) => `${fmtClock(v)}`, help: 'Average moving pace per mile.' },
  efficiency: { label: 'Efficiency', unit: 'm/beat', lowerBetter: false, get: metersPerBeat, fmt: (v) => v.toFixed(2), help: 'Meters covered per heartbeat. Rising means faster at the same heart rate, the clearest sign of aerobic fitness.' },
  hr: { label: 'Heart Rate', unit: 'bpm', lowerBetter: null, get: (r) => r.hr ?? null, fmt: (v) => String(Math.round(v)), help: 'Average heart rate.' },
  distance: { label: 'Distance', unit: 'mi', lowerBetter: false, get: (r) => (r.distance > 0 ? miles(r) : null), fmt: (v) => v.toFixed(2), help: 'Distance of each run.' },
};

export function fmtClock(secs) {
  if (secs == null || !Number.isFinite(secs)) return '—';
  const s = Math.round(secs);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

const RIDE_METRICS = {
  speed: { label: 'Speed', unit: 'mph', lowerBetter: false, get: mph, fmt: (v) => v.toFixed(1), help: 'Average moving speed.' },
  time: { label: 'Time', unit: 'min', lowerBetter: false, get: (r) => (r.moving > 0 ? r.moving / 60 : null), fmt: (v) => String(Math.round(v)), help: 'Moving time of each run and ride, in minutes.' },
};

export const RIDE_BANDS = {
  all: ['All', () => true],
  short: ['Under 10 mi', (r) => miles(r) < 10],
  mid: ['10–25 mi', (r) => miles(r) >= 10 && miles(r) < 25],
  long: ['25+ mi', (r) => miles(r) >= 25],
};

export const DISTANCE_BANDS = {
  all: ['All', () => true],
  short: ['Under 4 mi', (r) => miles(r) < 4],
  mid: ['4–8 mi', (r) => miles(r) >= 4 && miles(r) < 8],
  long: ['8+ mi', (r) => miles(r) >= 8],
};

export function inRange(r, range, today = core.todayISO()) {
  if (range === 'all') return true;
  if (range === 'year') return core.yearOf(r.date) === core.yearOf(today);
  return r.date > core.addDaysISO(today, -365);
}

// ---------- trends and projections ----------

// Least squares on { x: day number, y }. r2 says how well a straight line fits (0 to 1).
export function fit(points) {
  const n = points.length;
  if (n < 2) return null;
  const mx = points.reduce((s, p) => s + p.x, 0) / n;
  const my = points.reduce((s, p) => s + p.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of points) {
    sxx += (p.x - mx) ** 2;
    sxy += (p.x - mx) * (p.y - my);
    syy += (p.y - my) ** 2;
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  const r2 = syy === 0 ? 0 : (sxy * sxy) / (sxx * syy);
  const span = Math.max(...points.map((p) => p.x)) - Math.min(...points.map((p) => p.x));
  return { slope, intercept, r2, n, span, at: (x) => intercept + slope * x };
}

// How sure the line is: needs enough runs over enough time, and a pattern that stands out from the day-to-day noise.
export function confidence(f) {
  if (!f || f.n < 6 || f.span < 28) return 'none';
  if (f.r2 >= 0.3 && f.n >= 15) return 'strong';
  if (f.r2 >= 0.1) return 'moderate';
  return 'weak';
}

export const dayOf = (iso) => core.dayNumber(iso);

export function metricPoints(runs, metric, { range = '12m', band = 'all', today, sport = 'run' } = {}) {
  const m = metricsFor(sport)[metric] ?? METRICS[metric];
  const bandFn = bandsFor(sport)[band]?.[1] ?? (() => true);
  return runs
    .filter((r) => inRange(r, range, today) && bandFn(r))
    .map((r) => ({ run: r, x: dayOf(r.date), y: m.get(r) }))
    .filter((p) => p.y != null && Number.isFinite(p.y));
}

// The fastest effort of each calendar month: the line through these shows what you can run, not how easy your easy days were.
export function monthlyBests(points) {
  const byMonth = new Map();
  for (const p of points) {
    const key = p.run.date.slice(0, 7);
    if (!byMonth.has(key) || p.y < byMonth.get(key).y) byMonth.set(key, p);
  }
  return [...byMonth.values()].sort((a, b) => a.x - b.x);
}

export function effortPoints(runs, effort, { range = 'all', today } = {}) {
  return runs
    .filter((r) => r.efforts?.[effort] && !r.manual && inRange(r, range, today))
    .map((r) => ({ run: r, x: dayOf(r.date), y: r.efforts[effort] }))
    .sort((a, b) => a.x - b.x);
}

// A projection is only offered with a reasonable line, and never beyond a year ahead.
export function project(f, today, days) {
  if (confidence(f) === 'none') return null;
  const x = dayOf(today) + days;
  return { date: new Date(x * DAY_MS).toISOString().slice(0, 10), value: f.at(x) };
}

// Change per 30 days, signed so that positive is better.
export function monthlyChange(f, lowerBetter) {
  if (!f) return null;
  const per = f.slope * 30.44;
  return lowerBetter ? -per : per;
}

// ---------- totals and places ----------

export function totals(runs, filter = () => true) {
  const list = runs.filter(filter);
  const dist = list.reduce((s, r) => s + r.distance, 0);
  const moving = list.reduce((s, r) => s + r.moving, 0);
  const mi = dist / METERS_PER_MILE;
  return { count: list.length, miles: mi, moving, pace: dist > 0 ? moving / mi : null, mph: moving > 0 ? mi / (moving / 3600) : null };
}

// Groups run starts into areas about 15 km across. Largest first.
export function places(runs) {
  const groups = new Map();
  for (const r of runs) {
    if (!r.latlng) continue;
    const key = `${Math.round(r.latlng[0] * 7) / 7},${Math.round(r.latlng[1] * 5) / 5}`;
    const g = groups.get(key) ?? { key, runs: [], miles: 0, lat: 0, lng: 0, first: r.date, last: r.date };
    g.runs.push(r.id);
    g.miles += miles(r);
    g.lat += r.latlng[0];
    g.lng += r.latlng[1];
    if (r.date < g.first) g.first = r.date;
    if (r.date > g.last) g.last = r.date;
    groups.set(key, g);
  }
  return [...groups.values()]
    .map((g) => ({ ...g, lat: g.lat / g.runs.length, lng: g.lng / g.runs.length, count: g.runs.length }))
    .sort((a, b) => b.count - a.count);
}

// ---------- polylines ----------

export function decodePolyline(s) {
  const points = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  while (i < s.length) {
    for (let which = 0; which < 2; which++) {
      let shift = 0;
      let result = 0;
      let b;
      do {
        b = s.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += delta;
      else lng += delta;
    }
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}
