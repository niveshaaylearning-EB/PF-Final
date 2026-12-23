import { useEffect, useState } from 'react';
import axios from 'axios';
import { API_BASE } from '../config.js';

// One shared copy of /api/v2/overview for the shell, the overview and the
// basket pages; refreshed every 2 minutes while anything is listening.
let cache = null;
let inflight = null;
let lastAt = 0;
const listeners = new Set();
const REFRESH_MS = 120_000;

function load(force = false) {
  if (inflight) return inflight;
  if (!force && cache && Date.now() - lastAt < REFRESH_MS) return Promise.resolve(cache);
  inflight = axios.get(`${API_BASE}/v2/overview`)
    .then(r => { cache = r.data; lastAt = Date.now(); listeners.forEach(fn => fn(cache)); return cache; })
    .finally(() => { inflight = null; });
  return inflight;
}

export function useOverview() {
  const [data, setData] = useState(cache);
  const [error, setError] = useState(null);
  useEffect(() => {
    listeners.add(setData);
    load().catch(e => setError(e.response?.data?.detail || 'Could not load the overview.'));
    const id = setInterval(() => load(true).catch(() => {}), REFRESH_MS);
    return () => { listeners.delete(setData); clearInterval(id); };
  }, []);
  return { data, error, reload: () => load(true) };
}

// Small once-per-10-min side feeds the overview and basket pages share:
// basket returns over 1M / since inception (the app's own index history),
// upcoming results, and target / stop-loss alerts.
const side = {};
function sideLoad(key, url, pick = r => r.data) {
  const hit = side[key];
  if (hit && (hit.p || Date.now() - hit.at < 600_000)) return hit.p || Promise.resolve(hit.v);
  const p = axios.get(`${API_BASE}${url}`).then(pick).catch(() => null)
    .then(v => { side[key] = { v, at: Date.now() }; return v; });
  side[key] = { ...(hit || {}), p };
  return p;
}
export function useSide(key, url) {
  const [v, setV] = useState(side[key]?.v ?? null);
  useEffect(() => { let alive = true; sideLoad(key, url).then(x => alive && setV(x)); return () => { alive = false; }; }, [key, url]);
  return v;
}
export const usePeriods = () => ({
  m1: useSide('ret1M', '/basket-period-returns?period=1M'),
  max: useSide('retMAX', '/basket-period-returns?period=MAX'),
});
export const useResults = () => useSide('results', '/portfolio/results-calendar');
export const useAlerts = () => useSide('alerts', '/alerts');
