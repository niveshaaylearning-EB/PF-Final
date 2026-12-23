import { useEffect, useState } from 'react';
import axios from 'axios';
import { API_BASE } from '../config.js';
import { getEmail, isLoggedIn } from '../utils/auth.js';

// Which dashboard to show: 'original' or 'new'. The new look is only offered
// to accounts the backend lists in V2_UI_USERS (.env); everyone else always
// gets the original and never sees the question.
//
// The choice is asked on the homepage once per browser session (sessionStorage),
// and either look has a switch to change it later. Both keys are tied to the
// logged-in email, so a different login in the same tab starts fresh.
const CHOICE_KEY = 'nia_ui_version';
const ENABLED_KEY = 'nia_v2_enabled';
export const UI_VERSION_EVENT = 'nia-ui-version';

const who = () => (getEmail() || '').toLowerCase().trim();

function readKey(k) {
  try {
    const raw = sessionStorage.getItem(k);
    if (!raw) return null;
    const i = raw.lastIndexOf('|');
    return i > 0 && raw.slice(0, i) === who() ? raw.slice(i + 1) : null;
  } catch { return null; }
}
function writeKey(k, v) {
  try { sessionStorage.setItem(k, `${who()}|${v}`); } catch { /* ignore */ }
}

export function getChoice() {
  const v = readKey(CHOICE_KEY);
  return v === 'new' || v === 'original' ? v : null;
}

export function setChoice(v) {
  writeKey(CHOICE_KEY, v);
  window.dispatchEvent(new CustomEvent(UI_VERSION_EVENT, { detail: v }));
}

export function clearChoice() {
  try { sessionStorage.removeItem(CHOICE_KEY); sessionStorage.removeItem(ENABLED_KEY); } catch { /* ignore */ }
  document.documentElement.classList.remove('v2');
  window.dispatchEvent(new CustomEvent(UI_VERSION_EVENT, { detail: null }));
}

function cachedEnabled() {
  const v = readKey(ENABLED_KEY);
  return v === '1' ? true : v === '0' ? false : null;
}

// one request per login, shared by every component that asks
let pending = null, pendingFor = '';
function fetchEnabled() {
  const me = who();
  if (pending && pendingFor === me) return pending;
  pendingFor = me;
  pending = axios.get(`${API_BASE}/v2/enabled`)
    // only a "yes" is remembered, so turning the look on in .env shows up on the next page load
    .then(r => { const on = !!r.data?.enabled; if (on) writeKey(ENABLED_KEY, '1'); return on; })
    .catch(() => false);
  return pending;
}

// { enabled: null (checking) | true | false, choice: 'new' | 'original' | null }
export function useUiVersion() {
  const loggedIn = isLoggedIn();
  const me = who();
  const [enabled, setEnabled] = useState(() => (loggedIn ? cachedEnabled() : false));
  const [choice, setChoiceState] = useState(getChoice);

  useEffect(() => {
    const on = () => setChoiceState(getChoice());
    window.addEventListener(UI_VERSION_EVENT, on);
    return () => window.removeEventListener(UI_VERSION_EVENT, on);
  }, []);

  useEffect(() => {
    if (!loggedIn) { setEnabled(false); return; }
    setChoiceState(getChoice());
    const c = cachedEnabled();
    if (c !== null) { setEnabled(c); return; }
    setEnabled(null);
    let alive = true;
    fetchEnabled().then(on => alive && setEnabled(on));
    return () => { alive = false; };
  }, [loggedIn, me]);

  const active = enabled === true ? choice : 'original';
  useEffect(() => {
    document.documentElement.classList.toggle('v2', active === 'new');
  }, [active]);

  return { enabled, choice: active };
}
