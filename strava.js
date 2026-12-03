// strava.js — the app's copy of your Strava data, and the Connect Strava flow.
// The sync itself runs in a GitHub Action in your private data repository (see scripts/strava_sync.py there).
// This file only reads what it wrote (strava/runs.json, strava/state.json, strava/routes/*.json)
// and writes two small files that start it: strava/connect.json and strava/request.json.

import * as gh from './github.js';

const DB = 'pbt-strava';
const STORE = 'kv';
const PENDING_KEY = 'pbt.stravaPending';
const SCOPE = 'read,activity:read_all';

export const store = {
  loaded: false,
  all: [], // every activity from runs.json: runs and rides
  runs: [], // runs only (these feed Bests and the Mile/5K/10K chart)
  rides: [], // rides only
  state: null, // { status, message, lastRunAt, lastSuccessAt, runCount, detailedCount, detailQueue, connected, athlete }
  connect: null, // { clientId, clientSecret, ... } as saved in the data repository
  routes: {}, // { year: { activityId: polyline } }
  shas: {},
  checkedAt: 0,
};

// ---------- local storage (IndexedDB, since the routes are too big for localStorage) ----------

let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function idb(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}
const idbGet = (key) => idb('readonly', (s) => s.get(key)).catch(() => undefined);
const idbSet = (key, value) => idb('readwrite', (s) => s.put(value, key)).catch(() => {});

// runs.json holds runs and rides. Older files have no "sport": everything there was a run.
export const sportOf = (r) => (r.sport === 'ride' ? 'ride' : 'run');
function setActivities(list) {
  store.all = Array.isArray(list) ? list : [];
  store.runs = store.all.filter((r) => sportOf(r) === 'run');
  store.rides = store.all.filter((r) => sportOf(r) === 'ride');
}

export async function loadLocal() {
  if (store.loaded) return store;
  const saved = await idbGet('main');
  if (saved) {
    const { all, runs, ...rest } = saved;
    Object.assign(store, rest);
    setActivities(all ?? runs);
  }
  store.routes = (await idbGet('routes')) ?? {};
  store.loaded = true;
  return store;
}

function saveMain() {
  return idbSet('main', { all: store.all, state: store.state, connect: store.connect, shas: store.shas });
}

export async function clearLocal() {
  Object.assign(store, { all: [], runs: [], rides: [], state: null, connect: null, routes: {}, shas: {}, checkedAt: 0 });
  await idbSet('main', null);
  await idbSet('routes', {});
}

// ---------- reading from GitHub ----------

// Downloads only the files that changed since last time. Returns { runsChanged, stateChanged }.
export async function refresh(cfg) {
  await loadLocal();
  const out = { runsChanged: false, stateChanged: false, routesChanged: false };
  const files = await gh.listDir(cfg, 'strava');
  const sha = (name) => files.find((f) => f.name === name)?.sha ?? null;
  const get = async (name, apply) => {
    const s = sha(name);
    if (s === (store.shas[name] ?? null)) return false;
    apply(s ? await gh.getJSON(cfg, `strava/${name}`) : null);
    store.shas[name] = s;
    return true;
  };
  out.stateChanged = await get('state.json', (v) => (store.state = v));
  await get('connect.json', (v) => (store.connect = v));
  out.runsChanged = await get('runs.json', (v) => setActivities(v?.runs));

  if (files.some((f) => f.name === 'routes')) {
    const years = await gh.listDir(cfg, 'strava/routes');
    for (const f of years) {
      const key = `routes/${f.name}`;
      if (store.shas[key] === f.sha) continue;
      store.routes[f.name.replace('.json', '')] = (await gh.getJSON(cfg, `strava/${key}`)) ?? {};
      store.shas[key] = f.sha;
      out.routesChanged = true;
    }
    for (const year of Object.keys(store.routes)) {
      if (!years.some((f) => f.name === `${year}.json`)) {
        delete store.routes[year];
        delete store.shas[`routes/${year}.json`];
        out.routesChanged = true;
      }
    }
    if (out.routesChanged) await idbSet('routes', store.routes);
  }
  store.checkedAt = Date.now();
  await saveMain();
  return out;
}

export const isConnected = () => Boolean(store.state?.connected);
export const hasCredentials = () => Boolean(store.connect?.clientId && store.connect?.clientSecret);
export const runById = (id) => store.all.find((r) => String(r.id) === String(id));
export function routeFor(run) {
  return store.routes[run.date.slice(0, 4)]?.[String(run.id)] ?? null;
}
export function allRoutes(filter = () => true) {
  const out = [];
  for (const r of store.all) {
    if (!filter(r)) continue;
    const p = routeFor(r);
    if (p) out.push({ run: r, poly: p });
  }
  return out;
}

// ---------- starting a sync ----------

// Asks the sync to run now. Writing this file starts the GitHub Action.
export async function requestSync(cfg) {
  await gh.putJSON(cfg, 'strava/request.json', { requestedAt: new Date().toISOString() }, 'Ask for a Strava sync');
}

// ---------- Connect Strava ----------

export const redirectUri = () => `${location.origin}${location.pathname}`;

// Step 1: send you to Strava to approve read-only access. The ID and secret wait in this tab until you come back.
export function beginConnect(clientId, clientSecret) {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  sessionStorage.setItem(PENDING_KEY, JSON.stringify({ clientId, clientSecret, nonce }));
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    approval_prompt: 'auto',
    scope: SCOPE,
    state: nonce,
  });
  location.href = `https://www.strava.com/oauth/authorize?${params}`;
}

// Step 2: back from Strava. Returns null when this page load is not a return from Strava,
// otherwise { error } or { ok: true }. The one-time code is saved for the sync to exchange.
export async function finishConnect(cfg) {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return null;
  const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || 'null');
  sessionStorage.removeItem(PENDING_KEY);
  history.replaceState(null, '', `${location.pathname}#/running`);
  if (!pending || q.get('state') !== pending.nonce) return { error: 'That Strava sign-in could not be matched to this device. Try Connect Strava again.' };
  if (q.has('error')) return { error: 'Strava access was not approved, so nothing was connected.' };
  const scope = q.get('scope') ?? '';
  if (!/activity:read/.test(scope)) return { error: 'Strava needs permission to view your activities. Connect again and leave the activity boxes ticked.' };
  if (!cfg) return { error: 'Connect GitHub in Sync Settings first, so the Strava connection can be saved.' };
  await gh.putJSON(
    cfg,
    'strava/connect.json',
    { clientId: pending.clientId, clientSecret: pending.clientSecret, code: q.get('code'), scope, codeAt: new Date().toISOString(), redirectUri: redirectUri() },
    'Connect Strava',
  );
  store.shas['connect.json'] = 'changed';
  return { ok: true, privateIncluded: scope.includes('activity:read_all') };
}

export async function disconnect(cfg) {
  const c = store.connect ?? {};
  await gh.putJSON(cfg, 'strava/connect.json', { disconnect: true, clientId: c.clientId ?? null, clientSecret: c.clientSecret ?? null }, 'Disconnect Strava');
}
