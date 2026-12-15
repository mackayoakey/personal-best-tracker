// app.js — screens, routing, and sync orchestration.
import * as core from './core.js';
import * as gh from './github.js';
import { VERSIONS } from './versions.js';
import * as running from './running.js';
import * as strava from './strava.js';
import * as weight from './weight.js';
import * as stats from './stats.js';
import { isUnlocked, showLock, lockNow, unlockedUntil } from './lock.js';

const CONFIG_KEY = 'pbt.config';
const CACHE_KEY = 'pbt.cache';
const DEFAULT_PATH = 'data/personal-bests.json';
const SEEN_KEY = 'pbt.seenVersion';
const VIEW_KEY = 'pbt.exerciseView';
const SAVE_DELAY_MS = 1200;

const $ = (sel) => document.querySelector(sel);
const view = $('#view');
const dlg = $('#dlg');
const menuEl = $('#menu');
const statusEl = $('#status');
const addBtn = $('#add-btn');
const whatsNewEl = $('#whatsnew');
const weeklyEl = $('#weekly');

// ---------- state ----------

const state = {
  data: core.emptyData(),
  sha: null, // GitHub's id for the file version we last read or wrote
  dirty: false, // local edits not yet confirmed saved to GitHub
  version: 0, // increments on every edit, so a save in flight knows if it is stale
  config: readJSON(CONFIG_KEY, null),
  status: 'idle',
  message: '',
  lastSynced: null,
  saveTimer: null,
  inFlight: null,
  suppressClick: false,
  heatLeft: null, // heat map horizontal scroll position
  ideaEdit: null, // id of the idea being edited
  started: false, // true once the code screen has been passed
  exView: readJSON(VIEW_KEY, 'tile'),
  bView: readJSON('pbt.bestsView', 'tile'),
  exFilter: '',
  chartRange: 'year', // trend chart range: this year or all time
  tagFilter: '',
  bQ: '',
  bSort: 'manual',
  eQ: '',
  eSort: 'manual',
  hFor: '', // exercise whose history search/sort is set
  hQ: '', // history search text
  hSort: 'newest', // history sort: newest, oldest, heaviest, volume
  bSearch: false, // search box open on Bests
  eSearch: false, // search box open on Exercises
  showArchived: false,
  bStatus: 'all', // Bests filter: all, done, progress, idle
  bKpi: '', // Bests filter from the three cards at the top: '', goals, records, tried
  bCat: '', // Bests filter by category ('' = all, '__none__' = no category)
  statsYear: new Date().getFullYear(), // the year the Stats page shows
  statsEdit: false, // Stats page: editing which key numbers show
  runMetric: 'pace', // Running chart: pace, efficiency, hr, distance
  runRange: '12m', // 12m, year, all
  runBand: 'all', // distance filter
  raceEffort: '5K',
  runListLimit: 15,
  weightRange: '90', // Weight chart: 30, 90, 365, all
  weightListLimit: 10,
  mapYear: 'all',
  mapCenter: null, // keeps the heat map where you left it
  stravaApplied: false,
};

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    setStatus('error', 'This device is out of local storage space.');
  }
}

const cache = readJSON(CACHE_KEY, null);
if (cache) {
  state.data = core.normalizeData(cache.data);
  state.sha = cache.sha ?? null;
  state.dirty = Boolean(cache.dirty);
  state.lastSynced = cache.lastSynced ?? null;
}

const isConfigured = () => Boolean(state.config?.owner && state.config?.repo && state.config?.token);

function persistCache() {
  writeJSON(CACHE_KEY, { data: state.data, sha: state.sha, dirty: state.dirty, lastSynced: state.lastSynced });
}

// Every change goes through commit(): apply it, cache it, re-render, and schedule a save.
function commit(mutate) {
  const result = mutate(state.data);
  state.dirty = true;
  state.version += 1;
  persistCache();
  render();
  scheduleSave();
  return result;
}

// ---------- status and sync ----------

function setStatus(status, message = '') {
  state.status = status;
  state.message = message;
  renderStatus();
  if (status === 'error' && message) toast(message);
}

function renderStatus() {
  const labels = {
    idle: '',
    local: 'On this device only',
    pending: 'Unsaved changes',
    saving: 'Saving…',
    syncing: 'Syncing…',
    synced: 'Synced',
    offline: 'Offline, will sync later',
    error: 'Sync failed, tap to retry',
  };
  statusEl.textContent = labels[state.status] ?? '';
  statusEl.title = state.message;
  statusEl.dataset.state = state.status;
}

function scheduleSave() {
  clearTimeout(state.saveTimer);
  if (!isConfigured()) {
    setStatus('local');
    return;
  }
  setStatus('pending');
  state.saveTimer = setTimeout(flush, SAVE_DELAY_MS);
}

function flush() {
  clearTimeout(state.saveTimer);
  if (!state.dirty) return Promise.resolve();
  if (!isConfigured()) {
    setStatus('local');
    return Promise.resolve();
  }
  if (!navigator.onLine) {
    setStatus('offline');
    return Promise.resolve();
  }
  if (state.inFlight) return state.inFlight.then(() => (state.dirty ? flush() : undefined));
  state.inFlight = saveNow().finally(() => {
    state.inFlight = null;
  });
  return state.inFlight;
}

async function saveNow() {
  const version = state.version;
  const snapshot = structuredClone(state.data);
  const cfg = state.config;
  setStatus('saving');
  try {
    let saved;
    try {
      saved = await gh.putFile(cfg, state.sha, snapshot);
    } catch (err) {
      if (err.status !== 409 && err.status !== 422) throw err;
      // The file changed on GitHub since we last read it. Take its current id and save over it.
      const remote = await gh.getFile(cfg);
      saved = await gh.putFile(cfg, remote.sha, snapshot);
    }
    state.sha = saved.sha;
    if (state.version === version) state.dirty = false;
    state.lastSynced = new Date().toISOString();
    persistCache();
    setStatus(state.dirty ? 'pending' : 'synced');
  } catch (err) {
    setStatus(navigator.onLine ? 'error' : 'offline', err.message);
  }
}

// Pending local edits go up. Otherwise the copy on GitHub comes down.
async function pull() {
  if (!state.started || !isConfigured()) return;
  if (state.dirty) return flush();
  if (state.inFlight) return state.inFlight;
  if (!navigator.onLine) {
    setStatus('offline');
    return;
  }
  setStatus('syncing');
  try {
    const remote = await gh.getFile(state.config);
    if (state.dirty) return flush(); // edits were made while we were reading
    if (!remote.data) {
      // No file on GitHub yet, so publish what this device has.
      state.dirty = true;
      state.sha = null;
      persistCache();
      return flush();
    }
    state.sha = remote.sha;
    const incoming = core.normalizeData(remote.data);
    if (JSON.stringify(incoming) !== JSON.stringify(state.data)) {
      state.data = incoming;
      render();
      if (state.stravaApplied) queueMicrotask(applyStravaRuns); // another device may not have seen the newest runs yet
    }
    state.lastSynced = new Date().toISOString();
    persistCache();
    setStatus('synced');
  } catch (err) {
    setStatus(navigator.onLine ? 'error' : 'offline', err.message);
  }
}

// ---------- formatting ----------

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const fmtNum = (v) => String(v);
const fmtValue = (v, unit) => `${core.formatValue(v, unit)}${unit ? ` ${esc(unit)}` : ''}`;
// For big numbers: the unit is smaller and lighter, and the pair never wraps.
const fmtValueHTML = (v, unit) => `${core.formatValue(v, unit)}${unit ? `<small class="unit"> ${esc(unit)}</small>` : ''}`;
const fmtGap = (g) => fmtNum(Number(g.toFixed(4)));

function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function fmtDateShort(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function fmtDateTime(ms) {
  return new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function daysText(left) {
  if (left > 0) return `${left} day${left === 1 ? '' : 's'} to go`;
  if (left === 0) return 'Goal date is today';
  return `${-left} day${left === -1 ? '' : 's'} past goal date`;
}

function targetText(a) {
  if (a.target == null) return 'Not set yet';
  return fmtValue(a.target, a.unit);
}

function badges(a) {
  const items = [];
  if (a.beaten) items.push('🏆 Personal Best Beaten');
  if (a.reachedGoal) items.push(`🎯 ${core.goalYear(a)} Goal Reached`);
  return items.map((t) => `<span class="badge">${t}</span>`).join('');
}

// Shown when the target is already behind the starting record: usually "lower or higher is better" is the wrong way round.

function paceView(a) {
  const when = core.projectedDate(a);
  if (!when) return '';
  const year = core.goalYear(a);
  const late = core.yearOf(when) > year;
  const vs = late
    ? ` That is after the end of ${year}.`
    : a.goalDate
      ? when <= a.goalDate ? ' That is ahead of your goal date.' : ' That is behind your goal date.'
      : '';
  return `<p class="trend">At this pace you reach your ${year} goal around ${fmtDate(when)}.${vs}</p>`;
}

// A small trend picture: dots, a dashed trend line, a dotted line at the target, and a dotted vertical line at the goal date.
function sparkline(tr, { target = null, start = null, goalDay = null } = {}) {
  if (tr.points.length < 2) return '';
  const W = 300;
  const H = 70;
  const P = 8;
  const xs = tr.points.map((p) => p.x);
  let xMin = Math.min(...xs);
  let xMax = Math.max(...xs);
  if (goalDay !== null && tr.useDays) xMax = Math.max(xMax, goalDay);
  if (xMin === xMax) {
    xMin -= 1;
    xMax += 1;
  }
  const ys = tr.points.map((p) => p.y);
  if (target !== null) ys.push(target);
  if (start !== null) ys.push(start);
  let yMin = Math.min(...ys);
  let yMax = Math.max(...ys);
  if (yMin === yMax) {
    yMin -= 1;
    yMax += 1;
  }
  const sx = (x) => P + ((x - xMin) / (xMax - xMin)) * (W - 2 * P);
  const sy = (y) => P + (1 - (y - yMin) / (yMax - yMin)) * (H - 2 * P);
  const out = [];
  if (start !== null) out.push(`<line class="sp-start" x1="${P}" x2="${W - P}" y1="${sy(start)}" y2="${sy(start)}"/>`);
  if (target !== null) out.push(`<line class="sp-target" x1="${P}" x2="${W - P}" y1="${sy(target)}" y2="${sy(target)}"/>`);
  if (goalDay !== null && tr.useDays) out.push(`<line class="sp-goal" x1="${sx(goalDay)}" x2="${sx(goalDay)}" y1="${P}" y2="${H - P}"/>`);
  if (tr.slope !== null) {
    const dMin = Math.min(...xs);
    const dMax = Math.max(...xs);
    out.push(`<line class="sp-trend" x1="${sx(dMin)}" y1="${sy(tr.intercept + tr.slope * dMin)}" x2="${sx(dMax)}" y2="${sy(tr.intercept + tr.slope * dMax)}"/>`);
  }
  for (const p of tr.points) out.push(`<circle class="sp-dot" cx="${sx(p.x)}" cy="${sy(p.y)}" r="3.5"/>`);
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Trend picture">${out.join('')}</svg>`;
}

function trendView(tr) {
  const arrow = tr.slope === null || tr.status === 'flat' ? '→' : tr.slope > 0 ? '↗' : '↘';
  const text = {
    none: 'Log 2 or more attempts to see a trend.',
    flat: `${arrow} Holding steady`,
    'on-track': `${arrow} Heading the right way`,
    'off-track': `${arrow} Drifting the wrong way`,
  }[tr.status];
  return `<p class="trend ${tr.status}">${text}</p>`;
}

// ---------- screens ----------

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Up Late' : h < 12 ? 'Good Morning' : h < 18 ? 'Good Afternoon' : 'Good Evening';
}

// A sun in the morning, a brighter sun in the afternoon, a moon in the evening and late at night.
function greetingIcon() {
  const h = new Date().getHours();
  return h < 5 ? '🌙' : h < 12 ? '🌅' : h < 18 ? '☀️' : '🌙';
}

function tabsView(active) {
  const tab = (key, href, icon, label) =>
    `<a class="tab${active === key ? ' active' : ''}" href="${href}"${active === key ? ' aria-current="page"' : ''}><span class="tab-icon" aria-hidden="true">${icon}</span><span>${label}</span></a>`;
  return `<nav class="tabs" aria-label="Sections">
    ${tab('bests', '#/', '🏆', 'Bests')}
    ${tab('exercises', '#/exercises', '🏋️', 'Exercises')}
    ${tab('running', '#/running', running.SPORTS[curSport()].icon.slice(0, 2), 'Strava')}
    ${tab('weight', '#/weight', '⚖️', 'Weight')}
  </nav>`;
}

const HEAT_WEEKS = 52;

function heatmapView() {
  const weeks = core.heatmapWeeks(stats.exerciseDates(state.data), HEAT_WEEKS);
  const total = weeks.flat().filter((d) => d.logged).length;
  const dow = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  // Each column is a week, oldest on the left. The label is the Monday of that week.
  const head = `<span></span>${weeks
    .map((days) => `<span class="heat-wk">${new Date(`${days[0].date}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>`)
    .join('')}`;
  const rows = dow
    .map((letter, i) => {
      const cells = weeks
        .map((days) => {
          const d = days[i];
          const cls = ['heat-cell', d.weekend ? 'we' : '', d.logged ? 'on' : '', d.future ? 'future' : '', d.today ? 'today' : ''].filter(Boolean).join(' ');
          return `<button type="button" class="${cls}" data-action="heat-day" data-date="${d.date}" aria-label="${fmtDate(d.date)}${d.logged ? ', logged' : ''}"></button>`;
        })
        .join('');
      return `<span class="heat-dow${i >= 5 ? ' we' : ''}">${letter}</span>${cells}`;
    })
    .join('');
  return `
    <section class="panel heat" aria-label="Activity heat map">
      <div class="heat-head">
        <h2>Past Year</h2>
        <span class="sub">${total} day${total === 1 ? '' : 's'} logged</span>
      </div>
      <div class="heat-scroll" tabindex="0" aria-label="Scroll sideways to see earlier weeks">
        <div class="heat-grid" style="grid-template-columns: auto repeat(${HEAT_WEEKS}, 40px)" aria-label="${total} days logged in the last year">${head}${rows}</div>
      </div>
      <div class="heat-key"><span><i style="background:var(--accent)"></i>Logged</span><span><i style="background:var(--panel-2)"></i>Nothing</span><span><i style="background:#1f2227"></i>Weekend</span></div>
    </section>`;
}

// ---------- search, sort, archive ----------

const lastDate = (list, key) => list.reduce((m, x) => (x[key] > m ? x[key] : m), '');

// Returns the visible items for a scope ('b' = Bests, 'e' = Exercises) after search and sort.
function finderList(scope, items) {
  const q = (scope === 'b' ? state.bQ : state.eQ).trim().toLowerCase();
  const sort = scope === 'b' ? state.bSort : state.eSort;
  let out = q ? items.filter((x) => `${x.name} ${x.category ?? ''}`.toLowerCase().includes(q)) : [...items];
  if (sort === 'name') out.sort((a, b) => a.name.localeCompare(b.name));
  else if (sort === 'recent') {
    const key = (x) => lastDate(scope === 'b' ? x.attempts : x.sessions, 'date');
    out.sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));
  } else if (sort === 'goal' && scope === 'b') {
    const key = (a) => {
      const p = core.progress(a);
      return p ? (p.met ? 1.5 : 1 - p.fraction) : 2;
    };
    out.sort((a, b) => key(a) - key(b));
  }
  return out;
}

// Search, filter and sort are each a single symbol. 🔍 opens the search box; the funnel is the status filter (Bests only)
// and ⇅ is the sort menu (the real <select> sits invisibly on top of each).
const FUNNEL = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5h18l-7 8v6l-4-2v-4z"/></svg>';

function statusFilterHTML(filter, counts) {
  const opts = [['all', 'All'], ['done', 'Done'], ['progress', 'In Progress'], ['idle', 'To Do']];
  return `<label class="finder-sym filter${filter !== 'all' ? ' on' : ''}">${FUNNEL}
    <select data-status-filter aria-label="Filter">${opts.map(([v, l]) => `<option value="${v}"${filter === v ? ' selected' : ''}>${l} (${counts[v]})</option>`).join('')}</select>
  </label>`;
}

function finderHTML(scope, total, filterHTML = '') {
  if (total < 5) return filterHTML ? `<div class="finder">${filterHTML}</div>` : '';
  const q = scope === 'b' ? state.bQ : state.eQ;
  const sort = scope === 'b' ? state.bSort : state.eSort;
  const open = (scope === 'b' ? state.bSearch : state.eSearch) || q.trim() !== '';
  const opts = [['manual', 'My Order'], ['recent', 'Most Recent'], ['name', 'A–Z'], ...(scope === 'b' ? [['goal', 'Closest To Goal']] : [])];
  const search = open
    ? `<div class="finder-box"><input type="search" data-finder="${scope}" placeholder="Search" value="${esc(q)}" autocomplete="off" aria-label="Search"><button type="button" class="finder-x" data-action="close-search" data-scope="${scope}" aria-label="Close search">✕</button></div>`
    : `<button type="button" class="finder-sym" data-action="open-search" data-scope="${scope}" aria-label="Search">🔍</button>`;
  return `<div class="finder${open ? ' open' : ''}">
    ${search}
    ${filterHTML}
    <label class="finder-sym sort${sort !== 'manual' ? ' on' : ''}"><span aria-hidden="true">⇅</span>
      <select data-sort="${scope}" aria-label="Sort">${opts.map(([v, l]) => `<option value="${v}"${sort === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
    </label>
  </div>`;
}

const canReorder = (scope) => (scope === 'b' ? state.bSort === 'manual' && !state.bQ.trim() : state.eSort === 'manual' && !state.eQ.trim());

// Reorderable tiles and rows carry data-reorder; press and hold, then drag, to move them.
const reorderAttr = (scope) => (canReorder(scope) ? ` data-reorder="${scope}"` : '');

function archivedHTML(scope, archived) {
  if (!archived.length) return '';
  const rows = archived
    .map(
      (x) =>
        `<li><span>${esc(x.name)}</span><button class="link" type="button" data-action="${scope === 'b' ? 'unarchive-activity' : 'unarchive-exercise'}" data-id="${x.id}">Restore</button></li>`,
    )
    .join('');
  return `<section class="archived"><button type="button" class="link" data-action="toggle-archived">${state.showArchived ? 'Hide' : 'Show'} Archived (${archived.length})</button>${state.showArchived ? `<ul>${rows}</ul>` : ''}</section>`;
}

function dashboardView() {
  const today = core.todayISO();
  const notice = isConfigured()
    ? ''
    : `<div class="notice">☁️ Not connected to GitHub yet, so your data stays on this device. <button class="link" data-action="settings">Connect</button></div>`;
  const all = state.data.activities;
  const active = all.filter((a) => !a.archived);
  const archived = all.filter((a) => a.archived);
  const list = active;
  if (!all.length) {
    return `${tabsView('bests')}
      ${notice}
      <section class="welcome">
        <div class="welcome-flame" aria-hidden="true">🔥</div>
        <h1>Let’s Track Your Bests</h1>
        <p class="sub">Three easy steps. You can do them in any order.</p>
        <ol class="steps">
          <li><span class="step-n">1</span><div><strong>Add an Activity</strong><span class="sub">Something you want to get better at, like a 5K run or max bench press.</span></div></li>
          <li><span class="step-n">2</span><div><strong>Log Your Attempts</strong><span class="sub">Each time you try it, log the result. We spot new bests for you.</span></div></li>
          <li><span class="step-n">3</span><div><strong>Set a Goal</strong><span class="sub">Pick a target number to chase. It is optional, and you can change it any time.</span></div></li>
        </ol>
        <button class="btn primary big" data-action="new-activity">＋ Add Your First Activity</button>
      </section>`;
  }
  const sum = core.yearSummary(state.data, today);
  const counts = { all: list.length, done: 0, progress: 0, idle: 0 };
  const stands = new Map(list.map((a) => [a.id, core.standing(a, today)]));
  const levels = new Map(list.map((a) => [a.id, stands.get(a.id).level]));
  for (const l of levels.values()) counts[l] += 1;
  const filter = counts[state.bStatus] || state.bStatus === 'all' ? state.bStatus : 'all';
  // The three cards at the top filter the list when tapped; a category chip narrows it further.
  if (!KPI_FILTERS[state.bKpi]) state.bKpi = '';
  const cats = state.data.bestCategories.filter((c) => list.some((a) => a.category === c));
  const hasNoCat = list.some((a) => !a.category);
  const catFilters = [['', 'All'], ...cats.map((c) => [c, c])];
  if (hasNoCat && cats.length) catFilters.push(['__none__', 'Other']);
  if (!catFilters.some(([v]) => v === state.bCat)) state.bCat = '';
  const shown = finderList('b', list)
    .filter((a) => filter === 'all' || levels.get(a.id) === filter)
    .filter((a) => !state.bKpi || KPI_FILTERS[state.bKpi].test(stands.get(a.id)))
    .filter((a) => !state.bCat || (state.bCat === '__none__' ? !a.category : a.category === state.bCat));
  const filtered = filter !== 'all' || state.bKpi || state.bCat || state.bQ.trim();
  const allGold = sum.total > 0 && sum.records === sum.total;
  const kpi = (key, big, label) =>
    `<button type="button" class="kpi${state.bKpi === key ? ' on' : ''}" data-action="b-kpi" data-kpi="${key}" aria-pressed="${state.bKpi === key}"><strong>${big}</strong><span>${label}</span></button>`;
  const catChips = cats.length
    ? `<div class="chips cat-chips" role="group" aria-label="Filter by category">${catFilters
        .map(([v, l]) => `<button type="button" class="chip${state.bCat === v ? ' active' : ''}" data-action="b-cat" data-value="${esc(v)}">${esc(l)}</button>`)
        .join('')}</div>`
    : '';
  const hint = list.length > 1 && canReorder('b') && filter === 'all' ? '<p class="hint">Tip: press and hold a tile, then drag to reorder.</p>' : '';
  return `${tabsView('bests')}
    ${notice}
    <section class="hero">
      <h1>${greeting()} ${greetingIcon()}</h1>
    </section>
    <section class="glance${allGold ? ' gold' : ''}" aria-label="${sum.year} at a glance">
      ${kpi('goals', sum.goals ? `${sum.goalsReached}<small>/${sum.goals}</small>` : '—', sum.goals ? 'Goals reached' : 'No goals set')}
      ${kpi('records', `${sum.records}${allGold ? '<small>/' + sum.total + '</small>' : ''}`, 'Personal Bests beaten')}
      ${kpi('tried', `${sum.active}<small>/${sum.total}</small>`, `Tried in ${sum.year}`)}
    </section>
    ${allGold ? `<button type="button" class="gold-banner" data-action="celebrate">🏆 Every Best Is a Lifetime Best in ${sum.year}!</button>` : ''}
    ${state.bKpi ? `<p class="kpi-note">Showing: ${KPI_FILTERS[state.bKpi].label}. <button type="button" class="link" data-action="b-kpi" data-kpi="${state.bKpi}">Show All</button></p>` : ''}
    ${catChips}
    <div class="toolbar">${finderHTML('b', list.length, statusFilterHTML(filter, counts)) || '<span></span>'}${viewToggle('bests', state.bView)}</div>
    ${shown.length || !list.length ? '' : `<p class="sub">${filtered && (filter !== 'all' || state.bKpi || state.bCat) ? 'Nothing here right now.' : 'Nothing matches your search.'}</p>`}
    ${
      state.bView === 'list'
        ? `<div class="rows">${shown.map((a) => bestRow(a, today)).join('')}</div>
           <button class="row-add" type="button" data-action="new-activity">＋ New Activity</button>`
        : `<div class="cards">
      ${shown.map((a) => cardView(a, today)).join('')}
      <button class="card-add" type="button" data-action="new-activity">
        <span class="plus">＋</span>
        <strong>New Activity</strong>
        <span class="sub">Something new to track</span>
      </button>
    </div>`
    }
    ${hint}
    ${archivedHTML('b', archived)}
    <p class="hint"><button class="link" type="button" data-action="manage-categories" data-scope="b">Manage Categories</button></p>`;
}

// What each of the three cards at the top of the Bests page shows when tapped.
const KPI_FILTERS = {
  goals: { label: 'Goals reached', test: (st) => Boolean(st.goal?.reached) },
  records: { label: 'Personal Bests beaten', test: (st) => hasTrophy(st) },
  tried: { label: 'Tried this year', test: (st) => st.attempted },
};

function goalButtonLabel(a) {
  return a.target == null ? '🎯 Set a Goal' : '🎯 Edit Goal';
}

// Personal Best, this year's Best, and this year's Goal side by side.
function recordStats(a, left, withDates = true, editable = false) {
  const year = core.currentYear();
  const pb = core.personalBest(a);
  const yb = core.yearBest(a, year);
  const target = a.target == null ? '—' : fmtValueHTML(a.target, a.unit);
  // On an activity's page, the Personal Best and year Best tiles can be tapped to change them (including a past result).
  const tapAttr = (action) => (editable ? ` class="tap-stat" data-action="${action}" data-id="${a.id}" role="button" tabindex="0"` : '');
  const cols = [
    `<div${tapAttr('edit-pb-tile')}><span class="label">Personal Best</span><span class="value">${pb ? fmtValueHTML(pb.value, a.unit) : '—'}</span><span class="sub">${pb ? fmtDate(pb.date) : editable ? 'Tap to add' : 'No attempts yet'}</span></div>`,
    `<div${tapAttr('edit-year-best')}><span class="label">${year} Best</span><span class="value">${yb ? fmtValueHTML(yb.value, a.unit) : '—'}</span><span class="sub">${yb ? fmtDate(yb.date) : editable ? 'Tap to add' : `Nothing in ${year} yet`}</span></div>`,
    `<div><span class="label">${year} Goal</span><span class="value">${target}</span>${left !== null && withDates ? `<span class="sub">${daysText(left)}</span>` : ''}</div>`,
  ];
  return { html: cols.join(''), three: true };
}

// One line on how you are doing against the Personal Best. Tap it to add or change the Personal Best.
function oldBestLine(a) {
  const tap = `data-action="edit-oldbest" data-id="${a.id}" role="button" tabindex="0"`;
  const ob = core.oldBest(a);
  if (a.neverDone && !ob) {
    const first = core.sortAttempts(a.attempts)[0];
    return first
      ? `<p class="since">🆕 You had never done this before ${fmtDate(first.date)}, so your first attempt became your Personal Best.</p>`
      : `<p class="since">🆕 Never done this one. Your first attempt will be your Personal Best. <button type="button" class="link" data-action="never-done-off" data-id="${a.id}">Undo</button></p>`;
  }
  if (!ob) {
    const buttons = `<span class="pb-actions"><button type="button" class="btn small" data-action="edit-oldbest" data-id="${a.id}">Add Personal Best</button><button type="button" class="btn small" data-action="never-done" data-id="${a.id}">🆕 Never Done It</button></span>`;
    return `<div class="since">${a.noOldBest ? `No Personal Best to beat for now. It is set from your best when ${core.currentYear()} ends.` : 'No Personal Best to beat yet.'}${buttons}</div>`;
  }
  const st = core.oldBestStatus(a);
  const old = fmtValue(ob.value, a.unit);
  const text = st.beaten
    ? `🏆 You beat your Personal Best of ${old}.`
    : st.gap !== null
      ? `${fmtValue(Number(st.gap.toFixed(4)), a.unit)} to beat your Personal Best of ${old}.`
      : `Beat your Personal Best of ${old} with a new attempt.`;
  return `<p class="since tap" ${tap}>${text} <span class="link">Edit</span></p>`;
}

// Short label for the trend of a Best.
function bestPill(tr) {
  const m = { 'on-track': ['up', '↗ On Track'], 'off-track': ['down', '↘ Off Track'], flat: ['flat', '→ Holding'] }[tr.status];
  return m ? `<span class="pill ${m[0]}">${m[1]}</span>` : '<span class="pill muted">No Trend Yet</span>';
}

// ---------- standing lines: what is done and what is left ----------

const LEVEL_ICON = { done: '✓', progress: '', idle: '' }; // progress and idle are drawn as rings in CSS
const LEVEL_LABEL = { done: 'Done for this year', progress: 'In progress', idle: 'To do: nothing logged this year' };

// Small time gaps read better in seconds: "18 sec", not "0:18 min".
function gapText(gap, a) {
  const unit = core.normalizeUnit(a.unit);
  if (unit === 'min' || unit === 'hr') {
    const secs = core.unitToSeconds(gap, unit);
    if (secs < 60) return `${Number(secs.toFixed(secs < 10 ? 1 : 0))} sec`;
  }
  return fmtValue(Number(gap.toFixed(4)), a.unit);
}

// The goal line, in two parts so it never reads as one long cramped sentence:
// main (what is left) and meta (the details: which goal, how long is left).
function goalParts(a, st, today) {
  const g = st.goal;
  if (!g) return null;
  const left = core.goalDaysLeft(a, today);
  const days = left !== null && !g.reached ? daysText(left) : '';
  const target = fmtValue(g.target, a.unit);
  if (g.reached) return { main: 'Goal reached 🎉', meta: [`${st.year} goal ${target}`], reached: true };
  if (!g.attempted) return { main: `Goal ${target}`, meta: [`No attempts in ${st.year} yet`, days], reached: false };
  return { main: `${gapText(g.gap, a)} to go`, meta: [`${st.year} goal ${target}`, days], reached: false };
}

// The record line: beat it, a new best this year, or how far this year's best is behind it.
const hasTrophy = (st) => st.record === 'beaten' || st.record === 'new';
const trophyBtn = (a) => `<button class="trophy" type="button" data-action="trophy" data-id="${a.id}" aria-label="Personal Best details" title="What does this mean?">🏆</button>`;
// A 🎯 beside the 🏆 once this year's goal is reached. Tap it for the details; the card no longer counts down "to go".
const goalBtn = (a) => `<button class="trophy goal-badge" type="button" data-action="goal-info" data-id="${a.id}" aria-label="Goal reached details" title="Goal reached">🎯</button>`;
const badgesHTML = (a, st) => `${hasTrophy(st) ? trophyBtn(a) : ''}${st.goal?.reached ? goalBtn(a) : ''}`;

function recordLineText(a, st) {
  if (st.record === 'beaten') return 'You beat your Personal Best';
  if (st.record === 'new') return `New Personal Best in ${st.year}`;
  if (st.record === 'gap') return `${gapText(st.recordGap, a)} off your Personal Best`;
  return '';
}

// The one line a compact row has room for: the most useful thing to know.
function headlineText(a, st) {
  const rec = recordLineText(a, st);
  if (rec) return rec;
  if (a.neverDone && !a.attempts.length) return '🆕 Never done · first attempt is a Personal Best';
  if (st.attempted) return st.goal ? `Logged in ${st.year}` : `Logged in ${st.year} · no goal set`;
  return `No attempts in ${st.year} yet`;
}

const levelIcon = (st) => `<span class="lvl ${st.level}" title="${LEVEL_LABEL[st.level]}" aria-label="${LEVEL_LABEL[st.level]}">${LEVEL_ICON[st.level]}</span>`;

function miniStats(a) {
  const year = core.currentYear();
  const pb = core.personalBest(a);
  const yb = core.yearBest(a, year);
  const target = a.target == null ? '—' : fmtValueHTML(a.target, a.unit);
  const cells = [
    `<div><span class="label">Personal Best</span><span class="value">${pb ? fmtValueHTML(pb.value, a.unit) : '—'}</span></div>`,
    `<div><span class="label">${year} Best</span><span class="value">${yb ? fmtValueHTML(yb.value, a.unit) : '—'}</span></div>`,
    `<div><span class="label">${year} Goal</span><span class="value">${target}</span></div>`,
  ];
  return `<div class="mini-stats n${cells.length}">${cells.join('')}</div>`;
}

function cardView(a, today) {
  const st = core.standing(a, today);
  const prog = core.progress(a);
  const tr = core.trend(a);
  const pct = prog ? Math.round(prog.fraction * 100) : 0;
  const noGoal = st.goal ? '' : `No ${st.year} goal. <button class="link" type="button" data-action="set-goal" data-id="${a.id}">Set one</button>`;
  const recordLine = recordLineText(a, st);
  const spark =
    tr.status === 'none'
      ? ''
      : sparkline(tr, {
          target: a.target,
          start: core.oldBest(a)?.value ?? null,
          goalDay: a.goalDate ? core.dayNumber(a.goalDate) : null,
        });
  return `
    <article class="card compact lvl-${st.level}${hasTrophy(st) ? ' gold' : ''}" data-action="open" data-id="${a.id}"${reorderAttr('b')}>
      <div class="card-body">
        <div class="card-head">
          ${levelIcon(st)}
          <h2>${esc(a.name)}</h2>
          ${badgesHTML(a, st)}
          <button class="btn primary small" type="button" data-action="log" data-id="${a.id}">＋ Log</button>
        </div>
        ${miniStats(a)}
        ${prog && st.attempted ? `<div class="progress thin${st.goal?.reached ? ' done' : ''}" role="img" aria-label="${pct} percent of the way to your goal"><span style="width:${pct}%"></span></div>` : ''}
        <ul class="card-lines">
          ${noGoal ? `<li>${noGoal}</li>` : ''}
          ${recordLine && !hasTrophy(st) ? `<li>${recordLine}</li>` : ''}
          ${!st.attempted && !st.goal && !recordLine ? `<li class="muted">${a.neverDone && !a.attempts.length ? '🆕 Never done · your first attempt is a Personal Best' : `No attempts in ${st.year} yet`}</li>` : ''}
        </ul>
        ${spark ? `<div class="card-trend">${spark}${bestPill(tr)}</div>` : ''}
      </div>
    </article>`;
}

function bestRow(a, today) {
  const st = core.standing(a, today);
  const prog = core.progress(a);
  const pct = prog ? Math.round(prog.fraction * 100) : 0;
  const shown = st.yearBest ?? null;
  return `
    <article class="row-card lvl-${st.level}${hasTrophy(st) ? ' gold' : ''}" data-action="open" data-id="${a.id}"${reorderAttr('b')}>
      ${levelIcon(st)}
      <div class="row-main">
        <strong>${esc(a.name)}${badgesHTML(a, st)}</strong>
        <span class="sub row-line">${headlineText(a, st)}</span>
        ${prog && st.attempted ? `<div class="progress thin${st.goal?.reached ? ' done' : ''}"><span style="width:${pct}%"></span></div>` : ''}
      </div>
      <div class="row-side">
        <span class="row-top">${shown ? fmtValue(shown.value, a.unit) : '—'}</span>
        <span class="sub">${st.year} best</span>
      </div>
      <button class="btn primary small plus" type="button" data-action="log" data-id="${a.id}" aria-label="Log attempt for ${esc(a.name)}">＋</button>
    </article>`;
}

function detailView(a) {
  const today = core.todayISO();
  const best = core.currentBest(a);
  const prog = core.progress(a);
  const tr = core.trend(a);
  const left = core.goalDaysLeft(a, today);
  const allHistory = core.sortAttempts(a.attempts).reverse();
  const usedTags = [...new Set(allHistory.flatMap((t) => t.tags ?? []))];
  if (state.tagFilter && !usedTags.includes(state.tagFilter)) state.tagFilter = '';
  const history = state.tagFilter ? allHistory.filter((t) => (t.tags ?? []).includes(state.tagFilter)) : allHistory;
  const insight = core.tagInsight(a);
  const ms = core.milestoneStatus(a);
  const oldId = core.oldBest(a)?.attemptId;
  const pbId = core.personalBest(a)?.attemptId;
  const year = core.currentYear();
  const ybId = core.yearBest(a, year)?.attemptId;
  const range = state.chartRange === 'all' ? 'all' : 'year';
  const chartTr = range === 'year' ? core.trend(a, { year }) : tr;
  const past = core.pastYears(a, today);

  const rows = history
    .map(
      (t) => `
      <li class="attempt${t.id === pbId || t.id === ybId ? ' is-best' : ''}">
        <div class="attempt-main">
          <strong>${fmtValue(t.result, a.unit)}</strong>
          <span class="sub">${fmtDate(t.date)}</span>
          ${t.id === pbId ? '<span class="badge">Personal Best</span>' : ''}${t.id === ybId ? `<span class="badge">${year} Best</span>` : ''}${t.id === oldId && t.id !== pbId ? '<span class="badge">Starting Personal Best</span>' : ''}${core.isNewAttempt(t) ? '' : '<span class="sub">(before 11/15/2026)</span>'}${t.strava ? `<a class="badge strava" href="#/run/${t.strava.id}">Strava</a>` : ''}
        </div>
        ${t.notes ? `<p class="notes">${esc(t.notes)}</p>` : ''}
        ${tagChipsHTML(t.tags)}
        <div class="row-actions">
          <button class="link" data-action="edit-attempt" data-id="${a.id}" data-attempt="${t.id}">Edit</button>
          <button class="link danger" data-action="delete-attempt" data-id="${a.id}" data-attempt="${t.id}">Delete</button>
        </div>
      </li>`,
    )
    .join('');

  const st = core.standing(a, today);
  const goalHero = (() => {
    if (a.target == null) {
      return `<p class="goal-main big muted">No ${year} goal yet</p><p class="sub">Goals are optional. Pick a target to beat this year and see your progress toward it.</p>`;
    }
    const gp = goalParts(a, st, today);
    const meta = [`${a.direction === 'lower' ? 'Lower' : 'Higher'} is better`, a.goalDate ? `by ${fmtDate(a.goalDate)}` : '', !a.reachedGoal && left !== null ? daysText(left) : ''].filter(Boolean);
    return `<div class="goal-hero${a.reachedGoal ? ' good' : ''}"><span class="goal-main big">${gp.main}</span><span class="goal-meta">${st.goal.attempted ? `Goal ${fmtValue(a.target, a.unit)}` : `No attempts in ${year} yet`} · ${meta.join(' · ')}</span></div>
      ${prog ? `<div class="progress${a.reachedGoal ? ' done' : ''}" role="img" aria-label="${Math.round(prog.fraction * 100)} percent of the way to your ${year} goal"><span style="width:${Math.round(prog.fraction * 100)}%"></span></div>` : ''}`;
  })();
  const future = core.futureGoalList(a);

  return `
    <nav class="crumbs"><a href="#/">← All Activities</a></nav>
    <header class="detail-head">
      <div>
        <h1>${esc(a.name)}</h1>
        <p class="sub">${a.direction === 'lower' ? 'Lower is better' : 'Higher is better'}${a.unit ? ` · ${esc(a.unit)}` : ''}${a.category ? ` · ${esc(a.category)}` : ''}</p>
        ${badges(a) ? `<div class="badges">${badges(a)}</div>` : ''}
      </div>
    </header>
    <div class="detail-actions">
      <button class="btn primary" data-action="log" data-id="${a.id}">＋ Log Attempt</button>
      <button class="btn" data-action="edit-activity" data-id="${a.id}">✏️ Edit</button>
    </div>

    <section class="stats big three">${recordStats(a, left, false, true).html}</section>
    <p class="sub tap-hint">Tap Personal Best or ${year} Best to change it, or to add one you set earlier.</p>

    <section class="panel goal-panel">
      <div class="panel-head">
        <h2>🎯 ${year} Goal</h2>
        <button class="btn small" data-action="set-goal" data-id="${a.id}">${goalButtonLabel(a).replace('🎯 ', '')}</button>
      </div>
      ${goalHero}
      ${paceView(a)}
      <div class="panel-sep"></div>
      ${oldBestLine(a)}
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>🗓️ Future Goals</h2>
        <button class="btn small" data-action="add-future-goal" data-id="${a.id}">＋ Add</button>
      </div>
      ${
        future.length
          ? `<ul class="future-list">${future
              .map(
                (g) =>
                  `<li><strong>${g.year}</strong><span>${fmtValue(g.target, a.unit)}</span><span class="sub">${g.goalDate ? `by ${fmtDate(g.goalDate)}` : 'No date'}</span><button class="link" type="button" data-action="edit-future-goal" data-id="${a.id}" data-year="${g.year}">Edit</button></li>`,
              )
              .join('')}</ul>`
          : ''
      }
      <p class="sub">${future.length ? '' : 'Plan ahead with a goal for next year or later. '}The Bests page only shows ${year}’s goal. A planned goal starts on January 1 of its year.</p>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>📈 Trend</h2>
        <div class="chips"><button type="button" class="chip${range === 'year' ? ' active' : ''}" data-action="chart-range" data-range="year">This Year</button><button type="button" class="chip${range === 'all' ? ' active' : ''}" data-action="chart-range" data-range="all">All Time</button></div>
      </div>
      ${trendView(tr)}
      ${range === 'year' && a.goalDate ? '<p class="sub">The dotted vertical line is your goal date.</p>' : ''}
      ${chartView(a, chartTr, range)}
    </section>

    <section class="panel">
      <h2>🕘 History</h2>
      ${insight ? `<p class="sub">Your results are best on average when tagged <strong>${esc(insight.tag)}</strong>.</p>` : ''}
      ${
        usedTags.length
          ? `<div class="chips tag-filter"><button type="button" class="chip${state.tagFilter === '' ? ' active' : ''}" data-action="tag-filter" data-tag="">All</button>${usedTags
              .map((t) => `<button type="button" class="chip${state.tagFilter === t ? ' active' : ''}" data-action="tag-filter" data-tag="${esc(t)}">${esc(t)}</button>`)
              .join('')}</div>`
          : ''
      }
      ${history.length ? `<ul class="attempts">${rows}</ul>` : allHistory.length ? '<p class="sub">No attempts with that tag.</p>' : '<p class="sub">No attempts yet. Tap Log Attempt to add your first.</p>'}
      ${a.startBest ? `<p class="sub start-line">Personal Best entered: ${fmtValue(a.startBest.value, a.unit)} on ${fmtDate(a.startBest.date)}</p>` : ''}
    </section>

    ${
      ms.rows.length
        ? `<section class="panel"><h2>⭐ Milestones</h2>
      <p class="sub">${ms.next ? `Next up: ${fmtValue(ms.next.value, a.unit)}` : 'All milestones reached. Nice work.'}</p>
      <div class="ms-row">${ms.rows.map((r) => `<span class="ms${r.reached ? ' done' : r === ms.next ? ' next' : ''}">${r.reached ? '✓ ' : ''}${fmtValue(r.value, a.unit)}</span>`).join('')}</div></section>`
        : ''
    }

    ${
      past.length
        ? `<section class="panel"><h2>📅 Past Years</h2>
      <ul class="year-list">${past
        .map(
          (y) =>
            `<li><strong>${y.year}</strong><span>${y.best ? fmtValue(y.best.value, a.unit) : '—'}</span><span class="sub">${y.goal ? `Goal ${fmtValue(y.goal.target, a.unit)} · ${y.goal.reached ? 'reached 🎯' : 'not reached'}` : 'No goal'}</span></li>`,
        )
        .join('')}</ul></section>`
        : ''
    }

    <details class="manage">
      <summary>More</summary>
      <div class="row-actions">
        <button class="btn" data-action="archive-activity" data-id="${a.id}">Archive</button>
        <button class="btn danger" data-action="delete-activity" data-id="${a.id}">Delete</button>
      </div>
    </details>`;
}

// ---------- exercises ----------

const fmtWeight = (w, unit) => (w > 0 ? `${fmtNum(w)} ${unit}` : 'bodyweight');

// "3×8 @ 135 lb, 1×6 @ 135 lb": runs of identical sets are grouped.
function setsText(sets, unit, assisted = false, bw = false) {
  const groups = [];
  for (const s of sets) {
    const last = groups[groups.length - 1];
    if (last && last.reps === s.reps && last.weight === s.weight) last.n += 1;
    else groups.push({ n: 1, reps: s.reps, weight: s.weight });
  }
  return groups.map((g) => `${g.n}×${fmtNum(g.reps)}${g.weight > 0 ? ` @ ${bw ? '+' : ''}${fmtNum(g.weight)} ${esc(unit)}${assisted ? ' assist' : ''}` : ''}`).join(', ');
}

function topSetText(st, unit, assisted = false, bw = false) {
  return st.topWeight > 0 ? `${bw ? '+' : ''}${fmtNum(st.topWeight)} ${esc(unit)}${assisted ? ' assist' : ''} × ${fmtNum(st.topReps)}` : `${fmtNum(st.topReps)} reps`;
}

const ICON_TILE = '<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="currentColor"><rect x="2" y="2" width="7" height="7" rx="1.8"/><rect x="11" y="2" width="7" height="7" rx="1.8"/><rect x="2" y="11" width="7" height="7" rx="1.8"/><rect x="11" y="11" width="7" height="7" rx="1.8"/></svg>';
const ICON_LIST = '<svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="currentColor"><rect x="2" y="3" width="16" height="3.4" rx="1.7"/><rect x="2" y="8.3" width="16" height="3.4" rx="1.7"/><rect x="2" y="13.6" width="16" height="3.4" rx="1.7"/></svg>';

function viewToggle(scope, current) {
  const btn = (mode, label, icon) =>
    `<button type="button" class="${current === mode ? 'active' : ''}" data-action="set-view" data-scope="${scope}" data-mode="${mode}" aria-label="${label}" aria-pressed="${current === mode}">${icon}</button>`;
  return `<div class="view-toggle" role="group" aria-label="Layout">${btn('tile', 'Tile view', ICON_TILE)}${btn('list', 'List view', ICON_LIST)}</div>`;
}

function topSetHTML(st, unit, assisted = false, bw = false) {
  return st.topWeight > 0
    ? `${bw ? '+' : ''}${fmtNum(st.topWeight)}<small class="unit"> ${esc(unit)}${assisted ? ' assist' : ''}</small> × ${fmtNum(st.topReps)}`
    : `${fmtNum(st.topReps)}<small class="unit"> reps</small>`;
}

// One short badge that says whether you are progressing, counting both weight and reps.
function trendPill(tr) {
  if (tr.level === 'none') return `<span class="pill muted">${tr.count < 2 ? 'Needs 2 Sessions' : 'No Trend Yet'}</span>`;
  const [arrow, label] = { up: ['↗', 'Progressing'], flat: ['→', 'Holding'], down: ['↘', 'Slipping'] }[tr.level];
  const pct = Math.abs(tr.pct) < 0.05 ? '' : ` ${tr.pct > 0 ? '+' : '−'}${Math.abs(tr.pct).toFixed(1)}%`;
  return `<span class="pill ${tr.level}">${arrow} ${label}${pct}</span>`;
}

// Bodyweight exercises (V42): no weight means just your body, and added weight shows as "+10 lb". The trend scores
// your body plus the added weight, using your latest weigh-in (or a typical weight before your first one).
const isBW = (e) => core.bodyweightExercise(e);
function bodyweightIn(unit) {
  const w = W();
  const last = weight.latest(w);
  if (!last) return null;
  if (w.unit === unit) return last.value;
  return unit === 'kg' ? last.value / 2.20462 : last.value * 2.20462;
}
const exTrend = (e) => core.exerciseTrend(e, { bodyweight: bodyweightIn(e.unit) });

// An exercise logged today turns green with a check mark on the left (V42) and sinks to the end of the list (V41).
const doneToday = (e) => e.sessions.some((s) => s.date === core.todayISO());
const doneMark = '<span class="done-mark" role="img" aria-label="Done today">✓</span>';

function exerciseTile(e) {
  const last = core.lastSession(e);
  const done = doneToday(e);
  const tr = exTrend(e);
  return `
    <article class="card plain${done ? ' done-today' : ''}" data-action="open-exercise" data-id="${e.id}"${done ? '' : reorderAttr('e')}>
      <div class="card-body">
        <div class="card-head">
          ${done ? doneMark : ''}
          <h2>${esc(e.name)}</h2>
          ${e.category ? `<span class="chip static">${esc(e.category)}</span>` : ''}
        </div>
        ${
          last
            ? `<div class="ex-main"><span class="value">${topSetHTML(core.sessionStats(last, e.assisted), e.unit, e.assisted, isBW(e))}</span><span class="sub">${fmtDate(last.date)} · ${e.sessions.length} session${e.sessions.length === 1 ? '' : 's'}</span></div>`
            : '<p class="sub">No sessions yet.</p>'
        }
        <div class="ex-trend">${trendPill(tr)}</div>
        ${sparkline(tr)}
        <div class="card-actions">
          <button class="btn primary small" type="button" data-action="log-session" data-id="${e.id}">＋ Log Session</button>
        </div>
      </div>
    </article>`;
}

function exerciseRow(e) {
  const last = core.lastSession(e);
  const tr = exTrend(e);
  const done = doneToday(e);
  return `
    <article class="row-card ex-row${done ? ' done-today' : ''}" data-action="open-exercise" data-id="${e.id}"${done ? '' : reorderAttr('e')}>
      <div class="row-main">
        <strong>${done ? `${doneMark} ` : ''}${esc(e.name)}</strong>
        <span class="sub">${[e.category, last ? fmtDateShort(last.date) : 'No sessions'].filter(Boolean).map(esc).join(' · ')}</span>
      </div>
      <div class="row-side">
        <span class="row-top">${last ? topSetHTML(core.sessionStats(last, e.assisted), e.unit, e.assisted, isBW(e)) : '—'}</span>
        ${trendPill(tr)}
      </div>
      <button class="btn primary small plus" type="button" data-action="log-session" data-id="${e.id}" aria-label="Log session for ${esc(e.name)}">＋</button>
    </article>`;
}

function exercisesView() {
  const allEx = state.data.exercises;
  const list = allEx.filter((e) => !e.archived);
  const archivedEx = allEx.filter((e) => e.archived);
  const tabs = tabsView('exercises');
  if (!allEx.length) {
    return `${tabs}
      <section class="welcome">
        <h1>Track the Exercises You Like</h1>
        <p class="sub">Add an exercise, then log sets, reps, and weight whenever you do it. You will see whether you are lifting more over time.</p>
        <p class="sub">For example: Incline Smith Bench, Flat Dumbbell Bench, Pull-Ups.</p>
        <p><button class="btn primary big" data-action="new-exercise">＋ Add Your First Exercise</button></p>
      </section>`;
  }

  const cats = state.data.categories.filter((c) => list.some((e) => e.category === c));
  const hasNone = list.some((e) => !e.category);
  const filters = [['', 'All'], ...cats.map((c) => [c, c])];
  if (hasNone && cats.length) filters.push(['__none__', 'Other']);
  if (!filters.some(([v]) => v === state.exFilter)) state.exFilter = '';
  const found = finderList('e', list.filter((e) => !state.exFilter || (state.exFilter === '__none__' ? !e.category : e.category === state.exFilter)));
  const shown = [...found.filter((e) => !doneToday(e)), ...found.filter(doneToday)]; // done today goes last

  const chips = cats.length
    ? `<div class="chips" role="group" aria-label="Filter by category">${filters
        .map(([v, l]) => `<button type="button" class="chip${state.exFilter === v ? ' active' : ''}" data-action="filter" data-cat="${esc(v)}">${esc(l)}</button>`)
        .join('')}</div>`
    : '<span></span>';
  const toggle = viewToggle('exercises', state.exView);

  const body =
    state.exView === 'list'
      ? `<div class="rows">${shown.map(exerciseRow).join('')}</div>
         <button class="row-add" type="button" data-action="new-exercise">＋ New Exercise</button>`
      : `<div class="cards">${shown.map(exerciseTile).join('')}
          <button class="card-add" type="button" data-action="new-exercise">
            <span class="plus">＋</span><strong>New Exercise</strong><span class="sub">Something else to track</span>
          </button></div>`;

  return `${tabs}
    ${heatmapView()}
    <div class="toolbar">${chips}${toggle}</div>
    ${finderHTML('e', list.length)}
    ${body}
    ${archivedHTML('e', archivedEx)}
    <p class="hint"><button class="link" type="button" data-action="manage-categories">Manage Categories</button></p>`;
}

function exerciseDetailView(e) {
  const history = core.sortSessions(e.sessions).reverse();
  const best = core.bestSession(e);
  const last = history[0];
  const tr = exTrend(e);
  const verdict =
    tr.level === 'none'
      ? 'Log one more session to see your trend.'
      : tr.level === 'flat'
        ? `Holding steady across ${tr.count} sessions.`
        : tr.lowerBetter
          ? `Effective assistance ${tr.level === 'up' ? 'down' : 'up'} ${Math.abs(tr.pct).toFixed(1)}% across ${tr.count} sessions.`
          : `Strength score ${tr.level === 'up' ? 'up' : 'down'} ${Math.abs(tr.pct).toFixed(1)}% across ${tr.count} sessions.`;

  if (state.hFor !== e.id) Object.assign(state, { hFor: e.id, hQ: '', hSort: 'newest' });

  return `
    <nav class="crumbs"><a href="#/exercises">← Exercises</a></nav>
    <header class="detail-head">
      <div>
        <h1>${esc(e.name)}</h1>
        <p class="sub">${e.category ? `${esc(e.category)} · ` : ''}Weights in ${esc(e.unit)}${e.assisted ? ' · Assisted (less weight is better)' : ''}</p>
        ${e.notes ? `<p class="ex-notes sub">${esc(e.notes)}</p>` : ''}
      </div>
      <div class="row-actions">
        <button class="btn" data-action="edit-exercise" data-id="${e.id}">Edit Exercise</button>
        <button class="btn" data-action="archive-exercise" data-id="${e.id}">Archive</button>
        <button class="btn danger" data-action="delete-exercise" data-id="${e.id}">Delete</button>
      </div>
    </header>

    <section class="stats big">
      <div>
        <span class="label">Last Session</span>
        <span class="value">${last ? topSetHTML(core.sessionStats(last, e.assisted), e.unit, e.assisted, isBW(e)) : '—'}</span>
        ${last ? `<span class="sub">${fmtDate(last.date)}</span>` : ''}
      </div>
      <div>
        <span class="label">Best Top Set</span>
        <span class="value">${best ? topSetHTML(best.stats, e.unit, e.assisted, isBW(e)) : '—'}</span>
        ${best ? `<span class="sub">${fmtDate(best.session.date)}</span>` : ''}
      </div>
    </section>
    <p class="ex-trend">${trendPill(tr)} <span class="sub">${verdict}</span></p>
    <p><button class="btn primary big" data-action="log-session" data-id="${e.id}">＋ Log Session</button></p>

    <section class="panel">
      <h2>Strength Trend</h2>
      <p class="sub">${tr.bodyweight ? `Your body plus any added weight, combined with reps into one number. Sets with no weight count as just your body${bodyweightIn(e.unit) ? '' : ' (log a weigh-in for a truer score)'}, and any added weight beats none.` : tr.lowerBetter ? 'Assistance and reps combine into one number where lower is better. Less assistance counts for more than extra reps, so a little less assistance with a few fewer reps is still progress.' : 'Weight and reps combine into one number. Weight counts for more than reps, so a heavier set with a few fewer reps scores higher.'}</p>
      ${chartView({ unit: tr.weighted ? e.unit : 'reps', direction: tr.lowerBetter ? 'lower' : 'higher', target: null, startBest: null, attempts: [], trackOnly: true }, tr)}
    </section>

    <section class="panel">
      <h2>History</h2>
      ${history.length ? historyHTML(e) : '<p class="sub">No sessions yet. Tap “Log Session” to add your first.</p>'}
    </section>`;
}

// ---------- exercise history (V41) ----------

const HIST_SORTS = [['newest', 'Newest'], ['oldest', 'Oldest'], ['heaviest', 'Heaviest'], ['volume', 'Most Volume']];

// Every word or number you type has to match. A number matches a weight or a rep count of any set ("135", "8");
// "135x8" matches a set with both; other words match the date, notes and tags.
function sessionMatches(s, q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = `${s.date} ${fmtDate(s.date)} ${s.notes ?? ''} ${(s.tags ?? []).join(' ')}`.toLowerCase();
  return words.every((w) => {
    const pair = w.match(/^(\d+(?:\.\d+)?)[x×](\d+)$/);
    if (pair) return s.sets.some((x) => x.weight === Number(pair[1]) && x.reps === Number(pair[2]));
    if (/^\d+(\.\d+)?$/.test(w)) return s.sets.some((x) => x.weight === Number(w) || x.reps === Number(w)) || text.includes(w);
    return text.includes(w);
  });
}

function historyRows(e) {
  const best = core.bestSession(e);
  const bw = isBW(e);
  const stat = (s) => core.sessionStats(s, e.assisted);
  let list = core.sortSessions(e.sessions).reverse().filter((s) => sessionMatches(s, state.hQ));
  if (state.hSort === 'oldest') list.reverse();
  else if (state.hSort === 'heaviest') list.sort((a, b) => (e.assisted ? stat(a).topWeight - stat(b).topWeight : stat(b).topWeight - stat(a).topWeight) || stat(b).topReps - stat(a).topReps);
  else if (state.hSort === 'volume') list.sort((a, b) => stat(b).volume - stat(a).volume || stat(b).totalReps - stat(a).totalReps);
  if (!list.length) return '<li class="hist-empty sub">No sessions match.</li>';
  return list
    .map((s) => {
      const isBest = best && s.id === best.session.id;
      // Every set is listed with its own weight and reps.
      const sets = s.sets.map((x) => `<span class="set-chip">${x.weight > 0 ? `<b>${bw ? '+' : ''}${fmtNum(x.weight)}</b>×${fmtNum(x.reps)}` : `<b>${fmtNum(x.reps)}</b> reps`}</span>`).join('');
      return `
      <li class="attempt hist-row${isBest ? ' is-best' : ''}">
        <div class="hist-top">
          <strong>${fmtDate(s.date)}</strong>${isBest ? '<span class="badge">Best Top Set</span>' : ''}
          <span class="hist-actions">
            <button class="link" data-action="edit-session" data-id="${e.id}" data-session="${s.id}">Edit</button>
            <button class="link danger" data-action="delete-session" data-id="${e.id}" data-session="${s.id}">Delete</button>
          </span>
        </div>
        <div class="hist-sets" aria-label="Sets">${sets}</div>
        ${s.notes ? `<p class="notes">${esc(s.notes)}</p>` : ''}
        ${tagChipsHTML(s.tags)}
      </li>`;
    })
    .join('');
}

function historyHTML(e) {
  const hasWeight = core.usesWeight(e);
  const total = e.sessions.length;
  return `
    <div class="hist-bar">
      <input type="search" data-hist-q placeholder="Search weight, reps, notes" value="${esc(state.hQ)}" autocomplete="off" aria-label="Search history">
      <label class="finder-sym sort${state.hSort !== 'newest' ? ' on' : ''}"><span aria-hidden="true">⇅</span>
        <select data-hist-sort aria-label="Sort history">${HIST_SORTS.filter(([v]) => hasWeight || v !== 'heaviest').map(([v, l]) => `<option value="${v}"${state.hSort === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
      </label>
    </div>
    <p class="sub hist-key" data-hist-key>${isBW(e) && hasWeight ? `Each set is added weight × reps, in ${esc(e.unit)}. Just reps means bodyweight.` : hasWeight ? `Each set is weight${e.assisted ? ' (assist)' : ''} × reps, in ${esc(e.unit)}.` : 'Reps per set, bodyweight.'} <span data-hist-count>${histCount(e, total)}</span></p>
    <ul class="attempts hist-list" data-hist-list>${historyRows(e)}</ul>`;
}

function histCount(e, total) {
  const n = e.sessions.filter((s) => sessionMatches(s, state.hQ)).length;
  return n === total ? `${total} session${total === 1 ? '' : 's'}` : `${n} of ${total}`;
}

function chartView(a, tr, range = 'all') {
  if (!tr.points.length) return `<p class="sub">${range === 'year' ? `No attempts in ${core.currentYear()} yet. Log one to see the trend.` : 'Log a new attempt to see the trend.'}</p>`;
  const showGoal = range === 'year' && a.target != null && !a.trackOnly;

  const W = 640;
  const H = 300;
  const L = core.isTimeUnit(a.unit) ? 96 : 70;
  const R = 30;
  const T = 34;
  const B = 52;

  const xs = tr.points.map((p) => p.x);
  let xMin = Math.min(...xs);
  let xMax = Math.max(...xs);
  const goalX = showGoal && a.goalDate && tr.useDays ? core.dayNumber(a.goalDate) : null;
  if (goalX !== null) xMax = Math.max(xMax, goalX);
  if (xMin === xMax) {
    xMin -= 1;
    xMax += 1;
  }

  const ys = tr.points.map((p) => p.y);
  if (showGoal) ys.push(a.target);
  const oldRef = a.id ? core.oldBest(a) : null;
  if (oldRef) ys.push(oldRef.value);
  let yMin = Math.min(...ys);
  let yMax = Math.max(...ys);
  const pad = (yMax - yMin) * 0.12 || Math.max(Math.abs(yMax), 1) * 0.1;
  yMin -= pad;
  yMax += pad;

  const sx = (x) => L + ((x - xMin) / (xMax - xMin)) * (W - L - R);
  const sy = (y) => T + (1 - (y - yMin) / (yMax - yMin)) * (H - T - B);
  const out = [];

  for (let i = 0; i <= 3; i++) {
    const v = yMin + ((yMax - yMin) * i) / 3;
    out.push(`<line class="grid" x1="${L}" x2="${W - R}" y1="${sy(v)}" y2="${sy(v)}"/>`);
    out.push(`<text class="axis" x="${L - 10}" y="${sy(v) + 6}" text-anchor="end">${core.isTimeUnit(a.unit) ? core.formatValue(core.roundToSecond(v, a.unit), a.unit) : fmtNum(Number(v.toFixed(2)))}</text>`);
  }

  const refLine = (value, cls, label) =>
    `<line class="${cls}" x1="${L}" x2="${W - R}" y1="${sy(value)}" y2="${sy(value)}"/>` +
    `<text class="ref" x="${L + 6}" y="${sy(value) - 8}" text-anchor="start">${label} ${core.formatValue(value, a.unit)}</text>`;
  if (showGoal) out.push(refLine(a.target, 'target', `${core.goalYear(a)} Goal`));
  if (oldRef) out.push(refLine(oldRef.value, 'start', 'Personal Best'));

  if (goalX !== null) {
    out.push(`<line class="goalline" x1="${sx(goalX)}" x2="${sx(goalX)}" y1="${T - 6}" y2="${H - B}"/>`);
    out.push(`<text class="ref" x="${sx(goalX)}" y="${T - 12}" text-anchor="end">Goal date</text>`);
  }

  if (tr.slope !== null) {
    const dMin = Math.min(...xs);
    const dMax = Math.max(...xs);
    out.push(`<line class="trendline" x1="${sx(dMin)}" y1="${sy(tr.intercept + tr.slope * dMin)}" x2="${sx(dMax)}" y2="${sy(tr.intercept + tr.slope * dMax)}"/>`);
  }

  for (const p of tr.points) {
    out.push(
      `<circle class="dot" cx="${sx(p.x)}" cy="${sy(p.y)}" r="6"><title>${fmtDate(p.date)}: ${fmtValue(p.y, a.unit)}</title></circle>`,
    );
  }

  const first = tr.points[0];
  const last = tr.points[tr.points.length - 1];
  out.push(`<text class="axis" x="${L}" y="${H - 14}" text-anchor="start">${fmtDate(first.date)}</text>`);
  if (goalX !== null) out.push(`<text class="axis" x="${W - R}" y="${H - 14}" text-anchor="end">${fmtDate(a.goalDate)}</text>`);
  else if (last.date !== first.date) out.push(`<text class="axis" x="${W - R}" y="${H - 14}" text-anchor="end">${fmtDate(last.date)}</text>`);

  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Attempt trend chart">${out.join('')}</svg>`;
}

function ideasView() {
  const list = core.sortedIdeas(state.data.ideas);
  const count = list.length;
  const form = `
    <form class="idea-form" data-form="idea-new">
      <label class="sr-only" for="idea-text">New idea</label>
      <textarea id="idea-text" name="text" rows="3" placeholder="Write an idea…"></textarea>
      <button class="btn primary" type="submit">Add Idea</button>
    </form>`;
  const tools = count
    ? `<div class="idea-tools">
         <span class="sub">${count} idea${count === 1 ? '' : 's'}</span>
         <span class="grow"></span>
         <button class="btn" data-action="copy-ideas">Copy All</button>
         <button class="btn danger" data-action="delete-all-ideas">Delete All</button>
       </div>`
    : '';
  const items = list
    .map(
      (i) =>
      i.id === state.ideaEdit
        ? `<li class="idea editing" data-id="${i.id}">
        <form data-form="idea-edit" data-id="${i.id}">
          <label class="sr-only" for="idea-edit-text">Edit idea</label>
          <textarea id="idea-edit-text" name="text" rows="4">${esc(i.text)}</textarea>
          <div class="idea-meta">
            <button class="link" type="button" data-action="cancel-idea-edit">Cancel</button>
            <button class="btn primary small" type="submit">Save</button>
          </div>
        </form>
      </li>`
        : `<li class="idea" data-id="${i.id}" data-reorder="i" data-action="edit-idea">
        <div class="idea-text">${esc(i.text)}</div>
        <div class="idea-meta">
          <span class="sub">${fmtDateTime(i.createdAt)}</span>
          <span class="idea-btns">
            <button class="link" data-action="edit-idea" data-id="${i.id}">Edit</button>
            <button class="link icon-btn" data-action="copy-idea" data-id="${i.id}" aria-label="Copy this idea" title="Copy">⧉</button>
            <button class="link danger" data-action="delete-idea" data-id="${i.id}">Delete</button>
          </span>
        </div>
      </li>`,
    )
    .join('');
  return `
    <nav class="crumbs"><a href="#/">← All Activities</a></nav>
    <h1>💡 Ideas</h1>
    <p class="sub">Write ideas as they come. Copy them all when you want to take them back to Claude.</p>
    ${form}
    ${tools}
    ${count ? `<ul class="ideas">${items}</ul>` : '<p class="empty-note">No ideas yet.</p>'}`;
}

function versionsView() {
  const items = VERSIONS.map(
    (v, i) => `
      <details class="version"${i === 0 ? ' open' : ''}>
        <summary>
          <span class="version-title"><span class="badge">${esc(v.number)}</span><strong>${esc(v.title)}</strong></span>
          <span class="version-date">${fmtDate(v.date)}</span>
        </summary>
        <ul>${v.changes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
      </details>`,
  ).join('');
  return `
    <nav class="crumbs"><a href="#/">← All Activities</a></nav>
    <h1>Version History</h1>
    <p class="sub">Every version of the app, newest first.</p>
    <div class="versions">${items}</div>`;
}

function recordsView() {
  const log = core.recordsLog(state.data);
  const items = log
    .map((r) => {
      const link = r.kind === 'best' ? `#/activity/${r.id}` : `#/exercise/${r.id}`;
      const what = r.kind === 'best' ? fmtValue(r.value, r.unit) : topSetText(r.stats, r.unit, r.assisted);
      return `<li class="rec"><span class="rec-dot" aria-hidden="true"></span>
        <div><a href="${link}"><strong>${esc(r.name)}</strong></a> <span class="rec-val">${what}</span>
        <div class="sub">${fmtDate(r.date)}</div>
        <div class="tag-row">${r.badges.map((b) => `<span class="tag hot">${esc(b)}</span>`).join('')}</div></div></li>`;
    })
    .join('');
  return `<nav class="crumbs"><a href="#/">← All Activities</a></nav>
    <h1>Records</h1>
    <p class="sub">Every Personal Best beaten, year goal reached, and new bests, newest first.</p>
    ${log.length ? `<ul class="records">${items}</ul>` : '<p class="sub">No records yet. Your first new best will show up here.</p>'}`;
}

// ---------- year in review ----------

const MONTH_LETTERS = 'JFMAMJJASOND';
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function reviewView(year) {
  const r = core.yearReview(state.data, year);
  const years = core.reviewYears(state.data);
  const i = years.indexOf(year);
  const older = i >= 0 ? years[i + 1] : null;
  const newer = i > 0 ? years[i - 1] : null;
  const head = `<nav class="crumbs"><a href="#/">← All Activities</a></nav>
    <div class="yr-nav">
      ${older ? `<a href="#/review/${older}">← ${older}</a>` : '<span></span>'}
      <h1>${year} In Review</h1>
      ${newer ? `<a href="#/review/${newer}">${newer} →</a>` : '<span></span>'}
    </div>`;
  if (!r.days) return `${head}<p class="sub">Nothing logged in ${year} yet.</p>`;

  const stat = (n, label) => `<div><strong>${n}</strong><span>${label}</span></div>`;
  const stats = [stat(r.days, 'Days Logged'), stat(r.attempts, 'Attempts'), stat(r.sessions, 'Sessions'), stat(r.records.length, 'New Bests')].join('');

  const max = Math.max(...r.months, 1);
  const bars = r.months
    .map((n, m) => `<div class="yr-col" title="${MONTH_NAMES[m]}: ${n} day${n === 1 ? '' : 's'}"><span class="yr-bar" style="height:${Math.round((n / max) * 100)}%"></span><span class="yr-m">${MONTH_LETTERS[m]}</span></div>`)
    .join('');
  const facts = [
    r.topMonth !== null ? `Busiest month: ${MONTH_NAMES[r.topMonth]} (${r.months[r.topMonth]} days)` : '',
    r.streak > 1 ? `Longest streak: ${r.streak} days in a row` : '',
    r.sets ? `${r.sets} sets logged` : '',
    ...Object.entries(r.volumes).map(([unit, v]) => `${Math.round(v).toLocaleString()} ${unit} lifted in total`),
  ].filter(Boolean);

  const recs = r.records
    .slice(0, 8)
    .map((x) => {
      const link = x.kind === 'best' ? `#/activity/${x.id}` : `#/exercise/${x.id}`;
      const what = x.kind === 'best' ? fmtValue(x.value, x.unit) : topSetText(x.stats, x.unit, x.assisted);
      return `<li><a href="${link}"><strong>${esc(x.name)}</strong></a> <span class="rec-val">${what}</span> <span class="sub">${fmtDateShort(x.date)} · ${esc(x.badges[0])}</span></li>`;
    })
    .join('');

  const goalRows = r.activities
    .filter((a) => a.goal)
    .map((a) => `<li><span>${a.goal.reached ? '✅' : '⬜'} <a href="#/activity/${a.id}">${esc(a.name)}</a></span><span class="sub">🎯 ${fmtValue(a.goal.target, a.unit)} · ${a.goal.reached ? 'Reached' : 'Not reached'}</span></li>`)
    .join('');

  const actRows = r.activities
    .filter((a) => a.attempts)
    .map((a) => {
      const move = a.attempts > 1 && a.first !== a.best ? `${fmtValue(a.first, a.unit)} → ${fmtValue(a.best, a.unit)}${a.change ? ` · ${(a.change * 100).toFixed(1)}% better` : ''}` : `Best ${fmtValue(a.best, a.unit)}`;
      return `<li><span><a href="#/activity/${a.id}"><strong>${esc(a.name)}</strong></a><span class="sub"> ${a.attempts} attempt${a.attempts === 1 ? '' : 's'}</span></span><span class="sub">${move}</span></li>`;
    })
    .join('');

  const exRows = r.exercises
    .map((e) => {
      const move = e.sessions > 1 ? `${topSetText(e.first, e.unit, e.assisted)} → ${topSetText(e.best, e.unit, e.assisted)}` : `Top set ${topSetText(e.best, e.unit, e.assisted)}`;
      return `<li><span><a href="#/exercise/${e.id}"><strong>${esc(e.name)}</strong></a><span class="sub"> ${e.sessions} session${e.sessions === 1 ? '' : 's'}</span></span><span class="sub">${move}</span></li>`;
    })
    .join('');

  return `${head}
    <section class="yr-card"><div class="yr-stats">${stats}</div></section>
    <section class="yr-card"><h2>Days Logged By Month</h2><div class="yr-months">${bars}</div>
      ${facts.length ? `<ul class="yr-facts">${facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}</section>
    ${recs ? `<section class="yr-card"><h2>New Bests</h2><ul class="yr-list">${recs}</ul>${r.records.length > 8 ? '<p class="sub"><a href="#/records">See all in Records</a></p>' : ''}</section>` : ''}
    ${goalRows ? `<section class="yr-card"><h2>Goals · ${r.goals.reached} Of ${r.goals.total} Reached</h2><ul class="yr-list">${goalRows}</ul></section>` : ''}
    ${actRows ? `<section class="yr-card"><h2>Activities</h2><ul class="yr-list">${actRows}</ul></section>` : ''}
    ${exRows ? `<section class="yr-card"><h2>Exercises</h2><ul class="yr-list">${exRows}</ul></section>` : ''}`;
}

// ---------- quick log ----------

const quickEl = $('#quick');

// A short list to pick from, most recently used first, then the usual log form opens.
// ＋ Log: first choose what to log (Weight, Best or Exercise), then go straight to a screen for it.
// Best and Exercise ask which one, most recently logged first, with search once the list gets long.
function openQuickLog(kind = 'choose') {
  const list = $('#quick-list');
  quickEl.dataset.kind = kind;
  quickEl.classList.toggle('choosing', kind === 'choose');
  if (kind === 'choose') {
    const w = W();
    const lastW = weight.latest(w);
    const acts = state.data.activities.filter((x) => !x.archived).length;
    const exs = state.data.exercises.filter((x) => !x.archived).length;
    $('#quick-title').textContent = 'What Are You Logging?';
    list.innerHTML = `
      <button type="button" class="log-choice" data-quick-kind="weight"><span class="log-icon" aria-hidden="true">⚖️</span><span><strong>Weight</strong><span class="sub">${lastW ? `Last: ${fmtW(lastW.value, w.unit)} · ${fmtDateShort(lastW.date)}` : 'Log today’s weight'}</span></span></button>
      <button type="button" class="log-choice" data-quick-kind="attempt"><span class="log-icon" aria-hidden="true">🏆</span><span><strong>Best</strong><span class="sub">${acts > 1 ? `An attempt at one of your ${acts} Bests` : acts ? `An attempt at ${esc(state.data.activities.find((x) => !x.archived).name)}` : 'Add your first Best'}</span></span></button>
      <button type="button" class="log-choice" data-quick-kind="new-exercise"><span class="log-icon" aria-hidden="true">🏋️</span><span><strong>Exercise</strong><span class="sub">${exs ? 'Add a new exercise and log it' : 'Add your first exercise'}</span></span></button>
      <button type="button" class="log-choice" data-quick-kind="retro"><span class="log-icon" aria-hidden="true">📅</span><span><strong>Retroactive Exercise</strong><span class="sub">Mark a day you exercised</span></span></button>`;
    if (!quickEl.open) quickEl.showModal();
    return;
  }
  if (kind === 'weight') {
    if (quickEl.open) quickEl.close();
    openWeightDialog();
    return;
  }
  // ＋ Log → Exercise is for a new exercise (V42): no list to pick from. Existing exercises log from their own ＋.
  if (kind === 'new-exercise') {
    if (quickEl.open) quickEl.close();
    openExerciseDialog(null, { thenLog: true });
    return;
  }
  if (kind === 'retro') {
    if (quickEl.open) quickEl.close();
    openRetroDialog();
    return;
  }
  const isSession = kind === 'session';
  const items = (isSession ? state.data.exercises : state.data.activities).filter((x) => !x.archived);
  if (items.length <= 1) {
    if (quickEl.open) quickEl.close();
    if (!items.length) (isSession ? openExerciseDialog : openActivityDialog)();
    else (isSession ? openSessionDialog : openAttemptDialog)(items[0].id);
    return;
  }
  const lastOf = (x) => (isSession ? core.lastSession(x) : core.sortAttempts(x.attempts).at(-1)) ?? null;
  const rank = (x) => {
    const l = lastOf(x);
    return l ? [l.date, l.createdAt ?? 0] : ['', 0];
  };
  items.sort((p, q) => {
    const [pd, pc] = rank(p);
    const [qd, qc] = rank(q);
    return pd !== qd ? (pd < qd ? 1 : -1) : qc - pc;
  });
  $('#quick-title').textContent = isSession ? 'Which Exercise?' : 'Which Best?';
  list.innerHTML = `
    <button type="button" class="quick-back" data-quick-kind="choose">← Back</button>
    ${items.length > 6 ? `<input type="search" class="quick-search" placeholder="Search" aria-label="Search" autocomplete="off" data-quick-search>` : ''}
    ${items
      .map((x) => {
        const l = lastOf(x);
        const last = l ? (isSession ? `${topSetText(core.sessionStats(l, x.assisted), x.unit, x.assisted, isBW(x))} · ${fmtDateShort(l.date)}` : `${fmtValue(l.result, x.unit)} · ${fmtDateShort(l.date)}`) : 'Nothing logged yet';
        return `<button type="button" class="quick-item" data-quick-id="${x.id}" data-name="${esc(x.name.toLowerCase())}"><strong>${esc(x.name)}</strong><span class="sub">${last}</span></button>`;
      })
      .join('')}
    <button type="button" class="quick-new" data-quick-new="${kind}">＋ New ${isSession ? 'Exercise' : 'Best'}</button>`;
  if (!quickEl.open) quickEl.showModal();
  list.scrollTop = 0;
}

quickEl.addEventListener('click', (e) => {
  if (e.target === quickEl || e.target.closest('[data-close-quick]')) {
    quickEl.close();
    return;
  }
  const k = e.target.closest('[data-quick-kind]');
  if (k) {
    openQuickLog(k.dataset.quickKind);
    return;
  }
  const n = e.target.closest('[data-quick-new]');
  if (n) {
    quickEl.close();
    (n.dataset.quickNew === 'session' ? openExerciseDialog : openActivityDialog)();
    return;
  }
  const b = e.target.closest('[data-quick-id]');
  if (!b) return;
  quickEl.close();
  (quickEl.dataset.kind === 'session' ? openSessionDialog : openAttemptDialog)(b.dataset.quickId);
});
quickEl.addEventListener('input', (e) => {
  if (!e.target.matches('[data-quick-search]')) return;
  const q = e.target.value.trim().toLowerCase();
  quickEl.querySelectorAll('.quick-item').forEach((b) => (b.hidden = q !== '' && !b.dataset.name.includes(q)));
});

// Links like #/quick-log (from an app shortcut) open the picker over the right screen.
function handleQuickRoute() {
  const m = location.hash.match(/^#\/quick-(log|session|weight)$/);
  if (!m) return false;
  history.replaceState(null, '', m[1] === 'session' ? '#/exercises' : m[1] === 'weight' ? '#/weight' : '#/');
  render();
  openQuickLog(m[1] === 'session' ? 'session' : m[1] === 'weight' ? 'weight' : 'choose');
  return true;
}

// ---------- weekly summary ----------

const WEEKLY_KEY = 'pbt.weeklyShown';

function weekBlock(title, w, prev) {
  const delta = prev ? w.days - prev.days : null;
  const dtxt = delta === null || delta === 0 ? '' : ` <span class="${delta > 0 ? 'up' : 'down'}">${delta > 0 ? '▲' : '▼'} ${Math.abs(delta)}</span>`;
  const recs = w.records.length
    ? `<ul class="wk-records">${w.records.slice(0, 5).map((r) => `<li>🔥 ${esc(r.name)} · ${esc(r.badges[0])}</li>`).join('')}</ul>`
    : '';
  return `<section class="wk"><h3>${title}</h3>
    <div class="wk-stats">
      <div><strong>${w.days}</strong><span>Exercise Days${dtxt}</span></div>
      <div><strong>${w.attempts}</strong><span>Attempts</span></div>
      <div><strong>${w.sessions}</strong><span>Sessions</span></div>
      <div><strong>${w.records.length}</strong><span>Records</span></div>
    </div>${recs}</section>`;
}

function showWeekly() {
  const mon = core.mondayOf(core.todayISO());
  const dates = allExerciseDates();
  const sum = (start) => ({ ...core.weekSummary(state.data, start), days: stats.countBetween(dates, start, core.addDaysISO(start, 6)) });
  const last = sum(core.addDaysISO(mon, -7));
  const before = sum(core.addDaysISO(mon, -14));
  const now = sum(mon);
  weeklyEl.innerHTML = `<div class="wn">
      <button class="btn ghost wk-close" type="button" data-wk-close aria-label="Close">✕</button>
      <h2>Weekly Summary</h2>
      ${weekBlock('Last Week', last, before)}
      ${weekBlock('This Week So Far', now, last)}
      <div class="dlg-actions"><a class="btn" href="#/stats" data-wk-close>📊 All Stats</a><span class="grow"></span><button class="btn primary" type="button" data-wk-close>Got It</button></div>
    </div>`;
  if (!weeklyEl.open) weeklyEl.showModal();
  weeklyEl.scrollTop = 0;
}

function showDay(date) {
  const atts = [];
  for (const a of state.data.activities) for (const t of a.attempts) if (t.date === date) atts.push({ a, t });
  const sess = [];
  for (const e of state.data.exercises) for (const x of e.sessions) if (x.date === date) sess.push({ e, x });
  const recs = core.recordsLog(state.data).filter((r) => r.date === date);
  const attHTML = atts
    .map(({ a, t }) => `<li><a href="#/activity/${a.id}" data-wk-close><strong>${esc(a.name)}</strong></a> ${fmtValue(t.result, a.unit)}${t.notes ? `<div class="sub">${esc(t.notes)}</div>` : ''}${tagChipsHTML(t.tags)}</li>`)
    .join('');
  const sesHTML = sess
    .map(({ e, x }) => {
      const st = core.sessionStats(x, e.assisted);
      return `<li><a href="#/exercise/${e.id}" data-wk-close><strong>${esc(e.name)}</strong></a> ${setsText(x.sets, e.unit, e.assisted, isBW(e))}<div class="sub">${x.sets.length} set${x.sets.length === 1 ? '' : 's'}${st.volume ? ` · ${fmtNum(st.volume)} ${esc(e.unit)} total volume` : ''}</div>${x.notes ? `<div class="sub">${esc(x.notes)}</div>` : ''}${tagChipsHTML(x.tags)}</li>`;
    })
    .join('');
  const marked = stats.manualDays(state.data).has(date);
  const empty = !atts.length && !sess.length && !marked;
  weeklyEl.innerHTML = `<div class="wn">
    <button class="btn ghost wk-close" type="button" data-wk-close aria-label="Close">✕</button>
    <h2>${fmtDate(date)}</h2>
    ${empty ? '<p class="sub">Nothing logged this day.</p>' : ''}
    ${atts.length ? `<section class="wk"><h3>Bests</h3><ul class="day-list">${attHTML}</ul></section>` : ''}
    ${sess.length ? `<section class="wk"><h3>Exercises</h3><ul class="day-list">${sesHTML}</ul></section>` : ''}
    ${marked ? '<p class="sub">📅 Marked as an exercise day (Retroactive Exercise).</p>' : ''}
    ${recs.length ? `<p class="sub">🔥 ${recs.map((r) => `${esc(r.name)} · ${esc(r.badges[0])}`).join(', ')}</p>` : ''}
  </div>`;
  if (!weeklyEl.open) weeklyEl.showModal();
}

function checkWeekly() {
  if (whatsNewEl.open || new Date().getDay() !== 1) return;
  const today = core.todayISO();
  try {
    if (localStorage.getItem(WEEKLY_KEY) === today) return;
    localStorage.setItem(WEEKLY_KEY, today);
  } catch {
    /* storage unavailable */
  }
  showWeekly();
}

// ---------- stats page (V42) ----------
// 📊 opens this page (it used to open the weekly summary pop-up). It holds the exercise-days goal for a year with its
// chart (a dashed straight line for where you should be, a solid line for the days you have done), the key numbers
// (KPIs, which you can hide, add back and drag into your own order), days per month, and this week against last week.

const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// Strava runs and rides count as exercise days too.
const stravaDates = () => S.all.map((r) => String(r.date ?? '').slice(0, 10)).filter(core.isISODate);
const allExerciseDates = () => stats.exerciseDates(state.data, stravaDates());
const stravaCounts = () => ({ runs: S.runs.length, rides: S.rides.length });
const shownKpis = (d = state.data) => stats.shownKpis(d, stravaCounts());
// Saves the shown KPIs. Strava KPIs present now are remembered as added, so hiding them later sticks.
function setKpis(d, ids) {
  d.statsKpis = ids;
  const sc = stravaCounts();
  const now = [...(sc.runs ? stats.STRAVA_RUN_KPIS : []), ...(sc.rides ? stats.STRAVA_RIDE_KPIS : [])];
  d.statsStravaAdded = [...new Set([...(d.statsStravaAdded ?? []), ...now])];
}

function statsYears(dates) {
  const cy = core.currentYear();
  const years = new Set([cy, cy + 1]);
  for (const d of dates) years.add(Number(d.slice(0, 4)));
  for (const y of Object.keys(state.data.dayGoals ?? {})) years.add(Number(y));
  return [...years].filter((y) => y >= cy - 4 && y <= cy + 1).sort((a, b) => a - b);
}

const fmtCompact = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1000)}k` : Math.round(n).toLocaleString());
const fmt1 = (n) => (n == null ? '—' : (Math.round(n * 10) / 10).toFixed(1));

function statsContext(year) {
  const today = core.todayISO();
  const cy = core.currentYear();
  const dates = allExerciseDates();
  const goal = stats.dayGoal(state.data, year);
  const start = goal ? stats.dayGoalStart(state.data, year) : null;
  const from = `${year}-01-01`;
  const asOf = year < cy ? `${year}-12-31` : today;
  return { year, cy, today, dates, goal, start, from, asOf, future: year > cy, prog: stats.yearProgress(dates, year, goal, today, start) };
}

// Each KPI: { value, sub, tone } where tone is '', 'up' or 'down'.
function kpiValue(id, c) {
  const { year, cy, today, dates, goal, from, asOf, future, prog } = c;
  const inYear = (d) => d >= from && d <= asOf;
  const none = (sub) => ({ value: '—', sub, tone: '' });
  switch (id) {
    case 'days':
      return { value: String(prog.done), sub: goal ? `of ${goal}${c.start ? ` since ${fmtDateShort(c.start)}` : ` in ${year}`}` : `in ${year}`, tone: '' };
    case 'pace':
      if (!goal) return none('Set a days goal');
      if (future || !prog.started) return none(`Starts ${fmtDateShort(c.start ?? `${year}-01-01`)}`);
      if (prog.reached) return { value: '🎉', sub: 'Goal reached', tone: 'up' };
      if (prog.diff === 0) return { value: '0', sub: 'Right on pace', tone: 'up' };
      return prog.diff > 0 ? { value: `+${prog.diff}`, sub: `day${prog.diff === 1 ? '' : 's'} ahead`, tone: 'up' } : { value: `−${-prog.diff}`, sub: `day${prog.diff === -1 ? '' : 's'} behind`, tone: 'down' };
    case 'needed':
      if (!goal) return none('Set a days goal');
      if (prog.reached) return { value: '0', sub: 'Goal reached 🎉', tone: 'up' };
      if (prog.perWeekNeeded == null) return none('Year is over');
      return { value: fmt1(Math.min(7, prog.perWeekNeeded)), sub: prog.impossible ? 'Out of reach this year' : 'days a week from here', tone: prog.impossible ? 'down' : '' };
    case 'projected':
      if (future) return none(`Starts Jan 1, ${year}`);
      if (prog.projected == null) return none('Needs a week of data');
      return { value: String(prog.projected), sub: year < cy ? `days in ${year}` : 'days at this pace', tone: goal ? (prog.projected >= goal ? 'up' : 'down') : '' };
    case 'perWeek':
      return prog.perWeek == null ? none(`Starts Jan 1, ${year}`) : { value: fmt1(prog.perWeek), sub: `days a week in ${year}`, tone: '' };
    case 'thisWeek': {
      const mon = core.mondayOf(today);
      const n = stats.countBetween(dates, mon, today);
      const last = stats.countBetween(dates, core.addDaysISO(mon, -7), core.addDaysISO(mon, -1));
      return { value: String(n), sub: `days · last week ${last}`, tone: n > last ? 'up' : '' };
    }
    case 'last30':
      return { value: String(stats.countBetween(dates, core.addDaysISO(today, -29), today)), sub: 'days', tone: '' };
    case 'month': {
      const n = stats.countBetween(dates, `${today.slice(0, 7)}-01`, today);
      return { value: String(n), sub: `days in ${MONTH_NAMES[Number(today.slice(5, 7)) - 1]}`, tone: '' };
    }
    case 'streak': {
      const s = stats.streaks(dates, today);
      return { value: String(s.current), sub: `day${s.current === 1 ? '' : 's'} in a row`, tone: '' };
    }
    case 'bestStreak': {
      const s = stats.streaks(dates, asOf, { from, to: asOf });
      return { value: String(s.best), sub: `days in a row in ${year}`, tone: '' };
    }
    case 'since': {
      const last = stats.lastDate(dates, today);
      if (!last) return none('Nothing yet');
      const n = core.daysBetween(last, today);
      return { value: n === 0 ? 'Today' : n === 1 ? 'Yesterday' : `${n} days`, sub: n > 1 ? `ago · ${fmtDateShort(last)}` : fmtDateShort(last), tone: '' };
    }
    case 'sessions':
      return { value: String(state.data.exercises.reduce((n, e) => n + e.sessions.filter((s) => inYear(s.date)).length, 0)), sub: `exercise sessions in ${year}`, tone: '' };
    case 'attempts':
      return { value: String(state.data.activities.reduce((n, a) => n + a.attempts.filter((t) => inYear(t.date)).length, 0)), sub: `attempts in ${year}`, tone: '' };
    case 'newBests': {
      const n = core.recordsLog(state.data).filter((r) => r.kind === 'best' && inYear(r.date) && r.badges.some((b) => /Personal Best/.test(b))).length;
      return { value: String(n), sub: `lifetime bests in ${year}`, tone: n ? 'up' : '' };
    }
    case 'topSets': {
      const n = core.recordsLog(state.data).filter((r) => r.kind === 'exercise' && inYear(r.date)).length;
      return { value: String(n), sub: `best top sets in ${year}`, tone: n ? 'up' : '' };
    }
    case 'volume':
      return { value: fmtCompact(stats.volumeLb(state.data, from, asOf)), sub: `lb lifted in ${year}`, tone: '' };
    case 'goalsReached': {
      if (year === cy) {
        const s = core.yearSummary(state.data, today);
        return { value: `${s.goalsReached}/${s.goals}`, sub: `Best goals in ${year}`, tone: '' };
      }
      const acts = state.data.activities.filter((a) => !a.archived);
      if (future) return { value: `0/${acts.filter((a) => a.futureGoals?.some((g) => g.year === year)).length}`, sub: `Best goals in ${year}`, tone: '' };
      const hist = acts.flatMap((a) => (a.goalHistory ?? []).filter((h) => h.year === year));
      return { value: `${hist.filter((h) => h.reached).length}/${hist.length}`, sub: `Best goals in ${year}`, tone: '' };
    }
    case 'miles': {
      const t = running.totals(S.all, (r) => inYear(String(r.date ?? '').slice(0, 10)));
      return { value: t.count ? fmtMi(t.miles) : '0', sub: `miles · ${t.count} on Strava`, tone: '' };
    }
    case 'weightChange': {
      const w = W();
      const series = weight.trendSeries(w.entries).filter((p) => p.date <= asOf);
      const end = series.at(-1);
      const start = [...series].reverse().find((p) => p.date < from) ?? series.find((p) => p.date >= from);
      if (!end || !start || end.date < from || start === end) return none('Needs two weigh-ins');
      const d = end.trend - start.trend;
      return { value: fmtDelta(d, w.unit).replace(` ${w.unit}`, ''), sub: `${w.unit} trend since Jan 1`, tone: '' };
    }
    case 'topWeekday': {
      const counts = stats.weekdayCounts(dates, year);
      const max = Math.max(...counts);
      if (!max) return none(`Nothing in ${year} yet`);
      return { value: WEEKDAY_NAMES[counts.indexOf(max)].slice(0, 3), sub: `${max} days in ${year}`, tone: '' };
    }
    case 'topExercise': {
      let top = null;
      for (const e of state.data.exercises) {
        const n = e.sessions.filter((s) => inYear(s.date)).length;
        if (n && (!top || n > top.n)) top = { name: e.name, n };
      }
      return top ? { value: esc(top.name), sub: `${top.n} sessions in ${year}`, tone: '', small: true } : none(`Nothing in ${year} yet`);
    }
    case 'runs':
    case 'runMiles':
    case 'runPace':
    case 'longestRun':
    case 'rides':
    case 'rideMiles':
    case 'stravaHours': {
      const inY = (r) => inYear(String(r.date ?? '').slice(0, 10));
      const list = id === 'stravaHours' ? S.all : id.startsWith('ride') ? S.rides : S.runs;
      if (!list.length) return none('Connect Strava (☰ → Strava)');
      const t = running.totals(list, inY);
      if (id === 'runs') return { value: String(t.count), sub: `runs in ${year}`, tone: '' };
      if (id === 'rides') return { value: String(t.count), sub: `rides in ${year}`, tone: '' };
      if (id === 'runMiles') return { value: fmtMi(t.miles), sub: `miles run in ${year}`, tone: '' };
      if (id === 'rideMiles') return { value: fmtMi(t.miles), sub: `miles ridden in ${year}`, tone: '' };
      if (id === 'stravaHours') return { value: fmtMi(t.moving / 3600), sub: `hours on Strava in ${year}`, tone: '' };
      if (id === 'runPace') return t.pace ? { value: running.fmtClock(t.pace), sub: `per mile in ${year}`, tone: '' } : none(`No runs in ${year}`);
      const long = S.runs.filter(inY).reduce((m, r) => (!m || r.distance > m.distance ? r : m), null);
      return long ? { value: fmtMi(running.miles(long)), sub: `miles · ${fmtDateShort(String(long.date).slice(0, 10))}`, tone: '' } : none(`No runs in ${year}`);
    }
    case 'retro': {
      const n = [...stats.manualDays(state.data)].filter(inYear).length;
      return { value: String(n), sub: `days marked in ${year}`, tone: '' };
    }
    default:
      return none('');
  }
}

// A small ⓘ in the corner of a number explains it (V43).
const KPI_INFO = {
  volume: {
    title: 'Volume Lifted',
    message:
      'Every set you logged this year, weight × reps, added together. 135 lb × 8 reps is 1,080 lb, and three of those sets is 3,240 lb. It shows how much total work you did, so it grows with heavier weights, more reps and more sets. Kilograms are converted to pounds. Bodyweight sets with no weight added and assisted exercises are not counted.',
  },
};

function infoPop({ title, message }) {
  const pop = $('#confirm');
  pop.innerHTML = `<div class="confirm-box">
    <h2>${esc(title)}</h2>
    <p class="sub">${esc(message)}</p>
    <div class="confirm-actions"><span class="grow"></span><button type="button" class="btn primary" data-confirm-no>Got It</button></div>
  </div>`;
  pop.onclick = (e) => {
    if (e.target === pop || e.target.closest('[data-confirm-no]')) pop.close();
  };
  if (!pop.open) pop.showModal();
  pop.querySelector('[data-confirm-no]').focus();
}

function kpiTile(id, c, edit) {
  const v = kpiValue(id, c);
  return `<div class="kpi${v.tone ? ` ${v.tone}` : ''}${edit ? ' editing' : ''}" data-id="${id}"${edit ? ' data-reorder="k"' : ''}>
    ${!edit && KPI_INFO[id] ? `<button type="button" class="kpi-info" data-action="kpi-info" data-id="${id}" aria-label="About ${esc(stats.kpiLabel(id))}">i</button>` : ''}
    <span class="label">${esc(stats.kpiLabel(id))}</span>
    <span class="value${v.small ? ' small' : ''}">${v.value}</span>
    <span class="sub">${esc(v.sub)}</span>
    ${edit ? `<span class="kpi-grip" data-drag-now aria-hidden="true">⠿</span><button type="button" class="kpi-x" data-action="kpi-hide" data-id="${id}" aria-label="Hide ${esc(stats.kpiLabel(id))}">✕</button>` : ''}
  </div>`;
}

// The goal chart: x is the day of the year, y the running count of exercise days.
function dayGoalChart(p) {
  const W_ = 340;
  const H = 210;
  const L = 34;
  const R = 12;
  const T = 14;
  const B = 26;
  const yMax = Math.max(10, p.goal ?? 0, p.done, p.goal ? 0 : Math.ceil((p.projected ?? p.done) * 1.1));
  const nice = yMax <= 20 ? 5 : yMax <= 60 ? 10 : yMax <= 150 ? 25 : yMax <= 300 ? 50 : 100;
  const top = Math.ceil(yMax / nice) * nice;
  const sx = (d) => L + (d / p.total) * (W_ - L - R);
  const sy = (v) => T + (1 - v / top) * (H - T - B);
  const out = [];
  // Grid lines and labels.
  for (let v = 0; v <= top; v += nice) {
    out.push(`<line class="gc-grid" x1="${L}" x2="${W_ - R}" y1="${sy(v).toFixed(1)}" y2="${sy(v).toFixed(1)}"/>`);
    out.push(`<text class="gc-y" x="${L - 6}" y="${(sy(v) + 3.5).toFixed(1)}">${v}</text>`);
  }
  // Month letters at the middle of each month.
  const letters = 'JFMAMJJASOND';
  for (let m = 0; m < 12; m++) {
    const start = stats.dayOfYear(`${p.year}-${String(m + 1).padStart(2, '0')}-01`) - 1;
    const mid = start + 15;
    if (m) out.push(`<line class="gc-tick" x1="${sx(start).toFixed(1)}" x2="${sx(start).toFixed(1)}" y1="${H - B}" y2="${H - B + 4}"/>`);
    out.push(`<text class="gc-x" x="${sx(mid).toFixed(1)}" y="${H - B + 16}">${letters[m]}</text>`);
  }
  // Where you should be: a straight dashed line from zero to the goal on December 31.
  if (p.goal) {
    out.push(`<line class="gc-pace" x1="${sx(p.startDay - 1)}" y1="${sy(0)}" x2="${sx(p.total)}" y2="${sy(p.goal)}"/>`);
    out.push(`<text class="gc-goal" x="${W_ - R}" y="${(sy(p.goal) - 6).toFixed(1)}">Goal ${p.goal}</text>`);
  }
  // Your days: a solid line of the running total, through the end of today.
  if (p.series.length) {
    const o = p.startDay - 1; // series[0] is the goal's first day
    const pts = [`${sx(o).toFixed(1)},${sy(0).toFixed(1)}`];
    p.series.forEach((v, i) => {
      // Only corners are needed: a point where the count changes, and the last day.
      if (i === p.series.length - 1 || p.series[i + 1] !== v || (i > 0 && p.series[i - 1] !== v)) pts.push(`${sx(o + i + 1).toFixed(1)},${sy(v).toFixed(1)}`);
    });
    const area = `${pts.join(' ')} ${sx(o + p.series.length).toFixed(1)},${sy(0).toFixed(1)}`;
    out.push(`<polygon class="gc-area" points="${area}"/>`);
    out.push(`<polyline class="gc-line${p.goal && p.diff < 0 ? ' behind' : ''}" points="${pts.join(' ')}"/>`);
    const cx = sx(o + p.series.length);
    const cy = sy(p.done);
    out.push(`<circle class="gc-dot${p.goal && p.diff < 0 ? ' behind' : ''}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5"/>`);
    if (p.goal && p.expected != null && p.elapsed < p.total) out.push(`<circle class="gc-should" cx="${cx.toFixed(1)}" cy="${sy(p.expected).toFixed(1)}" r="3"/>`);
  }
  return `<svg class="goal-chart" viewBox="0 0 ${W_} ${H}" role="img" aria-label="Exercise days in ${p.year}${p.goal ? ` against a goal of ${p.goal}` : ''}">${out.join('')}</svg>
    <div class="gc-legend"><span><i class="lg-solid"></i>Your days</span>${p.goal ? '<span><i class="lg-dash"></i>Where you should be</span>' : ''}</div>`;
}

function goalPanel(c) {
  const p = c.prog;
  const { year, goal, future } = c;
  let status = '';
  if (goal && !future && p.started) {
    if (p.reached) status = `<span class="pill up">🎉 Goal reached</span>`;
    else if (p.diff > 0) status = `<span class="pill up">↗ ${p.diff} day${p.diff === 1 ? '' : 's'} ahead</span>`;
    else if (p.diff < 0) status = `<span class="pill down">↘ ${-p.diff} day${p.diff === -1 ? '' : 's'} behind</span>`;
    else status = `<span class="pill flat">→ Right on pace</span>`;
  }
  const detail = !goal
    ? `Set a goal for how many days you will exercise in ${year}, and the chart shows where you should be each day.`
    : future || !p.started
      ? `Starts ${c.start ? fmtDate(c.start) : 'January 1'}. That is ${fmt1((goal / p.span) * 7)} days a week, or about ${Math.round((goal / p.span) * 30.44)} a month.`
      : p.reached
        ? `You hit ${goal} days${p.elapsed < p.total ? ` with ${p.total - p.elapsed} days of ${year} to spare` : ''}.`
        : p.perWeekNeeded != null
          ? `${p.toGo} to go: ${fmt1(Math.min(7, p.perWeekNeeded))} days a week from here${p.impossible ? ', more days than are left' : ''}. You should be at ${Math.round(p.expected)} today.`
          : `Finished ${year} with ${p.done} of ${goal}.`;
  // A goal that started partway through the year says so, quietly (V43).
  const since = goal && c.start && p.started ? ` <span class="gp-since">Counting from ${fmtDateShort(c.start)}.</span>` : '';
  return `<section class="panel goal-panel">
    <div class="panel-head">
      <h2>🎯 ${year} Exercise Days</h2>
      <button class="btn small" type="button" data-action="day-goal" data-year="${year}">${goal ? 'Edit Goal' : 'Set Goal'}</button>
    </div>
    <div class="gp-big"><strong>${p.done}</strong><span>${goal ? `of ${goal} days` : `day${p.done === 1 ? '' : 's'}`}</span>${status}</div>
    ${dayGoalChart(p)}
    <p class="sub gp-detail">${detail}${since}</p>
  </section>`;
}

function monthBars(c) {
  const counts = stats.monthCounts(c.dates, c.year);
  // Goal pace per day, from the goal's start date. Each month's line is the pace times that month's goal days.
  const per = c.goal ? c.goal / c.prog.span : null;
  const goalDays = (m, dim) => {
    const first = stats.dayOfYear(`${c.year}-${String(m + 1).padStart(2, '0')}-01`);
    return Math.max(0, Math.min(dim, first + dim - c.prog.startDay));
  };
  // Headroom above the tallest bar or line. Without it a 31-day month's line sat exactly on the top edge and was cut
  // off, which is why only the 30-day months (and February) showed one in V42.
  const max = Math.max(1, ...counts, per ? per * 31 : 0) * 1.15;
  const cm = c.year === c.cy ? Number(c.today.slice(5, 7)) - 1 : c.year < c.cy ? 11 : -1;
  const bars = counts
    .map((n, m) => {
      const dim = new Date(c.year, m + 1, 0).getDate();
      const gd = per ? goalDays(m, dim) : 0;
      const target = gd ? per * gd : null;
      const hit = target != null && m <= cm && n >= Math.round(target);
      return `<div class="mb${m > cm ? ' later' : ''}${hit ? ' hit' : ''}" title="${MONTH_NAMES[m]}: ${n} days">
        <span class="mb-n">${m <= cm ? n : ''}</span>
        <span class="mb-track">${target != null ? `<i class="mb-target" style="bottom:${((target / max) * 100).toFixed(1)}%"></i>` : ''}<span class="mb-fill" style="height:${((n / max) * 100).toFixed(1)}%"></span></span>
        <span class="mb-m">${MONTH_NAMES[m][0]}</span>
      </div>`;
    })
    .join('');
  return `<section class="panel"><h2>Days Each Month</h2>
    <div class="month-bars">${bars}</div>
    ${per ? `<p class="sub">The line in each bar is the goal pace for that month (about ${Math.round(per * 30.44)} days). Green means you hit it.</p>` : ''}
  </section>`;
}

function weekCompare(c) {
  const mon = core.mondayOf(c.today);
  const withDays = (start) => ({ ...core.weekSummary(state.data, start), days: stats.countBetween(c.dates, start, core.addDaysISO(start, 6)) });
  const now = withDays(mon);
  const last = withDays(core.addDaysISO(mon, -7));
  const before = withDays(core.addDaysISO(mon, -14));
  return `<div class="stats-weeks">${weekBlock('This Week So Far', now, last)}${weekBlock('Last Week', last, before)}</div>`;
}

const PENCIL_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M13.5 6.5l4 4" stroke="currentColor" stroke-width="1.9"/></svg>';

function statsView() {
  const dates = allExerciseDates();
  const years = statsYears(dates);
  if (!years.includes(state.statsYear)) state.statsYear = core.currentYear();
  const c = statsContext(state.statsYear);
  const edit = state.statsEdit;
  const shown = shownKpis();
  const hidden = stats.hiddenKpis(state.data, stravaCounts());
  // Strava runs or rides just arrived and the list was customized: add their numbers once (V43).
  const toAdd = stats.stravaKpisToAdd(state.data, stravaCounts());
  if (toAdd.length) setTimeout(() => commit((d) => setKpis(d, [...shownKpis(d), ...stats.stravaKpisToAdd(d, stravaCounts())])), 0);
  const yearChips = `<div class="chips" role="group" aria-label="Year">${years
    .map((y) => `<button type="button" class="chip${y === c.year ? ' active' : ''}" data-action="stats-year" data-year="${y}">${y}</button>`)
    .join('')}</div>`;
  const editBar = edit
    ? `<p class="sub kpi-hint">Drag ⠿ to move a number, ✕ to hide it. Tap one below to add it.</p>`
    : '';
  const addList = edit
    ? `<div class="kpi-add">${hidden.length ? hidden.map((id) => `<button type="button" class="chip" data-action="kpi-show" data-id="${id}">＋ ${esc(stats.kpiLabel(id))}</button>`).join('') : '<span class="sub">Every number is showing.</span>'}</div>
       <p class="hint"><button class="link" type="button" data-action="kpi-reset">Reset to Default</button></p>`
    : '';
  return `${tabsView('')}
    <header class="stats-head"><h1>Stats</h1>${yearChips}</header>
    ${goalPanel(c)}
    <section class="panel">
      <div class="panel-head"><h2>At a Glance</h2>${edit ? '<button class="btn small primary" type="button" data-action="kpi-edit">Done</button>' : `<button class="icon-edit" type="button" data-action="kpi-edit" aria-label="Edit">${PENCIL_SVG}</button>`}</div>
      ${editBar}
      ${shown.length ? `<div class="kpi-grid">${shown.map((id) => kpiTile(id, c, edit)).join('')}</div>` : '<p class="sub">Nothing showing. Tap the pencil to add some.</p>'}
      ${addList}
    </section>
    ${monthBars(c)}
    <section class="panel"><h2>This Week vs. Last Week</h2>${weekCompare(c)}</section>
    <p class="hint">Exercise days count Best attempts, exercise sessions, Strava runs and rides, and days marked with ＋ Log → Retroactive Exercise.</p>`;
}

function openDayGoalDialog(year) {
  const goal = stats.dayGoal(state.data, year);
  const start = stats.dayGoalStart(state.data, year);
  const total = stats.daysInYear(year);
  const lastYear = stats.yearProgress(allExerciseDates(), year - 1, null).done;
  openDialog(
    `${year} Exercise Days Goal`,
    [
      { name: 'goal', type: 'number', label: `How many days will you exercise in ${year}?`, required: true, value: goal ?? '', placeholder: String(Math.min(total, Math.max(150, lastYear + 20))), hint: `Out of ${total}. For example, 4 days a week is about ${Math.round((4 / 7) * total)}, 5 days is about ${Math.round((5 / 7) * total)}.${lastYear ? ` In ${year - 1} you exercised ${lastYear} days.` : ''}` },
      // Start date (V43), tucked behind a quiet link: for a goal that starts partway through the year.
      { name: 'start', type: 'date', label: 'Start Date', value: start ?? '', minYear: year, maxYear: year, defaultYear: year, collapsed: start ? `Starts ${fmtDate(start)} · Change` : 'Starts January 1 · Change', hint: 'Days before this don’t count, and the pace line starts here. Clear it to start January 1.' },
    ],
    {
      submitLabel: goal ? 'Save Goal' : 'Set Goal',
      secondary: goal ? { label: 'Remove Goal', onClick: () => removeDayGoal(year) } : null,
      onSubmit: (raw) => {
        const n = Math.round(Number(raw.goal));
        if (!Number.isFinite(n) || n < 1) return 'Enter a number of days.';
        const from = core.isISODate(raw.start) ? raw.start : null;
        if (from && from.slice(0, 4) !== String(year)) return `Pick a start date in ${year}.`;
        const span = from ? total - stats.dayOfYear(from) + 1 : total;
        if (n > span) return `There are only ${span} days from ${fmtDateShort(from)} to the end of ${year}.`;
        commit((d) => {
          stats.setDayGoal(d, year, n);
          stats.setDayGoalStart(d, year, from);
        });
        toast(`${year} goal: ${n} exercise days${from ? ` from ${fmtDateShort(from)}` : ''}`);
        return null;
      },
    },
  );
}

document.addEventListener('click', (e) => {
  const link = e.target.closest('[data-reveal-date]');
  if (!link) return;
  link.hidden = true;
  link.parentElement.querySelector('[data-reveal-box]').hidden = false;
});

function removeDayGoal(year) {
  const was = stats.dayGoal(state.data, year);
  const wasStart = stats.dayGoalStart(state.data, year);
  commit((d) => stats.setDayGoal(d, year, null));
  toast(`${year} goal removed`, {
    action: 'Undo',
    onAction: () =>
      commit((d) => {
        stats.setDayGoal(d, year, was);
        stats.setDayGoalStart(d, year, wasStart);
      }),
  });
}

// ---------- running (Strava) ----------

const S = strava.store;
const fmtMi = (v) => (v >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1));
const fmtPace = (secs) => (secs ? `${running.fmtClock(secs)}/mi` : '—');

function ago(iso) {
  if (!iso) return 'never';
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

function stravaStatusText() {
  const st = S.state;
  if (!st) return S.connect?.code ? 'Connecting… the first sync starts within a minute.' : 'Not connected';
  if (st.status === 'ok') {
    const rides = st.rideCount ?? S.rides.length;
    const count = rides ? `${st.runCount - rides} runs · ${rides} rides` : `${st.runCount} runs`;
    const importing = st.detailQueue > 0 ? ` · Importing details: ${st.detailedCount} of ${st.runCount}` : '';
    return `Synced ${ago(st.lastSuccessAt)} · ${count}${importing}`;
  }
  return st.message || st.status;
}

function linkedActivity(effort) {
  const id = state.data.strava?.links?.[effort];
  return id ? core.findActivity(state.data, id) : null;
}

// Running / Cycling / Both: remembered on this device.
function curSport() {
  const v = readJSON('pbt.sport', 'run');
  return running.SPORTS[v] ? v : 'run';
}
const sportList = (sport = curSport()) => (sport === 'ride' ? S.rides : sport === 'both' ? S.all : S.runs);
const typeLabel = (r) =>
  ({ TrailRun: 'Trail Run', VirtualRun: 'Virtual Run', GravelRide: 'Gravel Ride', MountainBikeRide: 'Mountain Bike', VirtualRide: 'Virtual Ride', EBikeRide: 'E-Bike Ride', EMountainBikeRide: 'E-Mountain Bike', Velomobile: 'Velomobile', Handcycle: 'Handcycle' })[r.type] ??
  (running.isRide(r) ? 'Ride' : 'Run');
function sportToggle() {
  const cur = curSport();
  return `<div class="sport-toggle" role="tablist" aria-label="Show">${Object.entries(running.SPORTS)
    .map(([k, v]) => `<button type="button" role="tab" class="sport-btn${cur === k ? ' active' : ''}" aria-selected="${cur === k}" data-action="sport" data-value="${k}">${k === 'both' ? 'Both' : `${v.icon} ${v.short}`}</button>`)
    .join('')}</div>`;
}

const chip = (action, key, value, current, label) =>
  `<button type="button" class="chip${current === value ? ' active' : ''}" data-action="${action}" data-${key}="${esc(value)}">${esc(label)}</button>`;

const RANGES = [['12m', '12 Months'], ['year', 'This Year'], ['all', 'All Time']];

// Mixes from cool (low) to warm (high).
function heatColor(t) {
  const a = [127, 196, 192];
  const b = [232, 112, 74];
  const c = a.map((v, i) => Math.round(v + (b[i] - v) * Math.min(1, Math.max(0, t))));
  return `rgb(${c.join(',')})`;
}

// A scatter of runs over time: each dot is a run (bigger = longer, color = heart rate), a solid trend line,
// and a dashed projection. Faster is drawn higher for pace and times.
function runChart({ points, f, lowerBetter, fmtY, projection = null, highlight = null, aria }) {
  if (points.length < 2) return `<p class="sub">Not enough ${running.SPORTS[curSport()].plural} in this range yet.</p>`;
  const W = 640;
  const H = 330;
  const L = 82;
  const R = 26;
  const T = 30;
  const B = 46;
  const xs = points.map((p) => p.x);
  const dMin = Math.min(...xs);
  const dMax = Math.max(...xs);
  let xMin = dMin;
  let xMax = dMax;
  if (projection) xMax = Math.max(xMax, running.dayOf(projection.date));
  if (xMin === xMax) {
    xMin -= 1;
    xMax += 1;
  }
  // Leave out the odd extreme run when choosing the scale, so one GPS glitch doesn't flatten everything.
  const sorted = points.map((p) => p.y).sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
  const ys = [q(0.02), q(0.98)];
  if (f) ys.push(f.at(dMin), f.at(dMax));
  if (projection) ys.push(projection.value);
  let yMin = Math.min(...ys);
  let yMax = Math.max(...ys);
  const pad = (yMax - yMin) * 0.08 || Math.abs(yMax) * 0.05 || 1;
  yMin -= pad;
  yMax += pad;
  const invert = lowerBetter === true;
  const sx = (x) => L + ((x - xMin) / (xMax - xMin)) * (W - L - R);
  const sy = (y) => {
    const t = (Math.min(yMax, Math.max(yMin, y)) - yMin) / (yMax - yMin);
    return T + (invert ? t : 1 - t) * (H - T - B);
  };
  const out = [];
  for (let i = 0; i <= 4; i++) {
    const v = yMin + ((yMax - yMin) * i) / 4;
    out.push(`<line class="grid" x1="${L}" x2="${W - R}" y1="${sy(v)}" y2="${sy(v)}"/>`);
    out.push(`<text class="axis" x="${L - 10}" y="${sy(v) + 6}" text-anchor="end">${fmtY(v)}</text>`);
  }
  // Date ticks: years for long ranges, months otherwise.
  const span = xMax - xMin;
  const toISO = (x) => new Date(x * 86400000).toISOString().slice(0, 10);
  const ticks = [];
  if (span > 540) {
    const step = Math.max(1, Math.ceil(span / 365 / 6));
    for (let y = Number(toISO(xMin).slice(0, 4)) + 1; y <= Number(toISO(xMax).slice(0, 4)); y += step) ticks.push([core.dayNumber(`${y}-01-01`), String(y)]);
  } else {
    const step = span > 240 ? 3 : span > 120 ? 2 : 1;
    let [y, m] = toISO(xMin).split('-').map(Number);
    for (let i = 0; i < 40; i++) {
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
      const x = core.dayNumber(`${y}-${String(m).padStart(2, '0')}-01`);
      if (x > xMax) break;
      if ((m - 1) % step === 0) ticks.push([x, new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'short', ...(m === 1 ? { year: '2-digit' } : {}) })]);
    }
  }
  for (const [x, label] of ticks) {
    out.push(`<line class="grid faint" x1="${sx(x)}" x2="${sx(x)}" y1="${T}" y2="${H - B}"/>`);
    out.push(`<text class="axis" x="${sx(x)}" y="${H - 16}" text-anchor="middle">${esc(label)}</text>`);
  }
  if (invert) out.push(`<text class="axis hint" x="${L + 4}" y="${T - 10}" text-anchor="start">↑ Faster</text>`);
  else if (lowerBetter === false) out.push(`<text class="axis hint" x="${L + 4}" y="${T - 10}" text-anchor="start">↑ Better</text>`);

  const hrs = points.map((p) => p.run.hr).filter(Boolean);
  const hrLo = hrs.length ? Math.min(...hrs) : 0;
  const hrHi = hrs.length ? Math.max(...hrs) : 1;
  const dots = points
    .map((p) => {
      const r = Math.min(9, 3 + Math.sqrt(running.miles(p.run)) * 1.5);
      const hot = highlight?.has(p.run.id);
      const fill = hot ? 'var(--accent)' : p.run.hr ? heatColor((p.run.hr - hrLo) / (hrHi - hrLo || 1)) : 'var(--muted)';
      return `<circle class="rdot${hot ? ' hot' : ''}" cx="${sx(p.x).toFixed(1)}" cy="${sy(p.y).toFixed(1)}" r="${(hot ? r + 1.5 : r).toFixed(1)}" fill="${fill}" data-action="open-run" data-id="${p.run.id}"><title>${esc(p.run.name)} · ${fmtDate(p.run.date)} · ${fmtY(p.y)}</title></circle>`;
    })
    .join('');
  out.push(dots);
  if (f) out.push(`<line class="fitline" x1="${sx(dMin)}" y1="${sy(f.at(dMin))}" x2="${sx(dMax)}" y2="${sy(f.at(dMax))}"/>`);
  if (f && projection) {
    const px = running.dayOf(projection.date);
    out.push(`<line class="projline" x1="${sx(dMax)}" y1="${sy(f.at(dMax))}" x2="${sx(px)}" y2="${sy(projection.value)}"/>`);
    out.push(`<circle class="projdot" cx="${sx(px)}" cy="${sy(projection.value)}" r="6"/>`);
    out.push(`<text class="ref" x="${sx(px) - 10}" y="${sy(projection.value) - 12}" text-anchor="end">${fmtY(projection.value)}</text>`);
  }
  return `<svg class="chart runchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aria)}">${out.join('')}</svg>`;
}

const CONF_TEXT = { strong: 'a clear trend', moderate: 'a moderate trend', weak: 'a weak trend, mostly day-to-day variation', none: '' };

function progressPanel() {
  const sport = curSport();
  const sp = running.SPORTS[sport];
  const metrics = running.metricsFor(sport);
  const bands = running.bandsFor(sport);
  const metric = metrics[state.runMetric] ? state.runMetric : Object.keys(metrics)[0];
  const band = bands[state.runBand] ? state.runBand : 'all';
  const m = metrics[metric];
  const today = core.todayISO();
  const points = running.metricPoints(sportList(sport), metric, { range: state.runRange, band, today, sport });
  const f = running.fit(points);
  const conf = running.confidence(f);
  const proj = conf === 'strong' || conf === 'moderate' ? running.project(f, today, 182) : null;
  const fmtY = (v) => m.fmt(v);
  let summary = '';
  if (points.length < 2) summary = '';
  else if (!f || conf === 'none') summary = `<p class="sub">${points.length} ${sp.plural}. A trend needs at least 6 ${sp.plural} spread over 4 weeks.</p>`;
  else {
    const first = f.at(Math.min(...points.map((p) => p.x)));
    const last = f.at(Math.max(...points.map((p) => p.x)));
    const change = running.monthlyChange(f, m.lowerBetter);
    const better = m.lowerBetter === null ? null : change > 0;
    const perMonth = metric === 'pace' ? `${Math.abs(Math.round(f.slope * 30.44))} sec/mi` : `${m.fmt(Math.abs(f.slope * 30.44))} ${m.unit}`;
    const word = m.lowerBetter === null ? (f.slope > 0 ? 'rising' : 'falling') : better ? 'improving' : 'slipping';
    summary = `<p class="trend ${better === null ? '' : better ? 'on-track' : 'off-track'}">${better === null ? '→' : better ? '↗' : '↘'} ${m.label} ${word} about ${perMonth} per month</p>
      <p class="sub">Along the trend line: ${fmtY(first)} → ${fmtY(last)} ${m.unit === '/mi' ? 'per mile' : m.unit} over ${points.length} ${sp.plural}. That is ${CONF_TEXT[conf]}.</p>
      ${proj ? `<p class="sub">If it keeps up: about <strong>${fmtY(proj.value)}${m.unit === '/mi' ? '/mi' : ` ${m.unit}`}</strong> by ${fmtDate(proj.date)} (dashed line).</p>` : conf === 'weak' ? '<p class="sub">Too noisy to project yet. Try a narrower distance, or Efficiency, which allows for how hard you ran.</p>' : ''}`;
  }
  return `<section class="panel">
    <div class="panel-head"><h2>📈 Am I Improving?</h2></div>
    <div class="chips">${Object.entries(metrics).map(([k, v]) => chip('run-metric', 'value', k, metric, v.label)).join('')}</div>
    <div class="chips">${RANGES.map(([k, l]) => chip('run-range', 'value', k, state.runRange, l)).join('')}</div>
    ${Object.keys(bands).length > 1 ? `<div class="chips">${Object.entries(bands).map(([k, [l]]) => chip('run-band', 'value', k, band, l)).join('')}</div>` : ''}
    ${runChart({ points, f, lowerBetter: m.lowerBetter, fmtY, projection: proj, aria: `${m.label} of each ${sp.noun} over time` })}
    <p class="sub tiny">Each dot is a ${sp.noun}: bigger is longer, warmer color is a higher heart rate. Tap a dot to open it. ${esc(m.help)}${sport === 'both' ? ' Pick Running or Cycling to see pace or speed.' : ''}</p>
    ${summary}
  </section>`;
}

function racePanel() {
  const effort = running.RACE_EFFORTS.includes(state.raceEffort) ? state.raceEffort : '5K';
  const today = core.todayISO();
  const all = running.effortPoints(S.runs, effort, { range: 'all', today });
  const points = all.filter((p) => running.inRange(p.run, state.runRange, today));
  const bests = running.monthlyBests(points);
  const f = running.fit(bests);
  const conf = running.confidence(f);
  const a = linkedActivity(effort);
  const highlight = new Set(a ? a.attempts.filter((t) => t.strava?.effort === effort).map((t) => t.strava.id) : bests.map((p) => p.run.id));
  const fastest = all.reduce((b, p) => (!b || p.y < b.y ? p : b), null);
  const year = core.currentYear();
  const yearPts = all.filter((p) => core.yearOf(p.run.date) === year);
  const yearBest = yearPts.reduce((b, p) => (!b || p.y < b.y ? p : b), null);
  const p6 = conf === 'strong' || conf === 'moderate' ? running.project(f, today, 182) : null;
  const p12 = p6 ? running.project(f, today, 365) : null;
  const fmtY = (v) => running.fmtClock(v);
  const pending = S.state?.detailQueue > 0;
  const label = running.effortLabel(effort);
  const stats = all.length
    ? `<div class="mini-stats n3">
        <div><span class="label">All-Time Best</span><span class="value">${fmtY(fastest.y)}</span><span class="sub">${fmtDate(fastest.run.date)}</span></div>
        <div><span class="label">${year} Best</span><span class="value">${yearBest ? fmtY(yearBest.y) : '—'}</span><span class="sub">${yearBest ? fmtDate(yearBest.run.date) : 'None yet'}</span></div>
        <div><span class="label">In 6 Months</span><span class="value">${p6 ? fmtY(Math.max(p6.value, fastest.y * 0.9)) : '—'}</span><span class="sub">${p6 ? 'if the trend holds' : 'not enough to project'}</span></div>
      </div>`
    : '';
  return `<section class="panel">
    <div class="panel-head"><h2>⏱️ Mile, 5K and 10K</h2></div>
    <div class="chips">${running.RACE_EFFORTS.map((k) => chip('race-effort', 'value', k, effort, running.effortLabel(k))).join('')}</div>
    ${all.length ? stats : `<p class="sub">${pending ? `${label} times appear as Strava's run details import (${S.state.detailedCount} of ${S.state.runCount} runs so far).` : `No ${label} efforts yet. Strava finds the fastest ${label} inside any run that long.`}</p>`}
    ${points.length ? runChart({ points, f, lowerBetter: true, fmtY, projection: p6, highlight, aria: `${label} times over time` }) : ''}
    ${all.length ? `<p class="sub tiny">Every run's fastest ${label} stretch, even inside a longer run. Orange dots ${a ? `count toward your ${esc(a.name)} Best` : 'are your best of each month'}. The trend line follows your fastest ${label} each month.</p>` : ''}
    ${f && conf !== 'none' ? `<p class="sub">${running.monthlyChange(f, true) > 0 ? `Getting faster by about ${Math.round(running.monthlyChange(f, true))} sec per month` : `Slowing by about ${Math.round(-running.monthlyChange(f, true))} sec per month`} (${CONF_TEXT[conf]}).${p12 ? ` A year from now that points to about ${fmtY(Math.max(p12.value, fastest.y * 0.88))}.` : ''}</p>` : ''}
    <p class="sub">${a ? `Counts toward <a href="#/activity/${a.id}">${esc(a.name)}</a>: a run becomes an attempt on its own when it is your best ${label} of its year so far.` : `Not linked to a Best yet. <button class="link" type="button" data-action="strava-settings">Link it</button>`}</p>
  </section>`;
}

function runRow(r) {
  const ride = running.isRide(r);
  const speed = ride ? running.mph(r) : null;
  const icon = curSport() === 'both' ? `${ride ? '🚴' : '🏃'} ` : '';
  return `<li class="run-row" data-action="open-run" data-id="${r.id}">
    <div><strong>${icon}${esc(r.name)}</strong><span class="sub">${fmtDate(r.date)}${r.type !== 'Run' && r.type !== 'Ride' ? ` · ${esc(typeLabel(r))}` : ''}${r.trainer ? (ride ? ' · Indoor' : ' · Treadmill') : ''}</span></div>
    <div class="run-nums"><span>${fmtMi(running.miles(r))} mi</span><span class="sub">${ride ? (speed ? `${speed.toFixed(1)} mph` : '—') : fmtPace(running.paceSecPerMile(r))}${r.hr ? ` · ${Math.round(r.hr)} bpm` : ''}</span></div>
  </li>`;
}

function runningView() {
  const connected = strava.isConnected();
  const sport = curSport();
  const sp = running.SPORTS[sport];
  const list = sportList(sport);
  const head = `${tabsView('running')}
    ${S.all.length ? sportToggle() : ''}
    <section class="hero"><h1>${sp.label}</h1><p class="sub">${esc(stravaStatusText())}</p></section>`;
  if (!isConfigured()) {
    return `${head}<div class="notice">☁️ Connect GitHub first (☰ → Sync Settings). Strava runs are saved in the same private repository. <button class="link" data-action="settings">Connect</button></div>`;
  }
  if (!S.all.length) {
    return `${head}
      <section class="panel welcome-run">
        <h2>Bring In Your Strava Runs and Rides</h2>
        <p class="sub">Every run and ride, back to your first: pace or speed, heart rate, distance, your fastest mile, 5K and 10K inside each run, and a heat map of everywhere you've been. New ones arrive on their own.</p>
        ${S.state?.status === 'error' ? `<p class="warn-note">${esc(S.state.message)}</p>` : ''}
        ${S.connect?.code && !connected && S.state?.status !== 'error' ? '<p class="sub">Connecting… the first sync usually takes a minute or two. This page updates when it is done.</p>' : ''}
        <button class="btn primary big" type="button" data-action="strava-settings">${hasStravaSetup() ? 'Strava Settings' : 'Connect Strava'}</button>
      </section>`;
  }
  const year = core.currentYear();
  const ty = running.totals(list, (r) => core.yearOf(r.date) === year);
  const at = running.totals(list);
  const recent = [...list].reverse().slice(0, state.runListLimit);
  const placesCount = running.places(list).length;
  const plural = (n) => (n === 1 ? sp.noun : sp.plural);
  const middle =
    sport === 'ride'
      ? `<div><span class="label">${year} Avg Speed</span><span class="value">${ty.mph ? ty.mph.toFixed(1) : '—'}</span><span class="sub">mph</span></div>`
      : sport === 'both'
        ? `<div><span class="label">${year} Time</span><span class="value">${Math.round(ty.moving / 3600)}</span><span class="sub">hours moving</span></div>`
        : `<div><span class="label">${year} Avg Pace</span><span class="value">${ty.pace ? running.fmtClock(ty.pace) : '—'}</span><span class="sub">per mile</span></div>`;
  if (!list.length) {
    return `${head}
      <section class="panel"><p class="sub">No ${sp.plural} from Strava yet. ${sport === 'ride' ? 'Rides arrive with the next sync after they are on Strava.' : ''}</p></section>`;
  }
  return `${head}
    ${S.state?.status === 'error' || S.state?.status === 'needs-connect' ? `<p class="warn-note">${esc(S.state.message)} <button class="link" type="button" data-action="strava-settings">Strava Settings</button></p>` : ''}
    <div class="row-actions run-actions">
      <button class="btn small" type="button" data-action="strava-sync">↻ Sync Now</button>
      <button class="btn small" type="button" data-action="strava-settings">Strava Settings</button>
    </div>
    <section class="stats big three">
      <div><span class="label">${year} Miles</span><span class="value">${fmtMi(ty.miles)}</span><span class="sub">${ty.count} ${plural(ty.count)}</span></div>
      ${middle}
      <div><span class="label">All-Time Miles</span><span class="value">${fmtMi(at.miles)}</span><span class="sub">${at.count} ${plural(at.count)} since ${list[0].date.slice(0, 4)}</span></div>
    </section>
    ${progressPanel()}
    ${sport === 'run' && S.runs.length ? racePanel() : ''}
    <section class="panel map-teaser" data-action="open-map" role="button" tabindex="0">
      <div class="panel-head"><h2>🗺️ Heat Map</h2><span class="link">Open →</span></div>
      <p class="sub">${at.count} ${plural(at.count)} in ${placesCount} area${placesCount === 1 ? '' : 's'}. See every street you've ${sport === 'ride' ? 'ridden' : sport === 'both' ? 'run and ridden' : 'run'}.</p>
    </section>
    <section class="panel">
      <h2>${sport === 'both' ? '🏃🚴 Runs and Rides' : sport === 'ride' ? '🚴 Rides' : '🏃 Runs'}</h2>
      <ul class="runs">${recent.map(runRow).join('')}</ul>
      ${list.length > recent.length ? `<button class="btn wide" type="button" data-action="more-runs">Show More (${list.length - recent.length} older)</button>` : ''}
    </section>`;
}

const hasStravaSetup = () => strava.hasCredentials();

function runDetailView(r) {
  const ride = running.isRide(r);
  const pace = running.paceSecPerMile(r);
  const speed = running.mph(r);
  const mpb = running.metersPerBeat(r);
  const cell = (label, value, sub = '') => `<div><span class="label">${label}</span><span class="value">${value}</span>${sub ? `<span class="sub">${sub}</span>` : ''}</div>`;
  const efforts = running.EFFORTS.filter(([k]) => r.efforts?.[k]);
  const effortRows = efforts
    .map(([k, label, meters]) => {
      const secs = r.efforts[k];
      const a = linkedActivity(k);
      const t = a?.attempts.find((x) => x.strava?.id === r.id);
      const action = !a
        ? ''
        : t
          ? `<span class="badge">${t.strava.auto ? 'Counted as a Best' : 'Logged'}</span>`
          : `<button class="btn small" type="button" data-action="log-effort" data-id="${r.id}" data-effort="${esc(k)}">＋ Log to ${esc(a.name)}</button>`;
      return `<li><strong>${esc(label)}</strong><span>${running.fmtClock(secs)}</span><span class="sub">${running.fmtClock(secs / (meters / running.METERS_PER_MILE))}/mi</span>${action}</li>`;
    })
    .join('');
  return `<nav class="crumbs"><a href="#/running">← Strava</a></nav>
    <header class="detail-head"><div>
      <h1>${esc(r.name)}</h1>
      <p class="sub">${fmtDate(r.date)} · ${esc(new Date(`${r.start}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }))} · ${esc(typeLabel(r))}${r.trainer ? (ride ? ' · Indoor' : ' · Treadmill') : ''}</p>
    </div>
    <div class="row-actions"><a class="btn" href="https://www.strava.com/activities/${r.id}" target="_blank" rel="noopener">View on Strava</a></div></header>
    <section class="stats big run-stats">
      ${cell('Distance', `${running.miles(r).toFixed(2)}<small class="unit"> mi</small>`)}
      ${cell('Moving Time', running.fmtClock(r.moving), r.elapsed > r.moving + 60 ? `${running.fmtClock(r.elapsed)} total` : '')}
      ${ride ? cell('Speed', speed ? speed.toFixed(1) : '—', 'mph average') : cell('Pace', pace ? running.fmtClock(pace) : '—', 'per mile')}
      ${cell('Avg Heart Rate', r.hr ? Math.round(r.hr) : '—', r.maxHr ? `max ${Math.round(r.maxHr)}` : 'bpm')}
      ${cell('Elevation', `${Math.round(r.elevation * 3.28084)}<small class="unit"> ft</small>`)}
      ${cell('Efficiency', mpb ? mpb.toFixed(2) : '—', 'm per heartbeat')}
    </section>
    ${strava.routeFor(r) ? '<section class="panel"><div id="runmap" class="runmap small"></div></section>' : ''}
    ${ride ? '' : `<section class="panel"><h2>⏱️ Fastest Stretches</h2>
      ${efforts.length ? `<ul class="effort-list">${effortRows}</ul><p class="sub tiny">Strava's fastest time for each distance within this run. Ones linked to a Best can be logged as an attempt.</p>` : `<p class="sub">${r.manual ? 'Entered by hand on Strava, so it has no split times.' : r.detailed ? 'No split times for this run.' : 'Split times arrive with the next sync.'}</p>`}
    </section>`}`;
}

function mapView() {
  const sport = curSport();
  const sp = running.SPORTS[sport];
  const list = sportList(sport);
  const years = [...new Set(list.map((r) => r.date.slice(0, 4)))].sort().reverse();
  const yr = years.includes(state.mapYear) ? state.mapYear : 'all';
  const shown = list.filter((r) => yr === 'all' || r.date.startsWith(yr));
  const plural = (n) => (n === 1 ? sp.noun : sp.plural);
  const areas = running.places(shown).slice(0, 15);
  const names = readJSON('pbt.placeNames', {});
  return `${tabsView('running')}
    <nav class="crumbs"><a href="#/running">← Strava</a></nav>
    ${S.rides.length ? sportToggle() : ''}
    <div class="chips">${chip('map-year', 'value', 'all', yr, 'All Years')}${years.map((y) => chip('map-year', 'value', y, yr, y)).join('')}</div>
    <div id="runmap" class="runmap"></div>
    <p class="sub tiny">${shown.length} ${plural(shown.length)} · ${fmtMi(running.totals(shown).miles)} mi. Brighter lines are streets you've been on more often.${sport === 'both' ? ' <span class="key-run">Orange</span> lines are runs and <span class="key-ride">blue</span> lines are rides.' : ''} Tap a line to open it.</p>
    <section class="panel"><h2>📍 Where You've Run</h2>
      <ul class="places">${areas
        .map(
          (p) =>
            `<li data-action="map-place" data-lat="${p.lat}" data-lng="${p.lng}" data-key="${esc(p.key)}"><strong data-place-name="${esc(p.key)}">${esc(names[p.key] ?? `${p.lat.toFixed(2)}, ${p.lng.toFixed(2)}`)}</strong><span class="sub">${p.count} ${plural(p.count)} · ${fmtMi(p.miles)} mi · ${core.yearOf(p.first) === core.yearOf(p.last) ? core.yearOf(p.first) : `${core.yearOf(p.first)}–${core.yearOf(p.last)}`}</span></li>`,
        )
        .join('')}</ul>
    </section>`;
}

// ---------- maps (Leaflet, loaded only when a map is shown) ----------

let leafletReady = null;
function loadLeaflet() {
  if (!leafletReady) {
    leafletReady = new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'vendor/leaflet/leaflet.css';
      document.head.append(css);
      const js = document.createElement('script');
      js.src = 'vendor/leaflet/leaflet.js';
      js.onload = () => resolve(window.L);
      js.onerror = () => {
        leafletReady = null;
        reject(new Error('The map could not load.'));
      };
      document.head.append(js);
    });
  }
  return leafletReady;
}

let activeMap = null;
async function mountMap(route) {
  const el = document.getElementById('runmap');
  if (activeMap) {
    activeMap.remove();
    activeMap = null;
  }
  if (!el) return;
  let L;
  try {
    L = await loadLeaflet();
  } catch (err) {
    el.innerHTML = `<p class="sub">${esc(err.message)}</p>`;
    return;
  }
  if (!el.isConnected) return;
  const map = L.map(el, { preferCanvas: true, zoomControl: true, attributionControl: true });
  activeMap = map;
  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    maxZoom: 19,
    subdomains: 'abcd',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
  }).addTo(map);
  const renderer = L.canvas({ padding: 0.5 });
  if (route.name === 'run') {
    const r = strava.runById(route.id);
    const line = L.polyline(running.decodePolyline(strava.routeFor(r)), { renderer, color: running.isRide(r) ? '#4fa3ff' : '#f0985a', weight: 4, opacity: 0.95 }).addTo(map);
    map.fitBounds(line.getBounds(), { padding: [20, 20], animate: false });
    return;
  }
  const yr = state.mapYear;
  const match = running.SPORTS[curSport()].match;
  const list = strava.allRoutes((r) => match(r) && (yr === 'all' || r.date.startsWith(yr)));
  let bounds = null;
  for (const { run, poly } of list) {
    // Runs are orange, rides blue, so with Both on you can tell them apart.
    const color = running.isRide(run) ? '#4fa3ff' : '#ff7a45';
    const line = L.polyline(running.decodePolyline(poly), { renderer, color, weight: 2.5, opacity: 0.3, interactive: true });
    line.on('click', (e) => {
      L.popup()
        .setLatLng(e.latlng)
        .setContent(`<a href="#/run/${run.id}"><strong>${esc(run.name)}</strong></a><br>${fmtDate(run.date)} · ${running.miles(run).toFixed(1)} mi`)
        .openOn(map);
    });
    line.addTo(map);
  }
  if (state.mapCenter) map.setView(state.mapCenter.center, state.mapCenter.zoom, { animate: false });
  else {
    // Start on the area with the most activity rather than fitting the whole world.
    const top = running.places(list.map((x) => x.run))[0];
    if (top) {
      const ids = new Set(top.runs);
      for (const { run, poly } of list) {
        if (!ids.has(run.id)) continue;
        const b = L.latLngBounds(running.decodePolyline(poly));
        bounds = bounds ? bounds.extend(b) : b;
      }
    }
    if (bounds) map.fitBounds(bounds, { padding: [16, 16], animate: false });
    else map.setView([39.5, -98.35], 4, { animate: false });
  }
  map.on('moveend', () => {
    state.mapCenter = { center: map.getCenter(), zoom: map.getZoom() };
  });
  nameplaces();
}

// Names the areas on the map ("Boise, Idaho") using OpenStreetMap, one at a time, and remembers them.
let naming = false;
async function nameplaces() {
  if (naming) return;
  naming = true;
  try {
    const names = readJSON('pbt.placeNames', {});
    for (const el of document.querySelectorAll('[data-place-name]')) {
      const key = el.dataset.placeName;
      if (names[key]) continue;
      const li = el.closest('[data-lat]');
      const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&lat=${li.dataset.lat}&lon=${li.dataset.lng}`, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) break;
      const j = await res.json();
      const ad = j.address ?? {};
      const place = ad.city || ad.town || ad.village || ad.hamlet || ad.county || ad.state_district;
      const region = ad.state || ad.country;
      names[key] = [place, region].filter(Boolean).join(', ') || j.display_name || key;
      writeJSON('pbt.placeNames', names);
      if (el.isConnected) el.textContent = names[key];
      await new Promise((r) => setTimeout(r, 1200)); // OpenStreetMap asks for no more than one lookup per second
    }
  } catch {
    /* names are a nicety; coordinates stay */
  } finally {
    naming = false;
  }
}

// ---------- Strava settings ----------

const LINK_EFFORTS = ['400m', '1 mile', '2 mile', '5K', '10K', 'Half-Marathon', 'Marathon'];

function openStravaSettings() {
  if (!isConfigured()) {
    openSettings();
    toast('Connect GitHub first. Strava runs are saved in the same private repository.');
    return;
  }
  running.ensureLinks(state.data);
  const c = S.connect ?? {};
  const connected = strava.isConnected();
  const links = state.data.strava.links;
  const acts = state.data.activities.filter((a) => !a.archived);
  const options = [['', 'Don’t Count'], ...acts.map((a) => [a.id, `${a.name}${running.canLink(a) ? '' : ' (not a time)'}`])];
  openDialog(
    'Strava',
    [
      { type: 'section', title: connected ? `Connected${S.state?.athlete?.firstname ? ` as ${S.state.athlete.firstname} ${S.state.athlete.lastname ?? ''}` : ''}` : '1 · Your Strava API App', note: connected ? stravaStatusText() : `At strava.com/settings/api, create an app (any name and website). Set its Authorization Callback Domain to ${location.host}. Then copy its Client ID and Client Secret here. They are saved in your private data repository, so all your devices can use them.` },
      { name: 'clientId', label: 'Client ID', required: true, value: c.clientId ?? '', placeholder: '123456', autocomplete: 'off' },
      { name: 'clientSecret', type: 'password', label: 'Client Secret', value: '', placeholder: c.clientSecret ? 'Saved. Leave blank to keep it.' : 'From the same Strava page', hint: 'Access is read-only: the app can see your activities but cannot change anything on Strava.' },
      { type: 'section', title: connected ? 'Count Strava Times Toward' : '2 · Count Strava Times Toward', note: 'For each distance, Strava finds your fastest stretch inside every run. Pick which Best it counts toward. A run becomes an attempt on its own only when it is your best of the year so far (so the first one each year counts). Log any other run from its page.' },
      ...LINK_EFFORTS.map((k) => ({ name: `link_${k}`, type: 'select', label: running.effortLabel(k), value: links[k] ?? '', options })),
    ],
    {
      submitLabel: connected ? 'Save' : 'Save and Connect Strava',
      secondary: connected ? { label: 'Disconnect Strava', onClick: confirmStravaDisconnect } : null,
      onSubmit: (raw) => {
        const clientId = String(raw.clientId ?? '').trim();
        const clientSecret = String(raw.clientSecret ?? '').trim() || c.clientSecret || '';
        if (!/^\d+$/.test(clientId)) return 'The Client ID is a number, shown on your Strava API page.';
        if (!clientSecret) return 'Enter the Client Secret from your Strava API page.';
        for (const k of LINK_EFFORTS) {
          const id = raw[`link_${k}`];
          const a = id && core.findActivity(state.data, id);
          if (a && !running.canLink(a)) return `${a.name} already has attempts that are not times, so Strava times can’t go there.`;
          const other = LINK_EFFORTS.find((o) => o !== k && id && raw[`link_${o}`] === id);
          if (other) return `${a.name} is picked for both ${running.effortLabel(k)} and ${running.effortLabel(other)}. Pick one.`;
        }
        commit((d) => {
          running.stravaSettings(d);
          for (const k of LINK_EFFORTS) {
            const id = raw[`link_${k}`] || null;
            if (d.strava.links[k] === id) continue;
            const old = d.strava.links[k] && core.findActivity(d, d.strava.links[k]);
            if (old) {
              old.attempts = old.attempts.filter((t) => !(t.strava?.auto && t.strava.effort === k));
              core.refreshFlags(old);
            }
            d.strava.links[k] = id;
            const a = id && core.findActivity(d, id);
            if (a) running.prepareForLink(a);
          }
          running.syncAutoAttempts(d, S.runs);
        });
        const changed = clientId !== c.clientId || clientSecret !== c.clientSecret;
        if (!connected || changed) {
          strava.beginConnect(clientId, clientSecret);
          return null;
        }
        toast('Strava settings saved ✓');
        return null;
      },
    },
  );
}

function confirmStravaDisconnect() {
  openDialog('Disconnect Strava?', [], {
    message: 'New runs stop coming in. Runs already imported, and attempts made from them, are kept. You can connect again any time.',
    submitLabel: 'Disconnect',
    onSubmit: async () => {
      try {
        await strava.disconnect(state.config);
      } catch (err) {
        return err.message;
      }
      toast('Disconnecting. It takes effect at the next sync, in about a minute.');
      setTimeout(() => stravaRefresh({ force: true }), 75000);
      return null;
    },
  });
}

// ---------- Strava sync from the app ----------

const REQUEST_KEY = 'pbt.stravaRequested';
let stravaBusy = false;

// Brings the latest Strava files down from GitHub, then lines up automatic bests.
async function stravaRefresh({ force = false } = {}) {
  if (!state.started || !isConfigured() || stravaBusy || !navigator.onLine) return;
  if (!force && Date.now() - S.checkedAt < 90000) return;
  stravaBusy = true;
  try {
    const res = await strava.refresh(state.config);
    if (res.runsChanged || !state.stravaApplied) applyStravaRuns();
    const r = parseRoute().name;
    if ((res.runsChanged || res.stateChanged || res.routesChanged) && ['running', 'runmap', 'run'].includes(r)) render();
    maybeRequestSync();
  } catch (err) {
    if (['running', 'runmap'].includes(parseRoute().name)) toast(`Strava: ${err.message}`);
  } finally {
    stravaBusy = false;
  }
}

function applyStravaRuns() {
  state.stravaApplied = true;
  if (!S.runs.length) return;
  const trial = running.syncAutoAttempts(structuredClone(state.data), S.runs);
  if (!trial.changed) return;
  let added = [];
  commit((d) => {
    added = running.syncAutoAttempts(d, S.runs).added;
  });
  // Celebrate a best from a run in the last few days (not the whole history arriving at once).
  const recent = added.filter((x) => x.attempt.date >= core.addDaysISO(core.todayISO(), -3));
  const last = recent.sort((p, q) => (p.attempt.date < q.attempt.date ? -1 : 1)).at(-1);
  if (last) {
    const a = core.findActivity(state.data, last.activity.id);
    const t = a && core.findAttempt(a, last.attempt.id);
    if (t) {
      const pb = core.personalBest(a)?.attemptId === t.id;
      celebrate(`🔥 New ${pb ? 'Personal Best' : `${core.yearOf(t.date)} Best`} on ${a.name} from Strava: ${fmtValue(t.result, a.unit)}`);
    }
  } else if (added.length > 5) {
    toast(`Strava: ${added.length} past bests added to your Mile, 5K and 10K history.`);
  }
}

// Opening the app asks for a sync when the last one is over an hour old, so new runs show up soon.
function maybeRequestSync(force = false) {
  if (!strava.isConnected()) return false;
  const last = Date.parse(S.state?.lastRunAt ?? 0) || 0;
  const asked = Number(localStorage.getItem(REQUEST_KEY) || 0);
  if (!force && (Date.now() - last < 3600000 || Date.now() - asked < 1800000)) return false;
  localStorage.setItem(REQUEST_KEY, String(Date.now()));
  strava
    .requestSync(state.config)
    .then(() => {
      for (const wait of [70000, 150000, 300000]) setTimeout(() => stravaRefresh({ force: true }), wait);
    })
    .catch(() => {});
  return true;
}

// After coming back from Strava's approval page, watch for the first sync to finish.
function watchFirstSync() {
  let tries = 0;
  const tick = async () => {
    tries += 1;
    await stravaRefresh({ force: true });
    if (S.state?.connected && S.runs.length) {
      toast(`Strava connected ✓ ${S.runs.length} runs found. Details keep importing in the background.`);
      return;
    }
    if (S.state?.status === 'error') return;
    if (tries < 15) setTimeout(tick, 20000);
  };
  setTimeout(tick, 20000);
}

// ---------- routing and rendering ----------

function parseRoute() {
  const hash = location.hash;
  const detail = hash.match(/^#\/activity\/([\w-]+)$/);
  if (detail) return { name: 'detail', id: detail[1] };
  const exDetail = hash.match(/^#\/exercise\/([\w-]+)$/);
  if (exDetail) return { name: 'exercise', id: exDetail[1] };
  if (hash === '#/exercises') return { name: 'exercises' };
  if (hash === '#/weight') return { name: 'weight' };
  if (hash === '#/running') return { name: 'running' };
  if (hash === '#/running/map') return { name: 'runmap' };
  const runDetail = hash.match(/^#\/run\/(\d+)$/);
  if (runDetail) return { name: 'run', id: runDetail[1] };
  const review = hash.match(/^#\/review(?:\/(\d{4}))?$/);
  if (review) return { name: 'review', year: review[1] ? Number(review[1]) : core.currentYear() };
  if (hash === '#/records') return { name: 'records' };
  if (hash === '#/ideas') return { name: 'ideas' };
  if (hash === '#/versions') return { name: 'versions' };
  if (hash === '#/stats') return { name: 'stats' };
  return { name: 'dashboard' };
}

function render() {
  if (!state.started) return;
  const route = parseRoute();
  // Keep a map in place (zoom and position) unless what it shows has changed.
  const mapKey = ['runmap', 'run'].includes(route.name) ? `${location.hash}|${state.mapYear}|${curSport()}|${S.all.length}|${Object.values(S.shas).join()}` : null;
  if (mapKey && mapKey === state.mapKey && activeMap) return;
  state.mapKey = mapKey;
  let html;
  let title = 'Personal Bests';

  if (route.name === 'detail') {
    const a = core.findActivity(state.data, route.id);
    if (!a) {
      location.hash = '#/';
      return;
    }
    html = detailView(a);
    title = `${a.name} · Personal Bests`;
  } else if (route.name === 'exercise') {
    const e = core.findExercise(state.data, route.id);
    if (!e) {
      location.hash = '#/exercises';
      return;
    }
    html = exerciseDetailView(e);
    title = `${e.name} · Personal Bests`;
  } else if (route.name === 'weight') {
    html = weightView();
    title = 'Weight · Personal Bests';
  } else if (route.name === 'exercises') {
    html = exercisesView();
    title = 'Exercises · Personal Bests';
  } else if (route.name === 'running') {
    html = runningView();
    title = 'Strava · Personal Bests';
  } else if (route.name === 'runmap') {
    html = mapView();
    title = 'Heat Map · Personal Bests';
  } else if (route.name === 'run') {
    const r = strava.runById(route.id);
    if (!r) {
      location.hash = '#/running';
      return;
    }
    html = runDetailView(r);
    title = `${r.name} · Personal Bests`;
  } else if (route.name === 'review') {
    html = reviewView(route.year);
    title = `${route.year} In Review · Personal Bests`;
  } else if (route.name === 'records') {
    html = recordsView();
    title = 'Records · Personal Bests';
  } else if (route.name === 'ideas') {
    html = ideasView();
    title = 'Ideas · Personal Bests';
  } else if (route.name === 'stats') {
    html = statsView();
    title = 'Stats · Personal Bests';
  } else if (route.name === 'versions') {
    html = versionsView();
    title = 'Version History · Personal Bests';
  } else {
    html = dashboardView();
  }

  if (activeMap) {
    activeMap.remove();
    activeMap = null;
  }
  view.innerHTML = html;
  document.title = title;
  // The heat map starts scrolled to the latest weeks and stays where it was left.
  const heat = view.querySelector('.heat-scroll');
  if (heat) heat.scrollLeft = state.heatLeft ?? heat.scrollWidth;
  if (route.name === 'runmap' || route.name === 'run') mountMap(route);
  // One button for the thing you do most: log. It logs a session on Exercises and an attempt everywhere else.
  // ＋ Log always asks what you're logging: Weight, Best or Exercise.
  addBtn.textContent = '＋ Log';
  addBtn.setAttribute('aria-label', 'Log weight, a Best or an exercise');
  addBtn.hidden = false;
  if (route.name === 'dashboard' || !route.name) setTimeout(() => celebrateYear(false), 700);
}

// ---------- weight ----------

// The weight section of the data, cleaned up. Inside commit() pass the draft data so changes land on it.
function W(d = state.data) {
  d.weight = weight.normalizeWeight(d.weight);
  return d.weight;
}
const fmtW = (v, unit) => `${(Math.round(v * 10) / 10).toFixed(1)} ${unit}`;
const fmtDelta = (v, unit) => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(Math.round(v * 10) / 10).toFixed(1)} ${unit}`;
const WEIGHT_RANGES = [
  ['30', '30 Days'],
  ['90', '90 Days'],
  ['365', '1 Year'],
  ['all', 'All'],
];

function weightChart(series, w, status) {
  const range = state.weightRange;
  const today = core.todayISO();
  const from = range === 'all' ? -Infinity : core.dayNumber(today) - Number(range);
  const pts = series.filter((p) => p.x >= from);
  if (pts.length < 2) return '<p class="sub">Log at least two weigh-ins to see a chart.</p>';
  const goal = w.goal;
  const W_ = 640;
  const H = 330;
  const L = 82;
  const R = 26;
  const T = 30;
  const B = 46;
  let xMin = pts[0].x;
  let xMax = Math.max(pts.at(-1).x, core.dayNumber(today));
  // Show the road ahead: to the goal date or the projected date, whichever comes first, at most 6 months out.
  let projTo = null;
  if (status?.projectedDate && status.state !== 'reached') {
    projTo = core.dayNumber(goal.date && goal.date < status.projectedDate ? goal.date : status.projectedDate);
    projTo = Math.min(projTo, core.dayNumber(today) + 183);
  }
  const goalX = goal?.date && !goal.reachedOn ? core.dayNumber(goal.date) : null;
  if (projTo) xMax = Math.max(xMax, projTo);
  if (goalX && goalX - xMax < 183) xMax = Math.max(xMax, goalX);
  if (xMin === xMax) xMin -= 1;
  const ys = pts.flatMap((p) => [p.value, p.trend]);
  if (goal) ys.push(goal.target);
  let yMin = Math.min(...ys);
  let yMax = Math.max(...ys);
  const pad = (yMax - yMin) * 0.1 || 1;
  yMin -= pad;
  yMax += pad;
  const sx = (x) => L + ((x - xMin) / (xMax - xMin)) * (W_ - L - R);
  const sy = (y) => T + (1 - (y - yMin) / (yMax - yMin)) * (H - T - B);
  const out = [];
  for (let i = 0; i <= 4; i++) {
    const v = yMin + ((yMax - yMin) * i) / 4;
    out.push(`<line class="grid" x1="${L}" x2="${W_ - R}" y1="${sy(v)}" y2="${sy(v)}"/>`);
    out.push(`<text class="axis" x="${L - 10}" y="${sy(v) + 6}" text-anchor="end">${v.toFixed(yMax - yMin < 8 ? 1 : 0)}</text>`);
  }
  const span = xMax - xMin;
  const toISO = (x) => new Date(x * 86400000).toISOString().slice(0, 10);
  const step = span > 540 ? 6 : span > 240 ? 3 : span > 120 ? 2 : 1;
  let [y, m] = toISO(xMin).split('-').map(Number);
  for (let i = 0; i < 60; i++) {
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    const x = core.dayNumber(`${y}-${String(m).padStart(2, '0')}-01`);
    if (x > xMax) break;
    if ((m - 1) % step) continue;
    out.push(`<line class="grid faint" x1="${sx(x)}" x2="${sx(x)}" y1="${T}" y2="${H - B}"/>`);
    out.push(`<text class="axis" x="${sx(x)}" y="${H - 16}" text-anchor="middle">${esc(new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'short', ...(m === 1 ? { year: '2-digit' } : {}) }))}</text>`);
  }
  if (goal) {
    out.push(`<line class="goalline" x1="${L}" x2="${W_ - R}" y1="${sy(goal.target)}" y2="${sy(goal.target)}"/>`);
    out.push(`<text class="ref goalref" x="${W_ - R - 4}" y="${sy(goal.target) - 10}" text-anchor="end">Goal ${goal.target}</text>`);
    if (goalX && goalX <= xMax) out.push(`<line class="grid goaldate" x1="${sx(goalX)}" x2="${sx(goalX)}" y1="${T}" y2="${H - B}"/>`);
  }
  out.push(
    pts
      .map((p) => `<circle class="wdot" cx="${sx(p.x).toFixed(1)}" cy="${sy(p.value).toFixed(1)}" r="5" data-action="edit-weight" data-id="${p.id}"><title>${fmtDate(p.date)} · ${fmtW(p.value, w.unit)}</title></circle>`)
      .join(''),
  );
  out.push(`<polyline class="wtrend" points="${pts.map((p) => `${sx(p.x).toFixed(1)},${sy(p.trend).toFixed(1)}`).join(' ')}"/>`);
  if (projTo && status.rate != null) {
    const last = pts.at(-1);
    const endY = last.trend + status.rate * (projTo - last.x);
    out.push(`<line class="projline" x1="${sx(last.x)}" y1="${sy(last.trend)}" x2="${sx(projTo)}" y2="${sy(endY)}"/>`);
  }
  return `<svg class="chart runchart" viewBox="0 0 ${W_} ${H}" role="img" aria-label="Weight over time with trend line${goal ? ' and goal' : ''}">${out.join('')}</svg>`;
}

function weightGoalPanel(w, status) {
  const unit = w.unit;
  if (!w.goal) {
    return `<section class="panel">
      <h2>🎯 Goal</h2>
      <p class="sub">Set a target weight, and a date if you have one. You'll see how far you have to go and when you're on pace to get there.</p>
      <button class="btn primary" type="button" data-action="weight-goal">Set a Goal</button>
    </section>`;
  }
  const g = w.goal;
  const perWeek = (v) => `${fmtDelta(v * 7, unit)}/week`;
  const dir = weight.losing(g) ? 'lose' : 'gain';
  let line = '';
  let cls = '';
  switch (status.state) {
    case 'reached':
      line = `🎉 Reached on ${fmtDate(g.reachedOn)}. Set a new goal to keep going.`;
      cls = 'on-track';
      break;
    case 'on-pace':
      line = g.date
        ? `On pace. At ${perWeek(status.rate)} you'll reach ${g.target} around ${fmtDate(status.projectedDate)}, ${core.daysBetween(status.projectedDate, g.date)} days before ${fmtDate(g.date)}.`
        : `At ${perWeek(status.rate)} you'll reach ${g.target} around ${fmtDate(status.projectedDate)}.`;
      cls = 'on-track';
      break;
    case 'behind':
      line = `Behind. You're trending ${perWeek(status.rate)}; making ${fmtDate(g.date)} takes ${fmtDelta(status.neededPerWeek, unit)}/week. At this pace you'd get there around ${fmtDate(status.projectedDate)}.`;
      cls = 'off-track';
      break;
    case 'past-date':
      line = `The goal date has passed. At ${perWeek(status.rate)} you'll reach ${g.target} around ${fmtDate(status.projectedDate)}. Edit the goal to set a new date.`;
      cls = 'off-track';
      break;
    case 'wrong-way':
      line = `Trending the wrong way: ${perWeek(status.rate)} over the last 4 weeks.${status.neededPerWeek ? ` Making ${fmtDate(g.date)} takes ${fmtDelta(status.neededPerWeek, unit)}/week.` : ''}`;
      cls = 'off-track';
      break;
    case 'steady':
      line = `Holding steady over the last 4 weeks.${status.neededPerWeek ? ` Making ${fmtDate(g.date)} takes ${fmtDelta(status.neededPerWeek, unit)}/week.` : ''}`;
      break;
    default:
      line = `Keep logging. A projection needs at least 4 weigh-ins over 10 days in the last 4 weeks.${status.neededPerWeek ? ` Making ${fmtDate(g.date)} takes ${fmtDelta(status.neededPerWeek, unit)}/week.` : ''}`;
  }
  // How far the trend has moved in the goal's direction, in the scale's own units (no percentages).
  const moved = (weight.losing(g) ? g.startValue - status.current : status.current - g.startValue);
  const movedText = status.state === 'reached' ? fmtW(Math.abs(g.target - g.startValue), unit) : moved > 0.05 ? fmtW(moved, unit) : '—';
  const movedLabel = status.state === 'reached' ? `${dir === 'lose' ? 'lost' : 'gained'} in all` : moved < -0.05 ? `${dir === 'lose' ? 'up' : 'down'} ${fmtW(Math.abs(moved), unit)} since the start` : `${dir === 'lose' ? 'lost' : 'gained'} so far`;
  return `<section class="panel weight-goal">
    <div class="panel-head"><h2>🎯 Goal: ${fmtW(g.target, unit)}${g.date ? ` by ${fmtDate(g.date)}` : ''}</h2></div>
    <div class="goal-nums">
      <span><strong>${status.state === 'reached' ? 'Done' : fmtW(status.toGo, unit)}</strong><small>${status.state === 'reached' ? 'goal reached' : `to ${dir}`}</small></span>
      <span><strong>${movedText}</strong><small>${movedLabel}</small></span>
      ${g.date && status.daysLeft > 0 && status.state !== 'reached' ? `<span><strong>${status.daysLeft}</strong><small>days left</small></span>` : ''}
    </div>
    <div class="progress"><span style="width:${(status.progress * 100).toFixed(1)}%"></span></div>
    <div class="goal-range"><span>${fmtW(g.startValue, unit)}</span><span>${fmtW(g.target, unit)}</span></div>
    <p class="trend ${cls}">${esc(line)}</p>
    <div class="row-actions">
      ${status.state === 'reached' ? '<button class="btn primary small" type="button" data-action="weight-goal-new">Set a New Goal</button>' : ''}
      <button class="btn small" type="button" data-action="weight-goal">Edit Goal</button>
      <button class="btn small ghost" type="button" data-action="weight-goal-remove">Remove</button>
    </div>
  </section>`;
}

function weightView() {
  const w = W();
  const unit = w.unit;
  const series = weight.trendSeries(w.entries);
  const today = core.todayISO();
  const head = `${tabsView('weight')}<section class="hero"><h1>Weight</h1>`;
  if (!series.length) {
    return `${head}<p class="sub">Track your weight and see where it's heading.</p></section>
      <section class="panel welcome-run">
        <h2>Start With Today's Weight</h2>
        <p class="sub">Weigh in whenever you like; mornings before breakfast give the steadiest numbers. Day-to-day swings are normal, so the app follows a smoothed trend line and shows which way it's heading.</p>
        <button class="btn primary" type="button" data-action="log-weight">＋ Log Weight</button>
      </section>
      ${weightGoalPanel(w, weight.goalStatus(w, today))}`;
  }
  const last = series.at(-1);
  const status = weight.goalStatus(w, today);
  const rate = weight.ratePerDay(series, today);
  const ch30 = weight.changeOver(series, 30, today);
  const list = [...series].reverse();
  const shown = list.slice(0, state.weightListLimit);
  return `${head}<p class="sub">Last weigh-in ${fmtDate(last.date)} · ${fmtW(last.value, unit)}</p></section>
    <section class="stats big three">
      <div><span class="label">Trend</span><span class="value">${(Math.round(last.trend * 10) / 10).toFixed(1)}</span><span class="sub">${unit} smoothed</span></div>
      <div><span class="label">30 Days</span><span class="value">${ch30 == null ? '—' : fmtDelta(ch30, '').trim()}</span><span class="sub">${ch30 == null ? 'needs a month' : unit}</span></div>
      <div><span class="label">Per Week</span><span class="value">${rate == null ? '—' : fmtDelta(rate * 7, '').trim()}</span><span class="sub">${rate == null ? 'needs 10+ days' : `${unit}, last 4 weeks`}</span></div>
    </section>
    ${weightGoalPanel(w, status)}
    <section class="panel">
      <h2>📉 Trend</h2>
      <div class="chips">${WEIGHT_RANGES.map(([k, l]) => chip('weight-range', 'value', k, state.weightRange, l)).join('')}</div>
      ${weightChart(series, w, status)}
      <p class="sub tiny">Dots are weigh-ins; the line is the smoothed trend, which ignores day-to-day water swings.${w.goal ? ' The dotted line is your goal' + (status?.projectedDate && status.state !== 'reached' ? ', and the dashed line is where the trend is heading.' : '.') : ''} Tap a dot to edit it.</p>
    </section>
    <section class="panel">
      <h2>Weigh-Ins</h2>
      <ul class="runs">${shown
        .map((p, i) => {
          const prev = list[i + 1];
          return `<li class="run-row" data-action="edit-weight" data-id="${p.id}">
            <div><strong>${fmtDate(p.date)}</strong>${p.note ? `<span class="sub">${esc(p.note)}</span>` : ''}</div>
            <div class="run-nums"><span>${fmtW(p.value, unit)}</span><span class="sub">${prev ? fmtDelta(p.value - prev.value, unit) : 'first'}</span></div>
          </li>`;
        })
        .join('')}</ul>
      ${list.length > shown.length ? `<button class="btn wide" type="button" data-action="more-weights">Show More (${list.length - shown.length} older)</button>` : ''}
    </section>
    <p class="sub center">Units: ${weight.UNITS.map((u) => `<button type="button" class="link${u === unit ? ' active' : ''}" data-action="weight-unit" data-value="${u}">${u}</button>`).join(' · ')}</p>`;
}

function openWeightDialog(id = null) {
  const w = W();
  const e = id ? w.entries.find((x) => x.id === id) : null;
  const last = weight.latest(w);
  openDialog(
    e ? 'Edit Weigh-In' : 'Log Weight',
    [
      { name: 'value', type: 'number', label: `Weight (${w.unit})`, required: true, value: e?.value ?? '', placeholder: last ? String(last.value) : '' },
      { name: 'date', type: 'date', label: 'Date', required: true, value: e?.date ?? core.todayISO(), today: !e },
      { name: 'note', label: 'Note (optional)', value: e?.note ?? '', placeholder: 'After a run, new scale…' },
    ],
    {
      submitLabel: e ? 'Save' : 'Log Weight',
      secondary: e ? { label: 'Delete', onClick: () => deleteWeight(id) } : null,
      onSubmit: (raw) => {
        const value = weight.parseWeight(raw.value);
        if (value == null) return `Enter your weight in ${w.unit}.`;
        if (!raw.date) return 'Pick a date.';
        if (raw.date > core.todayISO()) return "That date hasn't happened yet.";
        let res;
        let reached = false;
        commit((d) => {
          const wd = W(d);
          res = weight.upsertEntry(wd, { date: raw.date, value, note: String(raw.note ?? '').trim() }, id);
          reached = weight.checkReached(wd);
        });
        if (reached) celebrate(`🎉 Weight goal reached: ${fmtW(W().goal.target, W().unit)}!`);
        else if (res.replaced) toast(`Replaced the weigh-in for ${fmtDate(raw.date)}`);
        else if (!id) toast(`Logged ${fmtW(value, w.unit)}`);
        return null;
      },
    },
  );
}

// ＋ Log → Retroactive Exercise (V42): mark a day as an exercise day without logging anything (pickleball, lifts you
// don't track). Marked days count on the Stats page and the heat map. "No" removes a mark.
function openRetroDialog(date = core.todayISO()) {
  const now = core.currentYear();
  openDialog(
    'Retroactive Exercise',
    [
      { name: 'date', type: 'date', label: 'Which Day?', required: true, value: date, minYear: now - 5, maxYear: now },
      {
        name: 'did',
        type: 'segmented',
        value: 'yes',
        options: [
          ['yes', 'Yes', 'I exercised that day'],
          ['no', 'No', 'Remove the mark from that day'],
        ],
      },
    ],
    {
      message: 'Counts the day as an exercise day on Stats and the heat map, without logging a Best or a session.',
      submitLabel: 'Save',
      onSubmit: (raw) => {
        if (!core.isISODate(raw.date)) return 'Pick a day.';
        if (raw.date > core.todayISO()) return "That day hasn't happened yet.";
        const on = raw.did !== 'no';
        const logged = stats.loggedDays(state.data).has(raw.date);
        const changed = commit((d) => stats.setManualDay(d, raw.date, on));
        const undo = changed ? { action: 'Undo', onAction: () => commit((d) => stats.setManualDay(d, raw.date, !on)) } : {};
        const day = fmtDate(raw.date);
        if (on) toast(changed ? `${day} marked as an exercise day ✓` : `${day} was already marked`, undo);
        else if (!changed) toast(`${day} wasn't marked${logged ? ', but it counts because you logged something that day' : ''}`);
        else toast(logged ? `Mark removed. ${day} still counts because you logged something that day.` : `${day} is no longer an exercise day`, undo);
        return null;
      },
    },
  );
}

function deleteWeight(id) {
  const removed = commit((d) => core.removeById(W(d).entries, id));
  if (!removed) return;
  toast('Weigh-in deleted', { action: 'Undo', onAction: () => commit((d) => core.insertAt(W(d).entries, removed.item, removed.index)) });
}

function openWeightGoalDialog({ fresh = false } = {}) {
  const w = W();
  const g = fresh ? null : w.goal;
  const last = weight.latest(w);
  openDialog(
    g ? 'Edit Weight Goal' : 'Set a Weight Goal',
    [
      { name: 'target', type: 'number', label: `Goal weight (${w.unit})`, required: true, value: g?.target ?? '' },
      { name: 'date', type: 'date', label: 'Reach it by (optional)', value: g?.date ?? '' },
    ],
    {
      message: g
        ? `Progress is still measured from ${g.startValue} ${w.unit}, where this goal started on ${fmtDate(g.startDate)}.`
        : last
          ? `Progress is measured from your current trend weight.`
          : 'Log a weigh-in too, so the app knows where you are starting from.',
      onSubmit: (raw) => {
        const target = weight.parseWeight(raw.target);
        if (target == null) return `Enter a goal weight in ${w.unit}.`;
        if (raw.date && raw.date <= core.todayISO()) return 'Pick a date in the future, or leave it empty.';
        let reached = false;
        commit((d) => {
          const wd = W(d);
          if (g) weight.editGoal(wd, { target, date: raw.date });
          else weight.setGoal(wd, { target, date: raw.date });
          reached = Boolean(wd.goal.reachedOn);
        });
        toast(reached ? 'You are already there. Goal marked reached.' : 'Goal saved');
        return null;
      },
    },
  );
}

function removeWeightGoal() {
  confirmPop({
    title: 'Remove Weight Goal?',
    message: 'Your weigh-ins stay. You can set a new goal any time.',
    okLabel: 'Remove',
    danger: true,
    onOk: () => {
      let before = null;
      commit((d) => {
        const wd = W(d);
        before = { goal: wd.goal, history: [...wd.goalHistory] };
        weight.removeGoal(wd);
      });
      toast('Goal removed', {
        action: 'Undo',
        onAction: () =>
          commit((d) => {
            const wd = W(d);
            wd.goal = before.goal;
            wd.goalHistory = before.history;
          }),
      });
    },
  });
}

// ---------- dialogs ----------

// New logs default to today. The date shows as one line ("Today · Change") instead of a box to fill in.
// The hidden date is refreshed to the real today when the form is saved, so a form left open overnight still logs today.
function todayDateHTML(name = 'date') {
  const now = core.currentYear();
  return `<div class="date-today" data-date-today><span class="date-today-label">📅 <strong>Today</strong> <span class="sub">${fmtDate(core.todayISO())}</span></span><button type="button" class="link" data-date-change>Change</button>${datePickHTML(name, core.todayISO(), { auto: true, hidden: true, minYear: now - 40, maxYear: now })}</div>`;
}

// A date is picked with three drop-downs (month, day, year), so each part is one tap and nothing has to be reopened.
// A hidden box with the field's name holds the finished date (yyyy-mm-dd), or nothing while it is blank.
const PICK_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const daysInMonth = (y, m) => new Date(y, m, 0).getDate();

function datePickHTML(name, value = '', { auto = false, optional = false, hidden = false, minYear, maxYear, defaultYear } = {}) {
  const now = core.currentYear();
  const [vy, vm, vd] = value && core.isISODate(value) ? value.split('-').map(Number) : [null, null, null];
  const lo = Math.min(minYear ?? now - 30, vy ?? 9999, defaultYear ?? 9999);
  const hi = Math.max(maxYear ?? now + 10, vy ?? 0, defaultYear ?? 0);
  const opt = (v, label, on) => `<option value="${v}"${on ? ' selected' : ''}>${label}</option>`;
  const months = [opt('', 'Month', false), ...PICK_MONTHS.map((n, i) => opt(i + 1, n, vm === i + 1))].join('');
  const days = [opt('', 'Day', false), ...Array.from({ length: vy && vm ? daysInMonth(vy, vm) : 31 }, (_, i) => opt(i + 1, i + 1, vd === i + 1))].join('');
  const years = [opt('', 'Year', false), ...Array.from({ length: hi - lo + 1 }, (_, i) => opt(lo + i, lo + i, vy === lo + i))].join('');
  return `<div class="datepick" data-datepick${defaultYear ? ` data-default-year="${defaultYear}"` : ''}${hidden ? ' hidden' : ''}>
    <input type="hidden" name="${name}" value="${esc(value ?? '')}"${auto ? ' data-auto-today' : ''}>
    <select data-dp="m" aria-label="Month">${months}</select><select data-dp="d" aria-label="Day">${days}</select><select data-dp="y" aria-label="Year">${years}</select>
    ${optional ? `<button type="button" class="link" data-dp-clear${vy ? '' : ' hidden'}>Clear</button>` : ''}
  </div>`;
}

// Puts a date picker's drop-downs in step with its hidden box (used after a draft or a script sets the date).
function syncDatePick(box) {
  if (!box) return;
  const hidden = box.querySelector('input[type=hidden]');
  const [m, d, y] = ['m', 'd', 'y'].map((k) => box.querySelector(`[data-dp=${k}]`));
  const ok = core.isISODate(hidden.value);
  const [vy, vm, vd] = ok ? hidden.value.split('-').map(Number) : ['', '', ''];
  if (ok && ![...y.options].some((o) => o.value === String(vy))) y.append(new Option(vy, vy));
  y.value = String(vy);
  m.value = String(vm);
  fillDays(box);
  d.value = String(vd);
  box.querySelector('[data-dp-clear]')?.toggleAttribute('hidden', !ok);
}

function fillDays(box) {
  const m = box.querySelector('[data-dp=m]');
  const d = box.querySelector('[data-dp=d]');
  const y = box.querySelector('[data-dp=y]');
  const dim = y.value && m.value ? daysInMonth(Number(y.value), Number(m.value)) : 31;
  const cur = d.value;
  d.innerHTML = `<option value="">Day</option>${Array.from({ length: dim }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('')}`;
  d.value = cur ? String(Math.min(Number(cur), dim)) : '';
}

// Picking any part fills in the rest with sensible values, so there is never a half-finished date.
document.addEventListener(
  'change',
  (e) => {
    const sel = e.target.closest?.('[data-datepick] select');
    if (!sel) return;
    const box = sel.closest('[data-datepick]');
    const hidden = box.querySelector('input[type=hidden]');
    const [m, d, y] = ['m', 'd', 'y'].map((k) => box.querySelector(`[data-dp=${k}]`));
    if (m.value || d.value || y.value) {
      const [ty, tm] = core.todayISO().split('-').map(Number);
      const fixedYear = Number(box.dataset.defaultYear) || null;
      if (!y.value) y.value = String(fixedYear ?? ty);
      if (!m.value) m.value = String(fixedYear && fixedYear !== ty ? 1 : tm);
      if (!d.value) d.value = '1';
    }
    fillDays(box);
    const done = y.value && m.value && d.value;
    hidden.value = done ? `${y.value}-${String(m.value).padStart(2, '0')}-${String(d.value).padStart(2, '0')}` : '';
    hidden.removeAttribute('data-auto-today');
    box.querySelector('[data-dp-clear]')?.toggleAttribute('hidden', !done);
    hidden.dispatchEvent(new Event('input', { bubbles: true }));
  },
  true,
);
document.addEventListener('click', (e) => {
  const clear = e.target.closest?.('[data-dp-clear]');
  if (!clear) return;
  const box = clear.closest('[data-datepick]');
  box.querySelector('input[type=hidden]').value = '';
  box.querySelectorAll('select').forEach((x) => (x.value = ''));
  fillDays(box);
  clear.hidden = true;
  box.querySelector('input[type=hidden]').dispatchEvent(new Event('input', { bubbles: true }));
});

function fieldHTML(f) {
  const html = fieldInner(f);
  return f.when ? `<div class="when" data-when="${f.when}">${html}</div>` : html;
}

const TIP_WORD = { plates: 'the plates', dumbbell: 'each dumbbell', stack: 'each stack' };

function setRowHTML(n, set = {}) {
  return `<div class="set-row">
    <span class="set-n">${n}</span>
    <input type="number" name="weight" step="any" min="0" inputmode="decimal" placeholder="0" aria-label="Weight for set ${n}" value="${esc(set.weight || '')}">
    <input type="number" name="reps" step="1" min="1" inputmode="numeric" placeholder="reps" aria-label="Reps for set ${n}" value="${esc(set.reps ?? '')}">
    <button type="button" class="link danger" data-remove-set aria-label="Remove set ${n}">✕</button>
  </div>`;
}

const valuePlaceholder = (unit) => ({ hr: 'h:mm:ss', min: 'm:ss', sec: '12.89 or m:ss' })[core.normalizeUnit(unit)] ?? '';

// A text box for a result. Times (minutes, hours) can be typed like 6:36 or 2:34:36, and decimals work too.
function valueInputHTML(name, unit, value = '', required = false) {
  const time = core.isTimeUnit(unit);
  return `<input type="text" name="${name}" data-value-input ${required ? 'required' : ''} inputmode="${time ? 'text' : 'decimal'}" autocomplete="off" autocapitalize="off" placeholder="${esc(valuePlaceholder(unit))}" value="${esc(value)}">`;
}

// Keeps value boxes in step with the unit drop-down (full keyboard for times, number pad otherwise).
function applyUnitHints(form) {
  const unit = form.querySelector('select[name=unit]')?.value ?? '';
  const time = core.isTimeUnit(unit);
  form.querySelectorAll('[data-value-input]').forEach((el) => {
    el.inputMode = time ? 'text' : 'decimal';
    el.placeholder = valuePlaceholder(unit);
  });
  form.querySelectorAll('.dir-hint').forEach((el) => (el.hidden = !time));
  form.querySelectorAll('.time-hint').forEach((el) => {
    el.hidden = !time;
    if (time) el.textContent = core.timeHelp(unit);
  });
}

function fieldInner(f) {
  if (f.type === 'date' && f.today) return todayDateHTML(f.name);
  // A tucked-away date (V43): a quiet one-line link that reveals the picker when tapped.
  if (f.type === 'date' && f.collapsed) {
    return `<div class="datefield subtle-date"><button type="button" class="link subtle-link" data-reveal-date>${esc(f.collapsed)}</button><div data-reveal-box hidden><span class="dlabel">${esc(f.label)}</span>${datePickHTML(f.name, f.value ?? '', { optional: !f.required, minYear: f.minYear, maxYear: f.maxYear, defaultYear: f.defaultYear })}${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</div></div>`;
  }
  if (f.type === 'date') {
    return `<div class="datefield"><span class="dlabel">${esc(f.label)}</span>${datePickHTML(f.name, f.value ?? '', { optional: !f.required, minYear: f.minYear, maxYear: f.maxYear, defaultYear: f.defaultYear })}${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</div>`;
  }
  if (f.type === 'tags') return tagsFieldHTML(f.value ?? []);
  if (f.type === 'action') return `<button type="button" class="btn small" data-field-action="${f.id}">${esc(f.label)}</button>`;
  if (f.type === 'value') {
    return `<label>${esc(f.label)}${valueInputHTML(f.name, f.unit, f.value ?? '', f.required)}${f.hint ? `<small>${esc(f.hint)}</small>` : ''}<small class="time-hint" ${core.isTimeUnit(f.unit) ? '' : 'hidden'}>${core.isTimeUnit(f.unit) ? esc(core.timeHelp(f.unit)) : ''}</small></label>`;
  }
  if (f.type === 'combo') {
    const opts = f.options.map(([v, l]) => `<option value="${esc(v)}" ${f.value === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
    return `<div class="combo" data-combo>
      <label>${esc(f.label)}<select name="${f.name}">${opts}<option value="__custom__">${esc(f.customLabel ?? 'Add Custom…')}</option></select>${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</label>
      <label class="combo-custom" hidden>${esc(f.customFieldLabel ?? 'Custom')}<input type="text" name="${f.name}__custom" autocomplete="off" placeholder="${esc(f.placeholder ?? '')}"></label>
    </div>`;
  }
  if (f.type === 'sets') {
    const rows = f.value.map((s, i) => setRowHTML(i + 1, s)).join('');
    return `<div class="sets" data-sets>
      ${f.tipNote ? `<p class="sub sets-note">${esc(f.tipNote)}</p>` : ''}
      <div class="sets-head"><span>Set</span><span>${f.assisted ? 'Assist' : f.bw ? 'Added' : 'Weight'} (${esc(f.unit)})</span><span>Reps</span><span></span></div>
      <div data-sets-list style="display:grid;gap:8px">${rows}</div>
      ${f.assisted || f.bw || f.tip === 'none' || f.tip === 'single' ? '' : `<div class="plate-bar" data-plate-bar data-unit="${esc(f.unit)}"data-tip="${f.tip}"><div class="plate-text" data-plate-text>${TIP_WORD[f.tip] ? `Tap a weight to see ${TIP_WORD[f.tip]}.` : ''}</div></div>`}
      <button type="button" class="btn small" data-add-set>＋ Add Set</button>
      <small>${f.assisted ? 'Leave a set empty to use the set above it. Enter 0 or clear set 1 for no assistance.' : 'An empty weight or reps box uses the set above it, so changing set 2 carries on to set 3. Leave all weights empty for bodyweight.'}</small>
    </div>`;
  }
  if (f.type === 'section') {
    return `<div class="dlg-section"><h3>${esc(f.title)}</h3>${f.note ? `<p class="sub">${esc(f.note)}</p>` : ''}</div>`;
  }
  if (f.type === 'segmented') {
    const opts = f.options
      .map(
        ([v, l, d]) =>
          `<label class="seg"><input type="radio" name="${f.name}" value="${v}" ${f.value === v ? 'checked' : ''}><span><strong>${esc(l)}</strong><small>${esc(d)}</small></span></label>`,
      )
      .join('');
    return `<div class="segmented" role="radiogroup">${opts}</div>`;
  }
  if (f.type === 'checkbox') {
    return `<label class="check"><input type="checkbox" name="${f.name}" ${f.value ? 'checked' : ''}> ${esc(f.label)}</label>`;
  }
  if (f.type === 'select') {
    const options = f.options.map(([v, l]) => `<option value="${v}" ${f.value === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
    return `<label>${esc(f.label)}<select name="${f.name}">${options}</select>${f.hint ? `<small${f.hintTime ? ' class="dir-hint"' : f.hintClass ? ` class="${f.hintClass}"` : ''}>${esc(f.hint)}</small>` : ''}</label>`;
  }
  if (f.type === 'textarea') {
    return `<label>${esc(f.label)}<textarea name="${f.name}" rows="${f.rows ?? 3}" ${f.readonly ? 'readonly' : ''}>${esc(f.value ?? '')}</textarea></label>`;
  }
  const attrs = [
    `type="${f.type ?? 'text'}"`,
    `name="${f.name}"`,
    f.required ? 'required' : '',
    f.type === 'number' ? 'step="any" inputmode="decimal"' : '',
    f.placeholder ? `placeholder="${esc(f.placeholder)}"` : '',
    f.autocomplete ? `autocomplete="${f.autocomplete}"` : 'autocomplete="off"',
    f.autocapitalize ? `autocapitalize="${f.autocapitalize}"` : '',
  ].join(' ');
  return `<label>${esc(f.label)}<input ${attrs} value="${esc(f.value ?? '')}">${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</label>`;
}

// The value of a drop-down that also lets you type a new choice.
function comboValue(raw, name) {
  return raw[name] === '__custom__' ? String(raw[`${name}__custom`] ?? '').trim() : String(raw[name] ?? '').trim();
}

function openDialog(title, fields, { submitLabel = 'Save', onSubmit, secondary, message, draft } = {}) {
  const form = document.createElement('form');
  form.className = 'dlg-form';
  form.innerHTML = `
    <div class="dlg-top"><h2>${esc(title)}</h2><button type="button" class="dlg-x" data-x aria-label="Close">✕</button></div>
    ${message ? `<p class="sub">${esc(message)}</p>` : ''}
    ${fields.map(fieldHTML).join('')}
    <p class="form-error" role="alert"></p>
    <div class="dlg-actions">
      ${secondary ? `<button type="button" class="btn${secondary.danger === false ? '' : ' danger'}" data-secondary></button>` : ''}
      <span class="grow"></span>
      <button type="button" class="btn ghost" data-cancel>Cancel</button>
      <button type="submit" class="btn primary">${esc(submitLabel)}</button>
    </div>
    <div class="discard" hidden role="alertdialog" aria-label="Discard changes?">
      <strong>Discard This Entry?</strong>
      <span class="sub">What you entered won’t be saved.</span>
      <div class="dlg-actions"><button type="button" class="btn" data-keep>Keep Editing</button><button type="button" class="btn danger" data-discard>Discard</button></div>
    </div>`;

  const errorEl = form.querySelector('.form-error');
  const syncWhen = () => {
    const mode = form.querySelector('input[name=mode]:checked')?.value;
    form.querySelectorAll('[data-when]').forEach((el) => {
      el.hidden = el.dataset.when !== mode;
    });
  };
  form.addEventListener('change', (e) => {
    syncWhen();
    const combo = e.target.closest?.('[data-combo]');
    if (combo) {
      const custom = combo.querySelector('.combo-custom');
      const show = combo.querySelector('select').value === '__custom__';
      custom.hidden = !show;
      if (show) custom.querySelector('input').focus();
    }
  });
  syncWhen();

  // Sets editor: add a set (copying the one above it), remove a set, keep the numbers in order.
  const renumber = () => {
    form.querySelectorAll('[data-sets-list] .set-row').forEach((row, i) => {
      row.querySelector('.set-n').textContent = i + 1;
    });
  };
  const plateBar = form.querySelector('[data-plate-bar]');
  if (plateBar) {
    let current = null;
    const showPlates = () => {
      const w = Number(current?.value || current?.placeholder);
      const unit = plateBar.dataset.unit;
      const text = plateBar.querySelector('[data-plate-text]');
      const tip = plateBar.dataset.tip;
      if (!current) {
        text.textContent = `Tap a weight to see ${TIP_WORD[tip]}.`;
        return;
      }
      if (!(w > 0)) {
        text.textContent = `Enter a weight to see ${TIP_WORD[tip]}.`;
        return;
      }
      // Dumbbells and two-stack cable machines: the logged weight is both sides together, so each side is half.
      if (tip === 'dumbbell' || tip === 'stack') {
        text.textContent = `${tip === 'stack' ? 'Each stack' : 'Each dumbbell'}: ${fmtNum(Math.round((w / 2) * 100) / 100)} ${unit} (${fmtNum(w)} ÷ 2)`;
        return;
      }
      const r = core.platesPerSide(w, unit);
      if (r.underBar) text.textContent = `Lighter than the ${r.bar} ${unit} bar.`;
      else if (!r.plates.length) text.textContent = `Just the ${r.bar} ${unit} bar.`;
      else text.textContent = `Per side: ${r.plates.join(' + ')}${r.leftover ? ` (+${fmtNum(r.leftover)} ${unit} unmatched)` : ''}`;
    };
    form.addEventListener('focusin', (e) => {
      if (e.target.matches('[data-sets-list] [name=weight]')) {
        current = e.target;
        showPlates();
      }
    });
    form.addEventListener('input', (e) => {
      if (e.target === current) showPlates();
    });
  }

  // Sets 2 and up show the weight from the set above in grey while empty, and use it when saved.
  // So changing set 2 carries on to set 3 and beyond. Typing a weight in a set overrides it.
  const syncWeightHints = () => {
    const weights = [...form.querySelectorAll('[data-sets-list] [name=weight]')];
    if (!weights.length) return;
    let carry = weights[0].value;
    weights.forEach((w, i) => {
      if (i === 0) return;
      w.placeholder = carry || '0';
      if (w.value !== '') carry = w.value;
    });
    // Reps carry down the same way.
    const reps = [...form.querySelectorAll('[data-sets-list] [name=reps]')];
    let carryReps = reps[0]?.value ?? '';
    reps.forEach((r, i) => {
      if (i === 0) return;
      r.placeholder = carryReps || 'reps';
      if (r.value !== '') carryReps = r.value;
    });
  };
  syncWeightHints();
  form.addEventListener('input', (e) => {
    if (e.target.matches('[data-sets-list] [name=weight], [data-sets-list] [name=reps]')) syncWeightHints();
  });

  form.addEventListener('click', (e) => {
    const list = form.querySelector('[data-sets-list]');
    if (!list) return;
    if (e.target.closest('[data-add-set]')) {
      const rows = list.querySelectorAll('.set-row');
      const prev = rows[rows.length - 1];
      const tmp = document.createElement('div');
      tmp.innerHTML = setRowHTML(rows.length + 1, {
        weight: '', // follows the set above
        reps: '', // follows the set above
      });
      const row = tmp.firstElementChild;
      list.append(row);
      syncWeightHints();
      row.querySelector('[name=reps]').focus();
    } else if (e.target.closest('[data-remove-set]')) {
      const rows = list.querySelectorAll('.set-row');
      if (rows.length > 1) {
        e.target.closest('.set-row').remove();
        renumber();
        syncWeightHints();
      }
    }
  });
  // Closing with anything typed in asks first, so a stray tap does not lose your work.
  const snapshot = () => JSON.stringify([...new FormData(form)].map(([k, v]) => [k, String(v)]));
  const initial = snapshot();
  const discard = form.querySelector('.discard');
  const attemptClose = () => {
    if (snapshot() === initial) {
      closeDialog();
      return;
    }
    discard.hidden = false;
    form.classList.add('confirming');
    discard.querySelector('[data-keep]').focus();
  };
  dlg._attempt = attemptClose;
  form.querySelector('[data-cancel]').addEventListener('click', attemptClose);
  form.querySelector('[data-x]').addEventListener('click', attemptClose);
  // Pressing these buttons must not pull focus out of the field being typed in. Otherwise the phone keyboard
  // closes, the page shifts, and the first tap is lost (it used to take several taps to cancel).
  for (const btn of form.querySelectorAll('[data-x], [data-cancel], [data-keep], [data-discard]')) {
    btn.addEventListener('pointerdown', (e) => e.preventDefault());
  }
  form.querySelector('[data-keep]').addEventListener('click', () => {
    discard.hidden = true;
    form.classList.remove('confirming');
  });
  form.querySelector('[data-discard]').addEventListener('click', closeDialog);
  if (secondary) {
    const btn = form.querySelector('[data-secondary]');
    btn.textContent = secondary.label;
    btn.addEventListener('click', () => {
      closeDialog();
      secondary.onClick();
    });
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = form.querySelector('[type=submit]');
    submitBtn.disabled = true;
    try {
      const error = await onSubmit(Object.fromEntries(new FormData(form)), form);
      if (error) errorEl.textContent = error;
      else closeDialog();
    } finally {
      submitBtn.disabled = false;
    }
  });

  dlg.replaceChildren(form);
  if (dlg.open) dlg.close();
  dlg.showModal();
  form.querySelector('input:not([type=checkbox]), select, textarea:not([readonly])')?.focus();
  // Logging forms keep a draft on the device as you type, so an app update or iOS closing the app between sets
  // doesn't lose what you entered. Closing the form (saved or discarded) clears it.
  if (draft) {
    const save = () => writeJSON(DRAFT_KEY, { ...draft, at: Date.now(), values: readDraft(form) });
    form.addEventListener('input', save);
    form.addEventListener('change', save);
    form.addEventListener('click', (e) => {
      if (e.target.closest('[data-add-set], [data-remove-set], [data-date-change]')) setTimeout(save, 0);
    });
  }
}

const DRAFT_KEY = 'pbt.draft';
const DRAFT_MAX_AGE = 12 * 3600 * 1000;

function readDraft(form) {
  const val = (sel) => form.querySelector(sel)?.value ?? '';
  const dateEl = form.querySelector('input[name=date]');
  return {
    result: val('[name=result]'),
    notes: val('[name=notes]'),
    tags: [...form.querySelectorAll('input[name=tag]:checked')].map((i) => i.value),
    tagNew: val('[name=tag_new]'),
    date: dateEl?.value ?? '',
    dateAuto: Boolean(dateEl?.hasAttribute('data-auto-today')),
    sets: [...form.querySelectorAll('[data-sets-list] .set-row')].map((r) => [r.querySelector('[name=weight]').value, r.querySelector('[name=reps]').value]),
    alsoBest: form.querySelector('[name=alsoBest]')?.checked ?? null,
  };
}

// Reopens a log that was in progress when the app reloaded, with everything you had typed.
function restoreDraft() {
  const d = readJSON(DRAFT_KEY, null);
  if (!d) return false;
  if (!(Date.now() - d.at < DRAFT_MAX_AGE)) {
    clearDraft();
    return false;
  }
  if (d.kind === 'session' && core.findExercise(state.data, d.exerciseId)) openSessionDialog(d.exerciseId, d.sessionId ?? null);
  else if (d.kind === 'attempt' && core.findActivity(state.data, d.activityId)) openAttemptDialog(d.activityId, d.attemptId ?? null, { past: Boolean(d.past) });
  else {
    clearDraft();
    return false;
  }
  const form = dlg.querySelector('form');
  const v = d.values ?? {};
  const setVal = (sel, value) => {
    const el = form.querySelector(sel);
    if (el && value != null) el.value = value;
  };
  setVal('[name=result]', v.result);
  setVal('[name=notes]', v.notes);
  setVal('[name=tag_new]', v.tagNew);
  form.querySelectorAll('input[name=tag]').forEach((i) => (i.checked = (v.tags ?? []).includes(i.value)));
  if (v.alsoBest != null && form.querySelector('[name=alsoBest]')) form.querySelector('[name=alsoBest]').checked = v.alsoBest;
  if (v.dateAuto === false && v.date) {
    form.querySelector('[data-date-change]')?.click();
    setVal('input[name=date]', v.date);
    syncDatePick(form.querySelector('[data-datepick]'));
  }
  if (Array.isArray(v.sets) && form.querySelector('[data-sets-list]')) {
    const list = form.querySelector('[data-sets-list]');
    while (list.querySelectorAll('.set-row').length < v.sets.length) form.querySelector('[data-add-set]').click();
    while (list.querySelectorAll('.set-row').length > Math.max(1, v.sets.length)) list.lastElementChild.remove();
    list.querySelectorAll('.set-row').forEach((row, i) => {
      row.querySelector('[name=weight]').value = v.sets[i]?.[0] ?? '';
      row.querySelector('[name=reps]').value = v.sets[i]?.[1] ?? '';
    });
    list.querySelector('[name=weight]')?.dispatchEvent(new Event('input', { bubbles: true }));
  }
  document.activeElement?.blur?.();
  toast('Picked up where you left off.');
  return true;
}

function clearDraft() {
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* storage unavailable */
  }
}

function closeDialog() {
  clearDraft();
  dlg._attempt = null;
  if (dlg.open) dlg.close();
  dlg.replaceChildren();
}

function activityFields(a) {
  const isNew = !a;
  return [
    { type: 'section', title: '1 · What Are You Tracking?', note: isNew ? 'Give it a name and say how it is measured.' : '' },
    { name: 'name', label: 'Name', required: true, value: a?.name ?? '', placeholder: '5K Run' },
    {
      name: 'unit',
      type: 'combo',
      label: 'Unit',
      value: core.normalizeUnit(a?.unit),
      options: [['', 'No Unit'], ...core.unitOptions(state.data)],
      customLabel: 'Add Custom Unit…',
      customFieldLabel: 'Custom Unit',
      placeholder: 'rounds, laps, watts…',
    },
    {
      name: 'direction',
      type: 'select',
      label: 'What Counts as Better?',
      value: a?.direction ?? 'higher',
      options: [
        ['higher', 'Higher or longer is better'],
        ['lower', 'Lower or shorter is better'],
      ],
      hint: 'Racing the clock? Pick lower or shorter. Holding as long as you can, like a dead hang? Pick higher or longer.',
      hintTime: true,
    },
    {
      name: 'category',
      type: 'combo',
      label: 'Category (Optional)',
      value: a?.category ?? '',
      options: [['', 'No Category'], ...state.data.bestCategories.map((c) => [c, c])],
      customLabel: 'Add New Category…',
      customFieldLabel: 'New Category',
      placeholder: 'Push, Pull, Run…',
    },
    { type: 'section', title: '2 · Goal (Optional)', note: `A target to beat in ${core.currentYear()}. Skip it for now and add one any time from the Best’s page.` },
    {
      name: 'target',
      type: 'value',
      unit: a?.unit ?? '',
      label: `${core.currentYear()} Goal`,
      value: core.inputText(a?.target, a?.unit),
      hint: `A target to beat this year, for example 185 when your best is 170. Beating your Personal Best is its own goal.`,
    },
    { name: 'goalDate', type: 'date', label: 'Goal Date', value: a?.goalDate ?? '', hint: `Optional deadline, in ${core.currentYear()}.`, minYear: core.currentYear(), maxYear: core.currentYear(), defaultYear: core.currentYear() },
  ];
}

function openActivityDialog(id = null) {
  const existing = id ? core.findActivity(state.data, id) : null;
  openDialog(existing ? 'Edit Activity' : 'New Activity', activityFields(existing), {
    submitLabel: existing ? 'Save Changes' : 'Create Activity',
    onSubmit: (raw) => {
      const unit = comboValue(raw, 'unit');
      const { error, value } = core.parseActivityInput({ ...raw, unit, category: comboValue(raw, 'category'), trackOnly: false });
      if (error) return error;
      value.startBest = existing?.startBest ?? null; // the Personal Best is edited by tapping it on the Best's page
      const addCategory = (d) => {
        const known = d.bestCategories.find((c) => c.toLowerCase() === value.category.toLowerCase());
        if (known) value.category = known;
        else if (value.category) d.bestCategories.push(value.category);
      };
      if (existing) {
        commit((d) => {
          core.rememberUnit(d, value.unit);
          addCategory(d);
          core.updateActivity(core.findActivity(d, id), value);
        });
      } else {
        commit((d) => {
          core.rememberUnit(d, value.unit);
          addCategory(d);
          core.createActivity(d, value);
        });
        location.hash = '#/';
        toast('Activity added. Tap “Log Attempt” to record your first result.');
      }
      return null;
    },
  });

  const form = dlg.querySelector('form');
  form.querySelector('select[name=unit]').addEventListener('change', () => applyUnitHints(form));
  applyUnitHints(form);

  // For a new activity, suggest the usual direction for the unit (time is lower, weight and distance are higher).
  if (!existing) {
    const unitSel = dlg.querySelector('select[name=unit]');
    const dirSel = dlg.querySelector('select[name=direction]');
    let touched = false;
    dirSel.addEventListener('change', () => {
      touched = true;
    });
    unitSel.addEventListener('change', () => {
      if (touched || unitSel.value === '__custom__' || !unitSel.value) return;
      // Minutes and hours are almost always races. Seconds could be a sprint or a hold, so that one is left to you.
      const u = core.normalizeUnit(unitSel.value);
      if (u === 'sec') return;
      dirSel.value = core.isTimeUnit(u) ? 'lower' : 'higher';
    });
  }
}

function openOldBestDialog(id) {
  const a = core.findActivity(state.data, id);
  if (!a) return;
  let askedDirection = false;
  const has = Boolean(a.startBest);
  const year = core.currentYear();
  openDialog(
    has ? `Edit Personal Best · ${a.name}` : `Add Personal Best · ${a.name}`,
    [
      {
        name: 'unit',
        type: 'combo',
        label: 'Unit',
        value: core.normalizeUnit(a.unit),
        options: [['', 'No Unit'], ...core.unitOptions(state.data)],
        customLabel: 'Add Custom Unit…',
        customFieldLabel: 'Custom Unit',
        placeholder: 'rounds, laps, watts…',
        hint: 'Applies to this whole Best. Choose Minutes to type times like 28:02.',
      },
      {
        name: 'value',
        type: 'value',
        unit: a.unit,
        label: 'Personal Best',
        required: true,
        value: core.inputText(a.startBest?.value, a.unit),
        hint: 'The record you are trying to beat.',
      },
      { name: 'date', type: 'date', label: 'When You Set It', required: true, value: a.startBest?.date ?? core.todayISO() },
    ],
    {
      message: a.noOldBest
        ? `You chose no Personal Best for now. It will be set from your best when ${year} ends. You can add one here any time.`
        : `Attempts you log from 11/15/2026 on count toward beating it. No Personal Best yet? Choose “No Personal Best” and it will be set from your best when ${year} ends.`,
      submitLabel: 'Save Personal Best',
      secondary: has
        ? {
            label: 'Remove',
            onClick: () => {
              commit((d) => {
                const act = core.findActivity(d, id);
                act.beaten = false;
                core.updateActivity(act, { startBest: null, noOldBest: false });
              });
              toast('Personal Best removed.');
            },
          }
        : {
            label: a.noOldBest ? 'Keep No Personal Best' : 'No Personal Best',
            danger: false,
            onClick: () => {
              commit((d) => core.updateActivity(core.findActivity(d, id), { noOldBest: true, neverDone: false }));
              toast(`No Personal Best for now. It will be set from your best when ${year} ends.`);
            },
          },
      onSubmit: (raw) => {
        const unit = core.normalizeUnit(comboValue(raw, 'unit'));
        const p = core.parseValue(raw.value, unit);
        if (p.error) return p.error;
        if (p.value === null) return 'Enter your Personal Best.';
        if (!core.isISODate(raw.date)) return 'Pick a valid date.';
        const save = (direction) => {
          commit((d) => {
            core.rememberUnit(d, unit);
            const act = core.findActivity(d, id);
            act.beaten = false;
            core.updateActivity(act, { unit, startBest: { value: p.value, date: raw.date }, noOldBest: false, neverDone: false, ...(direction ? { direction } : {}) });
          });
          toast('Personal Best saved 🏆');
        };
        // A record that every logged attempt "beats" only because of the direction (a plank set to lower is better)
        // is almost always a wrong direction, so ask before saving it that way (V41).
        const cur = core.findActivity(state.data, id);
        if (!askedDirection && cur && core.looksWrongDirection(cur, p.value)) {
          const want = cur.direction === 'lower' ? 'higher' : 'lower';
          confirmPop({
            title: `Is ${want === 'higher' ? 'Higher or Longer' : 'Lower or Shorter'} Better?`,
            message: `${core.formatValue(p.value, unit)} is ${want === 'higher' ? 'bigger' : 'smaller'} than everything you have logged, but ${cur.name} counts ${cur.direction === 'lower' ? 'lower or shorter' : 'higher or longer'} as better, so your attempts would count as beating it.`,
            okLabel: `Switch to ${want === 'higher' ? 'Higher or Longer' : 'Lower or Shorter'}`,
            onOk: () => {
              save(want);
              closeDialog();
            },
          });
          askedDirection = true; // tapping Save again keeps the direction as it is
          return `Check the direction: ${cur.name} treats ${cur.direction === 'lower' ? 'lower' : 'higher'} as better. Tap Save again to keep it that way.`;
        }
        save(null);
        return null;
      },
    },
  );
  const form = dlg.querySelector('form');
  form.querySelector('select[name=unit]').addEventListener('change', () => applyUnitHints(form));
  applyUnitHints(form);
}

// A goal for one year. year = this year (the goal the Bests page shows), a later year (planned ahead), or null to
// choose a later year in the form.
// Tapping the 🏆 explains what it means and shows the details of that Personal Best.
function showTrophy(id) {
  const a = core.findActivity(state.data, id);
  if (!a) return;
  const st = core.standing(a, core.todayISO());
  const pb = st.personalBest;
  if (!hasTrophy(st) || !pb) return;
  const t = pb.source === 'attempt' ? core.findAttempt(a, pb.attemptId) : null;
  const prev = t ? core.previousBest(a, t.id) : null;
  const rows = [['Exercise', esc(a.name)], ['Personal Best', fmtValueHTML(pb.value, a.unit)], ['Set on', esc(fmtDate(pb.date))]];
  if (prev !== null) rows.push(['Previous best', fmtValueHTML(prev, a.unit)]);
  if (t?.tags?.length) rows.push(['Tags', esc(t.tags.join(', '))]);
  if (t?.notes) rows.push(['Notes', esc(t.notes)]);
  if (t?.strava) rows.push(['Strava', `<a href="#/run/${t.strava.id}">View run</a>`]);
  const why = st.record === 'beaten' ? 'You beat the Personal Best you set out to beat.' : `Your best ${a.name} result is a new all-time record, set in ${st.year}.`;
  const pop = $('#confirm');
  pop.innerHTML = `<div class="confirm-box trophy-pop">
    <h2>🏆 Personal Best</h2>
    <p class="sub">${esc(why)}</p>
    <dl class="trophy-details">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
    <div class="confirm-actions"><button type="button" class="btn primary" data-confirm-no>Done</button></div>
  </div>`;
  pop.onclick = (e) => {
    if (e.target === pop || e.target.closest('[data-confirm-no]') || e.target.closest('a')) pop.close();
  };
  if (!pop.open) pop.showModal();
}

// Tapping the 🎯 shows how the goal was reached.
function showGoalInfo(id) {
  const a = core.findActivity(state.data, id);
  if (!a) return;
  const st = core.standing(a, core.todayISO());
  const t = core.goalReachedAttempt(a);
  if (!st.goal?.reached || !t) return;
  const rows = [['Exercise', esc(a.name)], [`${st.year} Goal`, fmtValueHTML(a.target, a.unit)], ['Reached With', fmtValueHTML(t.result, a.unit)], ['Reached On', esc(fmtDate(t.date))]];
  if (a.goalDate) rows.push(['Goal Date', esc(fmtDate(a.goalDate))]);
  if (st.yearBest) rows.push([`${st.year} Best`, fmtValueHTML(st.yearBest.value, a.unit)]);
  if (t.tags?.length) rows.push(['Tags', esc(t.tags.join(', '))]);
  if (t.notes) rows.push(['Notes', esc(t.notes)]);
  const pop = $('#confirm');
  pop.innerHTML = `<div class="confirm-box trophy-pop">
    <h2>🎯 Goal Reached</h2>
    <p class="sub">${esc(`You hit your ${st.year} goal on ${a.name}.`)}</p>
    <dl class="trophy-details">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
    <div class="confirm-actions"><button type="button" class="btn primary" data-confirm-no>Done</button></div>
  </div>`;
  pop.onclick = (e) => {
    if (e.target === pop || e.target.closest('[data-confirm-no]')) pop.close();
  };
  if (!pop.open) pop.showModal();
}

function openGoalDialog(id, year = core.currentYear()) {
  const a = core.findActivity(state.data, id);
  if (!a) return;
  const now = core.currentYear();
  const pick = year === null;
  const y = pick ? now + 1 : year;
  const planned = pick || y > now;
  const planYears = Array.from({ length: 10 }, (_, i) => now + 1 + i).filter((n) => !core.futureGoalFor(a, n));
  const existing = pick ? null : planned ? core.futureGoalFor(a, y) : a.target != null ? { target: a.target, goalDate: a.goalDate } : null;
  const hasGoal = Boolean(existing);
  const best = core.currentBest(a);
  const last = !planned ? (a.goalHistory ?? [])[0] ?? null : null;
  openDialog(
    pick ? `Plan a Goal · ${a.name}` : hasGoal ? `Edit ${y} Goal · ${a.name}` : `Set a ${y} Goal · ${a.name}`,
    [
      ...(pick ? [{ name: 'year', type: 'select', label: 'Which Year?', value: String(planYears[0] ?? now + 1), options: planYears.map((n) => [String(n), String(n)]) }] : []),
      {
        name: 'target',
        type: 'value',
        unit: a.unit,
        label: pick ? `Target${a.unit ? ` (${a.unit})` : ''}` : `${y} Target${a.unit ? ` (${a.unit})` : ''}`,
        required: true,
        value: existing ? core.inputText(existing.target, a.unit) : '',
        hint: `${a.direction === 'lower' ? 'Lower' : 'Higher'} is better.${best ? ` Your best so far is ${fmtValue(best.value, a.unit)}.` : ''}`,
      },
      ...(last && !hasGoal ? [{ type: 'action', id: 'copylast', label: `↺ Use ${last.year}’s target (${fmtValue(last.target, a.unit)})` }] : []),
      pick
        ? { name: 'goalDate', type: 'date', label: 'Goal Date', value: '', hint: 'Optional deadline, in the year you chose.', minYear: now + 1, maxYear: now + 10, defaultYear: planYears[0] ?? now + 1 }
        : { name: 'goalDate', type: 'date', label: 'Goal Date', value: existing?.goalDate ?? '', hint: `Optional deadline, in ${y}.`, minYear: y, maxYear: y, defaultYear: y },
      ...(planned
        ? []
        : [
            {
              name: 'milestones',
              type: 'textarea',
              label: 'Milestones (Optional)',
              rows: 3,
              value: (a.milestones ?? []).map((m) => core.inputText(m, a.unit)).join('\n'),
            },
            { type: 'action', id: 'suggest', label: '✨ Suggest Milestones' },
          ]),
    ],
    {
      message: planned
        ? `A planned goal starts counting on January 1 of its year. Until then it stays out of the way: the Bests page only shows ${now}’s goal.`
        : `This is your goal for ${y}, measured against your ${y} Best. Beating your Personal Best is a separate goal that is tracked automatically. Goals do not change your attempts or records.`,
      submitLabel: 'Save Goal',
      secondary: hasGoal
        ? {
            label: 'Remove Goal',
            onClick: () => {
              if (planned) commit((d) => core.removeFutureGoal(core.findActivity(d, id), y));
              else commit((d) => core.updateActivity(core.findActivity(d, id), { target: null, goalYear: null, goalDate: null, milestones: [] }));
              toast(`${y} goal removed.`);
            },
          }
        : null,
      onSubmit: (raw) => {
        const parsed = core.parseGoalInput({ target: raw.target, goalDate: raw.goalDate, year: pick ? raw.year : y }, a.unit);
        if (parsed.error) return parsed.error;
        const g = parsed.value;
        if (pick && core.futureGoalFor(a, g.year)) return `You already have a ${g.year} goal. Edit it from the list.`;
        if (g.year > now) {
          commit((d) => core.setFutureGoal(core.findActivity(d, id), g));
          toast(`${g.year} goal saved 🎯`);
          return null;
        }
        const ms = core.parseMilestones(raw.milestones, a.unit);
        if (ms.error) return ms.error;
        commit((d) =>
          core.updateActivity(core.findActivity(d, id), {
            trackOnly: false,
            target: g.target,
            goalYear: now,
            goalDate: g.goalDate,
            milestones: core.sortMilestones(a, ms.value),
          }),
        );
        toast('Goal saved 🎯');
        return null;
      },
    },
  );

  const form = dlg.querySelector('form');
  form.querySelector('[data-field-action=copylast]')?.addEventListener('click', () => {
    const input = form.querySelector('[name=target]');
    input.value = core.inputText(last.target, a.unit);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const yearSel = form.querySelector('select[name=year]');
  yearSel?.addEventListener('change', () => {
    const box = form.querySelector('[data-datepick]');
    box.dataset.defaultYear = yearSel.value;
    const yEl = box.querySelector('[data-dp=y]');
    if (box.querySelector('input[type=hidden]').value) {
      yEl.value = yearSel.value;
      yEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  form.querySelector('[data-field-action=suggest]')?.addEventListener('click', () => {
    const t = core.parseValue(form.querySelector('[name=target]').value, a.unit);
    const target = t.value ?? a.target;
    const list = core.suggestMilestones({ ...a, target, milestones: [] });
    if (!list.length) {
      toast('Enter a target that is ahead of your best first.');
      return;
    }
    form.querySelector('[name=milestones]').value = list.map((m) => core.inputText(m, a.unit)).join('\n');
    form.querySelector('[name=milestones]').dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function openAttemptDialog(activityId, attemptId = null, { past = false } = {}) {
  const a = core.findActivity(state.data, activityId);
  if (!a) return;
  const t = attemptId ? core.findAttempt(a, attemptId) : null;
  openDialog(
    t ? 'Edit Attempt' : past ? `Add ${core.currentYear()} Best · ${a.name}` : `Log Attempt · ${a.name}`,
    [
      {
        name: 'result',
        type: 'value',
        unit: a.unit,
        label: `Result${a.unit ? ` (${a.unit})` : ''}`,
        required: true,
        value: core.inputText(t?.result, a.unit),
      },
      { name: 'date', type: 'date', label: 'Date', required: true, value: t?.date ?? core.todayISO(), today: !t },
      { name: 'notes', type: 'textarea', label: 'Notes', value: t?.notes ?? '' },
      { type: 'tags', value: t?.tags ?? [] },
    ],
    {
      draft: { kind: 'attempt', activityId, attemptId, past },
      message: past ? `Already did this earlier in ${core.currentYear()}? Enter the result and the date you did it. It counts toward your ${core.currentYear()} Best.` : undefined,
      submitLabel: t ? 'Save' : past ? 'Save' : 'Log Attempt',
      secondary: t ? { label: 'Delete', onClick: () => deleteAttempt(activityId, attemptId) } : null,
      onSubmit: (raw, form) => {
        const { error, value } = core.parseAttemptInput({ ...raw, tags: readTags(form) }, a.unit);
        if (error) return error;
        const result = commit((d) => {
          core.rememberTags(d, value.tags);
          const act = core.findActivity(d, activityId);
          if (t) {
            core.updateAttempt(act, attemptId, value);
            running.pinAttempt(core.findAttempt(act, attemptId));
            return null;
          }
          return core.addAttempt(act, value);
        });
        if (result) afterAttempt(a, result);
        return null;
      },
    },
  );
}

function openExerciseDialog(id = null, { thenLog = false } = {}) {
  const existing = id ? core.findExercise(state.data, id) : null;
  openDialog(
    existing ? 'Edit Exercise' : 'New Exercise',
    [
      { name: 'name', label: 'Name', required: true, value: existing?.name ?? '', placeholder: 'Incline Smith Bench', autocapitalize: 'words' },
      {
        name: 'category',
        type: 'combo',
        label: 'Category',
        value: existing?.category ?? '',
        options: [['', 'No Category'], ...state.data.categories.map((c) => [c, c])],
        customLabel: 'Add New Category…',
        customFieldLabel: 'New Category',
        placeholder: 'Core, Mobility, Shoulders…',
      },
      {
        name: 'unit',
        type: 'select',
        label: 'Weight Unit',
        value: existing?.unit ?? 'lb',
        options: [
          ['lb', 'Pounds (lb)'],
          ['kg', 'Kilograms (kg)'],
        ],
      },
      { name: 'assisted', type: 'checkbox', label: 'Assisted: less weight is better (like assisted pull-ups)', value: existing?.assisted ?? false },
      {
        name: 'weightTip',
        type: 'select',
        label: 'How Is the Weight Loaded?',
        value: existing ? core.weightTipKind(existing) : 'plates',
        options: core.WEIGHT_TYPES.map((t) => [t.value, t.label]),
        hint: ' ',
        hintClass: 'tip-hint',
      },
      {
        name: 'linkedActivityId',
        type: 'select',
        label: 'Link To A Best (Optional)',
        value: existing?.linkedActivityId ?? '',
        options: [['', 'Not Linked'], ...state.data.activities.filter((a) => !a.archived).map((a) => [a.id, `${a.name} (${a.unit || 'no unit'})`])],
        hint: 'Lets a heavy set also count as an attempt on that Best. Its unit should be lb or kg.',
      },
      { name: 'notes', type: 'textarea', label: 'Details (Optional)', value: existing?.notes ?? '' },
    ],
    {
      submitLabel: existing ? 'Save Changes' : 'Add Exercise',
      onSubmit: (raw) => {
        // New exercises start each word with a capital ("flat db bench" → "Flat Db Bench"). Edits keep the name as typed.
        const name = existing ? raw.name : core.capitalizeWords(raw.name);
        const { error, value } = core.parseExerciseInput({ ...raw, name, category: comboValue(raw, 'category') });
        if (error) return error;
        const addCategory = (d) => {
          const known = d.categories.find((c) => c.toLowerCase() === value.category.toLowerCase());
          if (known) value.category = known;
          else if (value.category) d.categories.push(value.category);
        };
        if (existing) {
          commit((d) => {
            addCategory(d);
            core.updateExercise(core.findExercise(d, id), value);
          });
        } else {
          const created = commit((d) => {
            addCategory(d);
            return core.createExercise(d, value);
          });
          location.hash = '#/exercises';
          if (thenLog) {
            // From ＋ Log: go straight on to logging the new exercise's sets.
            setTimeout(() => openSessionDialog(created.id), 0);
            toast(`Added “${created.name}”`);
          } else toast(`Added “${created.name}”. Tap “Log Session” to record your sets.`);
        }
        return null;
      },
    },
  );
  // The loading type explains what number to log. While a new exercise is being named the choice follows the name
  // (a dumbbell name suggests two dumbbells, "goblet" or "one-arm" suggests one) until the user picks one themselves.
  const form = dlg.querySelector('form');
  const typeSel = form.querySelector('select[name=weightTip]');
  const tipHint = form.querySelector('.tip-hint');
  let picked = Boolean(existing);
  const showHint = () => {
    tipHint.textContent = core.WEIGHT_TYPES.find((t) => t.value === typeSel.value)?.log ?? '';
  };
  typeSel.addEventListener('change', () => {
    picked = true;
    showHint();
  });
  form.querySelector('input[name=name]').addEventListener('input', (e) => {
    if (picked) return;
    typeSel.value = core.weightTipKind({ name: e.target.value });
    showHint();
  });
  showHint();
}

function openCategoriesDialog(scope = 'e') {
  const bests = scope === 'b';
  const key = bests ? 'bestCategories' : 'categories';
  const cats = state.data[key];
  openDialog(
    'Manage Categories',
    [
      ...cats.map((c, i) => ({ name: `cat_${i}`, label: i === 0 ? 'Rename or Clear to Remove' : '', value: c })),
      { name: 'cat_new', label: 'Add a Category', value: '', placeholder: 'Shoulders, Mobility…' },
    ],
    {
      message: `${bests ? 'Bests' : 'Exercises'} in a removed category are kept and move to “Other”.`,
      submitLabel: 'Save Categories',
      onSubmit: (raw) => {
        const renames = new Map();
        const next = [];
        cats.forEach((old, i) => {
          const name = String(raw[`cat_${i}`] ?? '').trim();
          if (name && !next.some((c) => c.toLowerCase() === name.toLowerCase())) {
            next.push(name);
            renames.set(old, name);
          } else if (name) {
            renames.set(old, next.find((c) => c.toLowerCase() === name.toLowerCase()));
          } else renames.set(old, '');
        });
        const added = String(raw.cat_new ?? '').trim();
        if (added && !next.some((c) => c.toLowerCase() === added.toLowerCase())) next.push(added);
        commit((d) => {
          d[key] = next;
          for (const e of bests ? d.activities : d.exercises) if (e.category) e.category = renames.get(e.category) ?? e.category;
        });
        return null;
      },
    },
  );
}

function openSessionDialog(exerciseId, sessionId = null) {
  const e = core.findExercise(state.data, exerciseId);
  if (!e) return;
  const existing = sessionId ? e.sessions.find((s) => s.id === sessionId) : null;
  // A new session always starts blank (V41). Only editing an existing session shows its sets.
  // Sets that match the set above start empty, so they follow it when it changes.
  const sets = existing
    ? existing.sets.map((s, i) => ({
        ...s,
        weight: i > 0 && s.weight === existing.sets[i - 1].weight ? 0 : s.weight,
        reps: i > 0 && s.reps === existing.sets[i - 1].reps ? '' : s.reps,
      }))
    : [{}, {}, {}];
  const linked = !existing && e.linkedActivityId ? core.findActivity(state.data, e.linkedActivityId) : null;
  const canLink = linked && !e.assisted && !linked.archived && core.normalizeUnit(linked.unit) === e.unit;
  openDialog(
    existing ? `Edit Session · ${e.name}` : `Log Session · ${e.name}`,
    [
      { name: 'date', type: 'date', label: 'Date', required: true, value: existing?.date ?? core.todayISO(), today: !existing },
      { type: 'sets', value: sets, unit: e.unit, assisted: Boolean(e.assisted), bw: isBW(e), tip: core.weightTipKind(e), tipNote: e.assisted ? '' : isBW(e) ? 'Leave the weight empty for just your body. Any weight you add (a vest, ankle weights) counts as better than none.' : core.WEIGHT_TYPES.find((t) => t.value === core.weightTipKind(e))?.log ?? '' },
      { name: 'notes', type: 'textarea', label: 'Notes', value: existing?.notes ?? '', rows: 2 },
      { type: 'tags', value: existing?.tags ?? [] },
      ...(canLink ? [{ name: 'alsoBest', type: 'checkbox', label: `Also log my heaviest set as an attempt for ${linked.name}`, value: true }] : []),
    ],
    {
      draft: { kind: 'session', exerciseId, sessionId },
      submitLabel: existing ? 'Save' : 'Log Session',
      secondary: existing ? { label: 'Delete', onClick: () => deleteSession(exerciseId, sessionId) } : null,
      onSubmit: (raw, form) => {
        const rows = [...form.querySelectorAll('[data-sets-list] .set-row')].map((row) => ({
          weight: row.querySelector('[name=weight]').value,
          reps: row.querySelector('[name=reps]').value,
        }));
        // An empty weight on set 2 and up means "same as the set above" (so changing set 2 carries to set 3).
        // Reps work the same way.
        rows.forEach((r, i) => {
          if (i > 0 && String(r.weight).trim() === '') r.weight = rows[i - 1].weight;
          if (i > 0 && String(r.reps).trim() === '') r.reps = rows[i - 1].reps;
        });
        const { error, value } = core.parseSessionInput({ date: raw.date, notes: raw.notes, sets: rows, tags: readTags(form) });
        if (error) return error;
        const outcome = commit((d) => {
          core.rememberTags(d, value.tags);
          const ex = core.findExercise(d, exerciseId);
          if (existing) {
            core.updateSession(ex, sessionId, value);
            return null;
          }
          return core.addSession(ex, value);
        });
        if (!existing && canLink && form.querySelector('[name=alsoBest]')?.checked) {
          const top = core.sessionStats(value).topWeight;
          if (top > 0) {
            const res = commit((d) => core.addAttempt(core.findActivity(d, linked.id), { date: value.date, result: top, notes: `From ${e.name}`, tags: value.tags }));
            afterAttempt(linked, res);
            return null;
          }
        }
        if (!existing) {
          const change = core.sessionChange(core.findExercise(state.data, exerciseId));
          if (outcome?.record) celebrate(`🔥 New best top set on ${e.name}!${change ? `  ${change.text}` : ''}`);
          else toast(change?.dir === 'up' ? `Session logged ✓  ${change.text}` : 'Session logged ✓');
        }
        return null;
      },
    },
  );
}

function openSettings() {
  const c = state.config ?? {};
  openDialog(
    'Sync Settings',
    [
      { name: 'owner', label: 'GitHub Username or Organization', required: true, value: c.owner ?? '', placeholder: 'your-username' },
      { name: 'repo', label: 'Private Repository Name', required: true, value: c.repo ?? '', placeholder: 'personal-bests-data' },
      { name: 'path', label: 'Data File Path', value: c.path ?? DEFAULT_PATH },
      { name: 'branch', label: 'Branch', value: c.branch ?? 'main' },
      {
        name: 'token',
        type: 'password',
        label: 'Access Token',
        value: '',
        placeholder: c.token ? 'Saved on this device. Leave blank to keep it.' : 'github_pat_…',
        hint: 'A fine-grained token with Contents read and write access to this repository. It is stored only in this browser.',
      },
    ],
    {
      submitLabel: 'Save and Sync',
      secondary: isConfigured() ? { label: 'Sign Out of This Device', onClick: signOut } : null,
      onSubmit: async (raw) => {
        const cfg = {
          owner: String(raw.owner ?? '').trim(),
          repo: String(raw.repo ?? '').trim(),
          path: String(raw.path || DEFAULT_PATH).trim().replace(/^\/+/, ''),
          branch: String(raw.branch || 'main').trim(),
          token: String(raw.token ?? '').trim() || c.token || '',
        };
        if (!cfg.owner || !cfg.repo) return 'Enter the owner and repository name.';
        if (!cfg.token) return 'Enter an access token.';
        try {
          await gh.checkRepo(cfg);
        } catch (err) {
          return err.message;
        }
        if (state.config && (state.config.owner !== cfg.owner || state.config.repo !== cfg.repo || state.config.path !== cfg.path)) {
          state.sha = null;
        }
        state.config = cfg;
        writeJSON(CONFIG_KEY, cfg);
        await pull();
        render(); // the connection changed, so refresh the dashboard notice
        return state.status === 'error' ? state.message : null;
      },
    },
  );
}

function signOut() {
  state.config = null;
  localStorage.removeItem(CONFIG_KEY);
  state.sha = null;
  setStatus('local');
  render();
  toast('Signed out. Your data stays on this device.');
}

// ---------- actions ----------

function deleteActivity(id) {
  const removed = commit((d) => core.removeById(d.activities, id));
  if (!removed) return;
  location.hash = '#/';
  toast(`Deleted “${removed.item.name}”`, {
    action: 'Undo',
    onAction: () => commit((d) => core.insertAt(d.activities, removed.item, removed.index)),
  });
}

function deleteAttempt(activityId, attemptId) {
  const removed = commit((d) => {
    const act = core.findActivity(d, activityId);
    running.dismissAttempt(act, core.findAttempt(act, attemptId)); // a deleted Strava attempt doesn't come back on its own
    return core.removeById(act.attempts, attemptId);
  });
  if (!removed) return;
  toast('Attempt deleted', {
    action: 'Undo',
    onAction: () =>
      commit((d) => {
        const act = core.findActivity(d, activityId);
        running.undismissAttempt(act, removed.item);
        core.insertAt(act.attempts, removed.item, removed.index);
      }),
  });
}

function deleteExercise(id) {
  const removed = commit((d) => core.removeById(d.exercises, id));
  if (!removed) return;
  location.hash = '#/exercises';
  toast(`Deleted “${removed.item.name}”`, {
    action: 'Undo',
    onAction: () => commit((d) => core.insertAt(d.exercises, removed.item, removed.index)),
  });
}

function deleteSession(exerciseId, sessionId) {
  const removed = commit((d) => core.removeById(core.findExercise(d, exerciseId).sessions, sessionId));
  if (!removed) return;
  toast('Session deleted', {
    action: 'Undo',
    onAction: () => commit((d) => core.insertAt(core.findExercise(d, exerciseId).sessions, removed.item, removed.index)),
  });
}

function flipDirection(id) {
  const a = core.findActivity(state.data, id);
  if (!a) return;
  commit((d) => {
    const act = core.findActivity(d, id);
    act.direction = act.direction === 'lower' ? 'higher' : 'lower';
    act.beaten = false;
    act.reachedGoal = false;
    core.refreshFlags(act);
  });
  toast(`Now ${core.findActivity(state.data, id).direction === 'lower' ? 'lower' : 'higher'} is better.`);
}

async function copyIdea(id) {
  const idea = state.data.ideas.find((i) => i.id === id);
  if (!idea) return;
  if (await copyText(idea.text)) {
    toast('Idea copied');
  } else {
    openDialog('Copy This Manually', [{ name: 'copy', type: 'textarea', label: 'Select All and Copy', value: idea.text, readonly: true, rows: 6 }], { submitLabel: 'Done', onSubmit: () => null });
  }
}

function deleteIdea(id) {
  const removed = commit((d) => core.removeById(d.ideas, id));
  if (!removed) return;
  toast('Idea deleted', {
    action: 'Undo',
    onAction: () => commit((d) => core.insertAt(d.ideas, removed.item, removed.index)),
  });
}

// A small centered "are you sure" pop-up, for quick yes/no questions that don't need a full-page form.
function confirmPop({ title, message = '', okLabel = 'OK', danger = false, onOk }) {
  const pop = $('#confirm');
  pop.innerHTML = `<div class="confirm-box">
    <h2>${esc(title)}</h2>
    ${message ? `<p class="sub">${esc(message)}</p>` : ''}
    <div class="confirm-actions">
      <button type="button" class="btn" data-confirm-no>Cancel</button>
      <button type="button" class="btn ${danger ? 'danger-solid' : 'primary'}" data-confirm-yes>${esc(okLabel)}</button>
    </div>
  </div>`;
  const close = () => pop.close();
  pop.onclick = (e) => {
    if (e.target === pop || e.target.closest('[data-confirm-no]')) close();
    else if (e.target.closest('[data-confirm-yes]')) {
      close();
      onOk();
    }
  };
  if (!pop.open) pop.showModal();
  pop.querySelector('[data-confirm-no]').focus();
}

function confirmDeleteAllIdeas() {
  const count = state.data.ideas.length;
  if (!count) return;
  confirmPop({
    title: 'Delete All Ideas?',
    message: `This removes all ${count} idea${count === 1 ? '' : 's'}. You can undo right after.`,
    okLabel: 'Delete All',
    danger: true,
    onOk: () => {
      const removed = [...state.data.ideas];
      commit((d) => {
        d.ideas = [];
      });
      toast(`Deleted ${removed.length} idea${removed.length === 1 ? '' : 's'}`, {
        action: 'Undo',
        onAction: () =>
          commit((d) => {
            d.ideas.push(...removed);
          }),
      });
    },
  });
}

async function copyIdeas() {
  const ideas = state.data.ideas;
  if (!ideas.length) {
    toast('No ideas to copy yet.');
    return;
  }
  const text = core.formatIdeasForClaude(ideas, core.todayISO());
  if (await copyText(text)) {
    toast(`Copied ${ideas.length} idea${ideas.length === 1 ? '' : 's'}`);
  } else {
    openDialog(
      'Copy These Manually',
      [{ name: 'copy', type: 'textarea', label: 'Select All and Copy', value: text, readonly: true, rows: 12 }],
      { submitLabel: 'Done', onSubmit: () => null },
    );
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* fall through to the older method */
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

// ---------- update pop-up ----------

function showWhatsNew(current, previous) {
  whatsNewEl.innerHTML = `
    <div class="wn">
      <div class="wn-flame" aria-hidden="true">🔥</div>
      <p class="wn-kicker">${previous ? `Updated from ${esc(previous)}` : 'Update complete'}</p>
      <h2>You’re on ${esc(current.number)}</h2>
      <p class="wn-title">${esc(current.title)}</p>
      <p class="sub">${fmtDate(current.date)}</p>
      <ul class="wn-list">${current.changes.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
      <div class="dlg-actions">
        <a class="link" href="#/versions" data-wn-history>See Version History</a>
        <span class="grow"></span>
        <button class="btn primary" type="button" data-wn-close>Got It</button>
      </div>
    </div>`;
  if (!whatsNewEl.open) whatsNewEl.showModal();
  whatsNewEl.scrollTop = 0;
  whatsNewEl.querySelector('[data-wn-close]')?.focus({ preventScroll: true });
}

// Shows once per version on each device. A brand-new install just records the version quietly.
function checkWhatsNew() {
  const current = VERSIONS[0];
  let seen = null;
  try {
    seen = localStorage.getItem(SEEN_KEY);
  } catch {
    /* storage unavailable */
  }
  if (seen === current.number) return;
  try {
    localStorage.setItem(SEEN_KEY, current.number);
  } catch {
    /* storage unavailable */
  }
  const existingUser = Boolean(cache || state.config);
  if (seen || existingUser) showWhatsNew(current, seen);
}

weeklyEl.addEventListener('click', (e) => {
  if (e.target === weeklyEl || e.target.closest('[data-wk-close]')) weeklyEl.close();
});
// 📊 opens the Stats page (V42). The weekly summary still pops up by itself on Mondays.
$('#weekly-btn').addEventListener('click', () => {
  state.statsEdit = false;
  location.hash = '#/stats';
});

whatsNewEl.addEventListener('click', (e) => {
  if (e.target === whatsNewEl || e.target.closest('[data-wn-close]') || e.target.closest('[data-wn-history]')) whatsNewEl.close();
});

// ---------- celebration ----------

function celebrate(message) {
  toast(message);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const layer = document.createElement('div');
  layer.className = 'confetti';
  layer.setAttribute('aria-hidden', 'true');
  const colors = ['#f0985a', '#e8704a', '#d9b25f', '#7fc4c0', '#efe6dc'];
  for (let i = 0; i < 48; i++) {
    const p = document.createElement('i');
    p.style.left = `${Math.random() * 100}%`;
    p.style.background = colors[i % colors.length];
    p.style.animationDelay = `${Math.random() * 0.35}s`;
    p.style.animationDuration = `${1.4 + Math.random() * 1.2}s`;
    p.style.setProperty('--dx', `${Math.random() * 160 - 80}px`);
    p.style.setProperty('--rot', `${Math.random() * 720 - 360}deg`);
    layer.append(p);
  }
  document.body.append(layer);
  setTimeout(() => layer.remove(), 3000);
}

// What to say (and whether to celebrate) after an attempt is logged.
function afterAttempt(activity, result) {
  const ev = result.events;
  if (ev.target) celebrate(`🎯 ${core.goalYear(activity)} goal reached on ${activity.name}!`);
  else if (ev.firstEver) celebrate(`🏆 First time on ${activity.name}! That’s your Personal Best.`);
  else if (ev.beatOld) celebrate(`🏆 You beat your Personal Best on ${activity.name}!`);
  else if (ev.milestone !== null) celebrate(`⭐ Milestone reached: ${fmtValue(ev.milestone, activity.unit)}`);
  else if (ev.personalBest) celebrate(`🔥 New Personal Best on ${activity.name}!`);
  else if (ev.yearBest) celebrate(`🔥 New ${core.yearOf(result.attempt.date)} Best on ${activity.name}!`);
  else toast('Attempt logged ✓');
  setTimeout(() => celebrateYear(false), 700);
}

// The 2027 goal: a lifetime Personal Best on every Best, all in one year. When the last one lands, the whole page
// turns gold and confetti flies. It plays once a year on a device (tap the gold banner to see it again).
function celebrateYear(force) {
  const sum = core.yearSummary(state.data, core.todayISO());
  if (!(sum.total > 0 && sum.records === sum.total)) return;
  try {
    if (!force) {
      if (localStorage.getItem('pbt.goldYear') === String(sum.year)) return;
      localStorage.setItem('pbt.goldYear', String(sum.year));
    }
  } catch {
    // storage unavailable: still celebrate
  }
  toast(`🏆 Every Best is a lifetime Personal Best in ${sum.year}! You did it!`);
  goldConfetti();
}

function goldConfetti() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const cv = document.createElement('canvas');
  cv.className = 'gold-confetti';
  cv.setAttribute('aria-hidden', 'true');
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const w = innerWidth;
  const h = innerHeight;
  cv.width = w * dpr;
  cv.height = h * dpr;
  document.body.append(cv);
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  const colors = ['#ffd54a', '#f5b301', '#fff0a8', '#ffb300', '#ffffff', '#ff9e1b'];
  const bits = [];
  const add = (x, y, vx, vy) =>
    bits.push({ x, y, vx, vy, w: 6 + Math.random() * 7, h: 9 + Math.random() * 8, r: Math.random() * 6, vr: Math.random() * 0.4 - 0.2, c: colors[(Math.random() * colors.length) | 0], t: 0, star: Math.random() < 0.18 });
  // Two cannons from the bottom corners, then a long shower from the top.
  for (let i = 0; i < 110; i++) {
    const a = (Math.random() * 0.5 + 0.2) * Math.PI;
    const sp = 11 + Math.random() * 10;
    add(0, h, Math.cos(a) * sp, -Math.sin(a) * sp);
    add(w, h, -Math.cos(a) * sp, -Math.sin(a) * sp);
  }
  for (let i = 0; i < 120; i++) add(Math.random() * w, -20 - Math.random() * h * 0.6, Math.random() * 2 - 1, 2 + Math.random() * 3);
  const start = performance.now();
  const frame = (now) => {
    const el = now - start;
    g.clearRect(0, 0, w, h);
    let alive = 0;
    for (const b of bits) {
      b.vy += 0.28;
      b.vx *= 0.992;
      b.x += b.vx;
      b.y += b.vy;
      b.r += b.vr;
      if (b.y > h + 30) continue;
      alive++;
      g.save();
      g.translate(b.x, b.y);
      g.rotate(b.r);
      g.globalAlpha = Math.max(0, Math.min(1, 1 - (el - 4500) / 1500));
      g.fillStyle = b.c;
      if (b.star) g.fillText('★', 0, 0);
      else g.fillRect(-b.w / 2, -b.h / 2, b.w, b.h * Math.abs(Math.cos(b.r * 2)) + 2);
      g.restore();
    }
    if (alive && el < 6000) requestAnimationFrame(frame);
    else cv.remove();
  };
  g.font = '16px sans-serif';
  requestAnimationFrame(frame);
}

// ---------- tags ----------

function tagsFieldHTML(selected = []) {
  const options = [...new Set([...state.data.tags, ...selected])];
  const chips = options
    .map((t) => `<label class="tag-chip"><input type="checkbox" name="tag" value="${esc(t)}" ${selected.includes(t) ? 'checked' : ''}><span>${esc(t)}</span></label>`)
    .join('');
  return `<div class="tags-field"><span class="field-label">Tags (Optional)</span><div class="tag-chips">${chips}</div><input type="text" name="tag_new" placeholder="Add Another Tag" autocomplete="off" maxlength="30"></div>`;
}

function readTags(form) {
  const picked = [...form.querySelectorAll('input[name=tag]:checked')].map((i) => i.value);
  const extra = String(form.querySelector('[name=tag_new]')?.value ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  return [...picked, ...extra];
}

const tagChipsHTML = (tags) => (tags?.length ? `<div class="tag-row">${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : '');

// ---------- toast ----------

let toastTimer = null;

function toast(message, { action, onAction } = {}) {
  const el = $('#toast');
  el.replaceChildren();
  const span = document.createElement('span');
  span.textContent = message;
  el.append(span);
  if (action) {
    const btn = document.createElement('button');
    btn.className = 'link';
    btn.textContent = action;
    btn.addEventListener('click', () => {
      el.hidden = true;
      clearTimeout(toastTimer);
      onAction();
    });
    el.append(btn);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 6000);
}

// ---------- events ----------

function onViewClick(e) {
  if (state.suppressClick) return;
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const { action, id, attempt, session, cat, mode, scope } = el.dataset;
  switch (action) {
    case 'open':
      location.hash = `#/activity/${id}`;
      break;
    case 'new-activity':
      openActivityDialog();
      break;
    case 'log':
      openAttemptDialog(id);
      break;
    case 'set-goal':
      openGoalDialog(id);
      break;
    case 'trophy':
      showTrophy(id);
      break;
    case 'goal-info':
      showGoalInfo(id);
      break;
    case 'stats-year':
      state.statsYear = Number(el.dataset.year);
      render();
      break;
    case 'day-goal':
      openDayGoalDialog(Number(el.dataset.year));
      break;
    case 'kpi-edit':
      state.statsEdit = !state.statsEdit;
      render();
      break;
    case 'kpi-hide':
      commit((d) => setKpis(d, shownKpis(d).filter((k) => k !== id)));
      break;
    case 'kpi-show':
      commit((d) => setKpis(d, [...shownKpis(d), id]));
      break;
    case 'kpi-info':
      if (KPI_INFO[id]) infoPop(KPI_INFO[id]);
      break;
    case 'kpi-reset':
      commit((d) => {
        delete d.statsKpis;
        delete d.statsStravaAdded;
      });
      break;
    case 'b-kpi':
      state.bKpi = state.bKpi === el.dataset.kpi ? '' : el.dataset.kpi;
      render();
      break;
    case 'b-cat':
      state.bCat = el.dataset.value;
      render();
      break;
    case 'celebrate':
      celebrateYear(true);
      break;
    case 'never-done':
      commit((d) => {
        const act = core.findActivity(d, id);
        act.neverDone = true;
        act.noOldBest = false;
      });
      toast('Marked as never done. Your first attempt will be your Personal Best 🆕');
      break;
    case 'never-done-off':
      commit((d) => {
        core.findActivity(d, id).neverDone = false;
      });
      break;
    case 'add-future-goal':
      openGoalDialog(id, null);
      break;
    case 'edit-future-goal':
      openGoalDialog(id, Number(el.dataset.year));
      break;
    case 'edit-oldbest':
      openOldBestDialog(id);
      break;
    case 'settings':
      openSettings();
      break;
    case 'edit-activity':
      openActivityDialog(id);
      break;
    case 'delete-activity':
      deleteActivity(id);
      break;
    case 'edit-attempt':
      openAttemptDialog(id, attempt);
      break;
    case 'delete-attempt':
      deleteAttempt(id, attempt);
      break;
    case 'archive-activity':
      commit((d) => {
        core.findActivity(d, id).archived = true;
      });
      location.hash = '#/';
      toast('Archived. Find it under Archived on the Bests page.');
      break;
    case 'unarchive-activity':
      commit((d) => {
        core.findActivity(d, id).archived = false;
      });
      toast('Restored ✓');
      break;
    case 'archive-exercise':
      commit((d) => {
        core.findExercise(d, id).archived = true;
      });
      location.hash = '#/exercises';
      toast('Archived. Find it under Archived on the Exercises page.');
      break;
    case 'unarchive-exercise':
      commit((d) => {
        core.findExercise(d, id).archived = false;
      });
      toast('Restored ✓');
      break;
    case 'toggle-archived':
      state.showArchived = !state.showArchived;
      render();
      break;
    case 'filter':
      state.exFilter = cat;
      render();
      break;
    case 'set-view':
      if (scope === 'bests') {
        state.bView = mode;
        writeJSON('pbt.bestsView', mode);
      } else {
        state.exView = mode;
        writeJSON(VIEW_KEY, mode);
      }
      render();
      break;
    case 'manage-categories':
      openCategoriesDialog(scope === 'b' ? 'b' : 'e');
      break;
    case 'flip-direction':
      flipDirection(id);
      break;
    case 'heat-day':
      showDay(el.dataset.date);
      break;
    case 'chart-range':
      state.chartRange = el.dataset.range === 'all' ? 'all' : 'year';
      render();
      break;
    case 'tag-filter':
      state.tagFilter = el.dataset.tag;
      render();
      break;
    case 'open-exercise':
      location.hash = `#/exercise/${id}`;
      break;
    case 'new-exercise':
      openExerciseDialog();
      break;
    case 'edit-exercise':
      openExerciseDialog(id);
      break;
    case 'delete-exercise':
      deleteExercise(id);
      break;
    case 'log-session':
      openSessionDialog(id);
      break;
    case 'quick-log':
      openQuickLog(parseRoute().name === 'exercises' ? 'session' : 'attempt');
      break;
    case 'edit-session':
      openSessionDialog(id, session);
      break;
    case 'delete-session':
      deleteSession(id, session);
      break;
    case 'delete-idea':
      deleteIdea(id);
      break;
    case 'copy-idea':
      copyIdea(id);
      break;
    case 'edit-idea': {
      state.ideaEdit = el.dataset.id || el.closest('[data-id]')?.dataset.id || null;
      render();
      const t = $('#idea-edit-text');
      if (t) { t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
      break;
    }
    case 'cancel-idea-edit':
      state.ideaEdit = null;
      render();
      break;
    case 'copy-ideas':
      copyIdeas();
      break;
    case 'delete-all-ideas':
      confirmDeleteAllIdeas();
      break;
    case 'b-status':
      state.bStatus = el.dataset.value;
      render();
      break;
    case 'open-search':
      if (el.dataset.scope === 'b') state.bSearch = true;
      else state.eSearch = true;
      render();
      view.querySelector(`[data-finder="${el.dataset.scope}"]`)?.focus();
      break;
    case 'close-search':
      if (el.dataset.scope === 'b') Object.assign(state, { bSearch: false, bQ: '' });
      else Object.assign(state, { eSearch: false, eQ: '' });
      render();
      break;
    case 'edit-pb-tile':
      openOldBestDialog(id);
      break;
    case 'edit-year-best': {
      const act = core.findActivity(state.data, id);
      const yb = act ? core.yearBest(act, core.currentYear()) : null;
      if (yb?.source === 'attempt') openAttemptDialog(id, yb.attemptId);
      else if (yb?.source === 'start') openOldBestDialog(id);
      else openAttemptDialog(id, null, { past: true });
      break;
    }
    case 'strava-settings':
      openStravaSettings();
      break;
    case 'strava-sync':
      if (!maybeRequestSync(true)) toast('Connect Strava first.');
      else toast('Sync started. New runs show up in a minute or two.');
      break;
    case 'log-weight':
      openWeightDialog();
      break;
    case 'edit-weight':
      openWeightDialog(id);
      break;
    case 'weight-goal':
      openWeightGoalDialog();
      break;
    case 'weight-goal-new':
      openWeightGoalDialog({ fresh: true });
      break;
    case 'weight-goal-remove':
      removeWeightGoal();
      break;
    case 'weight-range':
      state.weightRange = el.dataset.value;
      render();
      break;
    case 'more-weights':
      state.weightListLimit += 30;
      render();
      break;
    case 'weight-unit':
      if (el.dataset.value !== W().unit) {
        commit((d) => weight.convertUnit(W(d), el.dataset.value));
        toast(`Switched to ${el.dataset.value}. All weigh-ins and goals were converted.`);
      }
      break;
    case 'sport':
      writeJSON('pbt.sport', el.dataset.value);
      state.runListLimit = 15;
      state.mapCenter = null;
      render();
      break;
    case 'run-metric':
      state.runMetric = el.dataset.value;
      render();
      break;
    case 'run-range':
      state.runRange = el.dataset.value;
      render();
      break;
    case 'run-band':
      state.runBand = el.dataset.value;
      render();
      break;
    case 'race-effort':
      state.raceEffort = el.dataset.value;
      render();
      break;
    case 'more-runs':
      state.runListLimit += 50;
      render();
      break;
    case 'open-run':
      location.hash = `#/run/${id}`;
      break;
    case 'open-map':
      location.hash = '#/running/map';
      break;
    case 'map-year':
      state.mapYear = el.dataset.value;
      state.mapCenter = null;
      render();
      break;
    case 'map-place':
      activeMap?.setView([Number(el.dataset.lat), Number(el.dataset.lng)], 12);
      window.scrollTo({ top: 0, behavior: 'smooth' });
      break;
    case 'log-effort': {
      const r = strava.runById(id);
      const effort = el.dataset.effort;
      const a = linkedActivity(effort);
      if (!r || !a) break;
      const result = commit((d) => running.logEffort(d, a.id, r, effort));
      if (result?.events && Object.keys(result.events).length) afterAttempt(a, result);
      else toast(`Logged to ${a.name} ✓`);
      break;
    }
  }
}

function onViewSubmit(e) {
  const form = e.target;
  if (form.dataset.form === 'attempt-new') {
    e.preventDefault();
    const attemptActivity = core.findActivity(state.data, form.dataset.id);
    const { error, value } = core.parseAttemptInput({ ...Object.fromEntries(new FormData(form)), tags: readTags(form) }, attemptActivity?.unit);
    if (error) {
      toast(error);
      return;
    }
    const result = commit((d) => {
      core.rememberTags(d, value.tags);
      return core.addAttempt(core.findActivity(d, form.dataset.id), value);
    });
    afterAttempt(attemptActivity, result);
  } else if (form.dataset.form === 'idea-edit') {
    e.preventDefault();
    const text = String(new FormData(form).get('text') ?? '').trim();
    if (!text) {
      toast('An idea can’t be empty. Use Delete instead.');
      return;
    }
    state.ideaEdit = null;
    commit((d) => {
      const idea = d.ideas.find((i) => i.id === form.dataset.id);
      if (idea) idea.text = text;
    });
    toast('Idea saved');
  } else if (form.dataset.form === 'idea-new') {
    e.preventDefault();
    const text = String(new FormData(form).get('text') ?? '').trim();
    if (!text) {
      toast('Write something first.');
      return;
    }
    commit((d) => {
      d.ideas.push(core.newIdea(text));
    });
    $('#idea-text')?.focus();
  }
}

function onViewKeydown(e) {
  // Ctrl or Cmd + Enter adds the idea.
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && (e.target.form?.dataset.form === 'idea-new' || e.target.form?.dataset.form === 'idea-edit')) {
    e.target.form.requestSubmit();
  }
}

// Press and hold a tile or row for a moment, then drag it to reorder Bests or Exercises.
// Moving before the hold finishes is a normal scroll or tap, so those still work.
const HOLD_MS = 320;
function onPressStart(e) {
  if (e.button > 0 || e.isPrimary === false) return;
  const card = e.target.closest('[data-reorder]');
  if (!card) return;
  // The ⠿ grip on a Stats number (in Edit) drags straight away, no hold needed.
  if (e.target.closest('[data-drag-now]')) {
    e.preventDefault();
    beginDrag(card, e);
    return;
  }
  if (e.target.closest('button, a, input, select, textarea')) return;
  const sx = e.clientX;
  const sy = e.clientY;
  const stop = () => {
    clearTimeout(timer);
    document.removeEventListener('pointermove', onMoveEarly);
    document.removeEventListener('pointerup', stop);
    document.removeEventListener('pointercancel', stop);
  };
  const onMoveEarly = (ev) => {
    if (Math.hypot(ev.clientX - sx, ev.clientY - sy) > 8) stop();
  };
  const timer = setTimeout(() => {
    stop();
    beginDrag(card, e);
  }, HOLD_MS);
  document.addEventListener('pointermove', onMoveEarly);
  document.addEventListener('pointerup', stop);
  document.addEventListener('pointercancel', stop);
}

// While a tile is being dragged the page must not scroll under the finger.
document.addEventListener('touchmove', (e) => { if (state.dragging) e.preventDefault(); }, { passive: false });
document.addEventListener('contextmenu', (e) => { if (e.target.closest?.('[data-reorder]')) e.preventDefault(); });

function beginDrag(card, e) {
  const handle = card;
  state.dragging = true;
  state.suppressClick = true;
  document.body.classList.add('reordering');
  navigator.vibrate?.(12);
  const cards = [...card.parentElement.children].filter((c) => c.matches('.card[data-id], .row-card[data-id], .idea[data-id], .kpi[data-id]'));
  const from = cards.indexOf(card);
  const others = cards.filter((c) => c !== card);
  const startX = e.clientX;
  const startY = e.clientY;
  const startScroll = window.scrollY;
  let to = from;
  let lastEvent = e;

  // Two columns on wide screens: tiles then sit side by side, so the line is vertical there.
  const tops = cards.map((c) => c.getBoundingClientRect().top);
  const sideBySide = tops.some((t, i) => i > 0 && Math.abs(t - tops[0]) < 4);

  card.classList.add('dragging');
  handle.setPointerCapture(e.pointerId);

  // A single line shows where the card will land.
  const line = document.createElement('div');
  line.className = 'drop-line';
  document.body.append(line);
  const placeLine = () => {
    if (!others.length) return;
    const before = to < others.length;
    const r = others[before ? to : others.length - 1].getBoundingClientRect();
    if (sideBySide) {
      line.style.width = '4px';
      line.style.height = `${r.height}px`;
      line.style.marginTop = '0';
      line.style.left = `${(before ? r.left - 8 : r.right + 6)}px`;
      line.style.top = `${r.top}px`;
    } else {
      line.style.width = `${r.width}px`;
      line.style.height = '4px';
      line.style.marginTop = '-2px';
      line.style.left = `${r.left}px`;
      line.style.top = `${(before ? r.top - 7 : r.bottom + 7)}px`;
    }
  };

  const update = () => {
    const ev = lastEvent;
    card.style.transform = `translate(${ev.clientX - startX}px, ${ev.clientY - startY + (window.scrollY - startScroll)}px)`;
    to = others.filter((c) => {
      const r = c.getBoundingClientRect();
      if (!sideBySide) return ev.clientY > r.top + r.height / 2;
      return ev.clientY > r.bottom || (ev.clientY >= r.top && ev.clientX > r.left + r.width / 2);
    }).length;
    placeLine();
  };

  // Near the top or bottom edge the page scrolls, so a long list can be reordered in one drag.
  let scrollTimer = null;
  const autoScroll = () => {
    const y = lastEvent.clientY;
    const dy = y < 80 ? -14 : y > window.innerHeight - 120 ? 14 : 0;
    if (dy) {
      window.scrollBy(0, dy);
      update();
    }
  };
  scrollTimer = setInterval(autoScroll, 16);

  const onMove = (ev) => {
    lastEvent = ev;
    update();
  };
  update();

  const onUp = () => {
    clearInterval(scrollTimer);
    handle.removeEventListener('pointermove', onMove);
    handle.removeEventListener('pointerup', onUp);
    handle.removeEventListener('pointercancel', onUp);
    card.classList.remove('dragging');
    card.style.transform = '';
    line.remove();
    state.dragging = false;
    document.body.classList.remove('reordering');
    state.suppressClick = true;
    setTimeout(() => {
      state.suppressClick = false;
    }, 300);
    if (to !== from) {
      const ids = cards.map((c) => c.dataset.id);
      const [movedId] = ids.splice(from, 1);
      ids.splice(to, 0, movedId);
      const key = handle.dataset.reorder === 'e' ? 'exercises' : 'activities';
      if (handle.dataset.reorder === 'k') {
        commit((d) => setKpis(d, ids));
        return;
      }
      if (handle.dataset.reorder === 'i') {
        commit((d) => {
          ids.forEach((id, k) => {
            const idea = d.ideas.find((i) => i.id === id);
            if (idea) idea.pos = k;
          });
        });
        return;
      }
      commit((d) => {
        // Visible cards take the slots the visible ones held, so archived ones stay put.
        const slots = d[key].map((x, i) => (ids.includes(x.id) ? i : -1)).filter((i) => i >= 0);
        const byId = new Map(d[key].map((x) => [x.id, x]));
        ids.forEach((id, k) => {
          d[key][slots[k]] = byId.get(id);
        });
      });
    }
  };

  handle.addEventListener('pointermove', onMove);
  handle.addEventListener('pointerup', onUp);
  handle.addEventListener('pointercancel', onUp);
}

// ---------- no zoom ----------
// Double-tap zoom is turned off in the styles (touch-action), and these stop pinch zoom on iPhone.
['gesturestart', 'gesturechange', 'gestureend'].forEach((type) => document.addEventListener(type, (e) => e.preventDefault()));

// ---------- boot ----------

view.addEventListener('click', onViewClick);
view.addEventListener('submit', onViewSubmit);
view.addEventListener('keydown', onViewKeydown);
// Search re-renders the list as you type; focus and caret are put back so typing is not interrupted.
view.addEventListener('input', (e) => {
  const hq = e.target.closest('[data-hist-q]');
  if (hq) {
    state.hQ = hq.value;
    redrawHistory();
    return;
  }
  const box = e.target.closest('[data-finder]');
  if (!box) return;
  const scope = box.dataset.finder;
  const pos = box.selectionStart;
  if (scope === 'b') state.bQ = box.value;
  else state.eQ = box.value;
  render();
  const again = view.querySelector(`[data-finder="${scope}"]`);
  again?.focus({ preventScroll: true });
  again?.setSelectionRange(pos, pos);
});
// Only the history list is redrawn, so the search box keeps focus and the page does not jump.
function redrawHistory() {
  const ex = core.findExercise(state.data, state.hFor);
  const list = view.querySelector('[data-hist-list]');
  if (!ex || !list) return;
  list.innerHTML = historyRows(ex);
  const count = view.querySelector('[data-hist-count]');
  if (count) count.textContent = histCount(ex, ex.sessions.length);
}
view.addEventListener('change', (e) => {
  const hs = e.target.closest('[data-hist-sort]');
  if (hs) {
    state.hSort = hs.value;
    view.querySelector('.hist-bar .sort')?.classList.toggle('on', state.hSort !== 'newest');
    redrawHistory();
    return;
  }
  const flt = e.target.closest('[data-status-filter]');
  if (flt) {
    state.bStatus = flt.value;
    render();
    return;
  }
  const sel = e.target.closest('[data-sort]');
  if (!sel) return;
  if (sel.dataset.sort === 'b') state.bSort = sel.value;
  else state.eSort = sel.value;
  render();
});
view.addEventListener('pointerdown', onPressStart);
view.addEventListener('scroll', (e) => { if (e.target.classList?.contains('heat-scroll')) state.heatLeft = e.target.scrollLeft; }, true);

addBtn.addEventListener('click', () => {
  const r = parseRoute();
  openQuickLog('choose');
});
statusEl.addEventListener('click', () => {
  if (state.status === 'error' || state.status === 'pending' || state.status === 'offline') {
    if (isConfigured()) pull();
  }
});

// Keep the sticky tabs pinned right under the top bar, whatever its height (it grows with the device's safe area).
{
  const bar = document.querySelector('.topbar');
  const setBarHeight = () => document.documentElement.style.setProperty('--topbar-h', `${Math.round(bar.getBoundingClientRect().height)}px`);
  setBarHeight();
  if (window.ResizeObserver) new ResizeObserver(setBarHeight).observe(bar, { box: 'border-box' });
  else window.addEventListener('resize', setBarHeight);
}

$('#menu-btn').addEventListener('click', () => {
  const until = unlockedUntil();
  $('#menu-remember').textContent = until
    ? `Unlocked until ${String(until.getMonth() + 1).padStart(2, '0')}/${String(until.getDate()).padStart(2, '0')}/${until.getFullYear()}`
    : '';
  if (!menuEl.open) menuEl.showModal();
});
menuEl.addEventListener('click', (e) => {
  if (e.target === menuEl || e.target.closest('[data-close-menu]')) {
    menuEl.close();
    return;
  }
  if (e.target.closest('a')) menuEl.close();
});
$('#menu-settings').addEventListener('click', () => {
  menuEl.close();
  openSettings();
});
$('#menu-strava').addEventListener('click', () => {
  menuEl.close();
  openStravaSettings();
});
$('#menu-lock').addEventListener('click', () => {
  lockNow();
  location.reload();
});
$('#menu-version').textContent = `Version ${VERSIONS[0].number}`;

dlg.addEventListener('click', (e) => {
  if (e.target === dlg) (dlg._attempt ?? closeDialog)();
});
dlg.addEventListener('cancel', (e) => {
  e.preventDefault(); // Escape asks before throwing away what was typed
  (dlg._attempt ?? closeDialog)();
});

// "Change" on a Today date line shows the date picker. On save, an untouched Today date is refreshed to the real today.
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-date-change]');
  if (!btn) return;
  const box = btn.closest('[data-date-today]');
  const pick = box.querySelector('[data-datepick]');
  pick.querySelector('input[type=hidden]').removeAttribute('data-auto-today');
  pick.hidden = false;
  box.classList.add('picking');
  box.querySelector('.date-today-label').hidden = true;
  btn.hidden = true;
  pick.querySelector('select')?.focus();
});
document.addEventListener(
  'submit',
  (e) => {
    e.target.querySelectorAll?.('input[data-auto-today]').forEach((el) => (el.value = core.todayISO()));
  },
  true,
);

window.addEventListener('hashchange', () => {
  if (handleQuickRoute()) return;
  state.tagFilter = '';
  window.scrollTo(0, 0);
  render();
});
window.addEventListener('online', () => pull());
window.addEventListener('offline', () => {
  if (isConfigured()) setStatus('offline');
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flush();
  else Promise.resolve(pull()).finally(() => stravaRefresh());
});
window.addEventListener('pagehide', () => {
  flush();
});

// ---------- pull down to refresh ----------
// Drag the page down from the top: it checks for a new version of the app and syncs with GitHub.
let swReg = null;
async function refreshNow() {
  const before = state.lastSynced;
  try { await swReg?.update(); } catch { /* offline */ }
  await Promise.resolve(pull()).catch(() => {});
  stravaRefresh();
  toast(navigator.onLine ? 'Checked for updates ✓' : 'Offline, can’t check right now');
  return before;
}
(function pullToRefresh() {
  // V41: a round badge follows your finger with rubber-band resistance, the arrow turns as you pull, it ticks when
  // you pass the line, springs back when you let go early, and spins in place (at least a moment) while it checks.
  const ind = document.createElement('div');
  ind.className = 'ptr';
  ind.setAttribute('aria-hidden', 'true');
  ind.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path class="ptr-arrow" d="M12 4v13M6 12l6 6 6-6"/></svg>';
  document.body.append(ind);
  const arrow = ind.querySelector('.ptr-arrow');
  const ARROW = arrow.getAttribute('d');
  const RING = 'M21 12a9 9 0 1 1-3-6.7M21 4v5h-5'; // a circling arrow while checking
  const THRESH = 64; // badge travel at which letting go refreshes
  const MAX = 96; // the badge never goes further than this
  const HOLD = 54; // where the badge rests while refreshing
  let startY = null;
  let pulling = false;
  let dist = 0;
  let busyRefresh = false;
  let ready = false;
  const place = (y, progress) => {
    ind.style.transform = `translate(-50%, ${y}px) scale(${0.6 + 0.4 * Math.min(1, progress)})`;
    ind.style.opacity = String(Math.min(1, progress * 1.4));
    arrow.style.transform = `rotate(${Math.min(1, progress) * 180}deg)`;
  };
  const settle = () => {
    ind.classList.remove('dragging', 'ready', 'spin');
    ind.style.transform = '';
    ind.style.opacity = '0';
    arrow.style.transform = '';
    arrow.setAttribute('d', ARROW);
    dist = 0;
    pulling = false;
    ready = false;
    startY = null;
  };
  document.addEventListener('touchstart', (e) => {
    if (busyRefresh || e.touches.length !== 1 || state.dragging || window.scrollY > 0) return startY = null;
    if (document.querySelector('dialog[open]') || e.target.closest?.('.heat-scroll, .leaflet-container, .hist-list, textarea, input, select')) return startY = null;
    startY = e.touches[0].clientY;
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (startY === null || state.dragging) return;
    const dy = e.touches[0].clientY - startY;
    if (dy <= 0 || window.scrollY > 0) { if (pulling) settle(); return; }
    if (!pulling && dy < 8) return;
    if (!pulling) { pulling = true; ind.classList.add('dragging'); }
    if (e.cancelable) e.preventDefault();
    // Rubber band: starts 1:1 under the finger and slows down toward MAX.
    dist = MAX * (1 - Math.exp(-(dy - 8) / MAX));
    place(dist - 40, dist / THRESH);
    const nowReady = dist >= THRESH;
    if (nowReady !== ready) {
      ready = nowReady;
      ind.classList.toggle('ready', ready);
      if (ready) navigator.vibrate?.(10); // a small tick where the phone allows it
    }
  }, { passive: false });
  const end = async () => {
    if (!pulling) return settle();
    ind.classList.remove('dragging');
    if (dist < THRESH) return settle(); // springs back with the CSS transition
    busyRefresh = true;
    ind.classList.add('spin');
    arrow.setAttribute('d', RING);
    place(HOLD, 1);
    arrow.style.transform = '';
    const started = Date.now();
    try {
      await refreshNow();
      const wait = 700 - (Date.now() - started); // show the spinner long enough to read as "checked"
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    } finally {
      busyRefresh = false;
      settle();
    }
  };
  document.addEventListener('touchend', end, { passive: true });
  document.addEventListener('touchcancel', settle, { passive: true });
})();

if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  // A new version took over while the app was open: save, then reload so it runs the new code.
  // It waits while a form is open, has anything typed in it, or has a saved draft, then reloads once that is done.
  let updateWaiting = false;
  const busy = () =>
    Boolean(document.querySelector('dialog[open]')) ||
    [...view.querySelectorAll('form input:not([type=date]):not([type=hidden]), form textarea')].some((el) => el.value.trim() !== '') ||
    Boolean(document.activeElement?.matches?.('input, textarea, select'));
  const reloadNow = () => {
    if (reloading) return;
    reloading = true;
    Promise.resolve(flush()).finally(() => location.reload());
  };
  // Never reload while something is being entered, even when the app is in the background (between sets the
  // phone locks, and reloading then would throw the form away). It updates once the form is closed.
  const tryUpdate = () => {
    if (updateWaiting && !busy() && !readJSON(DRAFT_KEY, null)) reloadNow();
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    updateWaiting = true;
    tryUpdate();
  });
  document.addEventListener('visibilitychange', tryUpdate);
  document.addEventListener('close', tryUpdate, true); // a dialog closed
  document.addEventListener('focusout', () => setTimeout(tryUpdate, 400));
  document.addEventListener('submit', () => setTimeout(tryUpdate, 800), true);
  navigator.serviceWorker
    .register('sw.js')
    .then((reg) => {
      swReg = reg;
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) reg.update().catch(() => {});
      });
    })
    .catch(() => {});
}

// Start the app once the code screen is passed (a device that entered the code stays unlocked for 7 days).
async function start() {
  state.started = true;
  await strava.loadLocal().catch(() => {});
  if (!handleQuickRoute()) render();
  setStatus(isConfigured() ? 'syncing' : 'local');
  const pulled = pull();
  // A log in progress comes back first. The "app updated" pop-up waits until next time so it doesn't cover it.
  if (!restoreDraft()) checkWhatsNew();
  Promise.resolve(pulled).catch(() => {}).finally(checkWeekly);
  // Back from Strava's approval page?
  strava
    .finishConnect(isConfigured() ? state.config : null)
    .then((res) => {
      if (!res) return;
      if (res.error) toast(res.error);
      else {
        toast(res.privateIncluded ? 'Strava approved ✓ Your runs are on the way.' : 'Strava approved ✓ (private activities were not included).');
        watchFirstSync();
      }
      render();
    })
    .catch((err) => toast(`Strava: ${err.message}`))
    .finally(() => Promise.resolve(pulled).finally(() => stravaRefresh({ force: true })));
}

if (isUnlocked()) start();
else showLock($('#lock')).then(start);
