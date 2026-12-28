import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import axios from 'axios';
import {
  LayoutDashboard, BarChart2, Calendar, Briefcase, Swords, Activity, Search, Target,
  ShieldCheck, FileText, Users, Sun, Moon, Waves, LogOut, User, ArrowLeftRight, Menu, ChevronsLeft, ChevronsRight, Microscope,
} from 'lucide-react';
import { API_ROOT } from '../config.js';
import { clearAllTokens, getEmail, getFirstName, isAdmin } from '../utils/auth.js';
import { getTheme, toggleTheme, THEME_CHANGE_EVENT } from '../utils/theme.js';
import { useOverview } from './useOverview.js';
import { setLegacyData, showWelcome } from './legacy.js';
import { setChoice, clearChoice } from './uiVersion.js';
import { spct, cls, px, istClock } from './fmt.js';
import CommandPalette from './CommandPalette.jsx';
import './v2.css';

const RAIL_MIN_KEY = 'nia_v2_rail_min';

function useClock() {
  const [c, setC] = useState(istClock());
  useEffect(() => { const id = setInterval(() => setC(istClock()), 15_000); return () => clearInterval(id); }, []);
  return c;
}

export default function V2App({ children }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { data: ov } = useOverview();
  const clock = useClock();
  const [theme, setThemeState] = useState(getTheme());
  const [cmdk, setCmdk] = useState(false);
  const [toast, setToast] = useState(null);
  const [railMin, setRailMin] = useState(() => localStorage.getItem(RAIL_MIN_KEY) === '1');
  const admin = isAdmin();
  const first = getFirstName() || '';
  const email = getEmail() || '';

  useEffect(() => {
    document.documentElement.classList.toggle('v2-rail-min', railMin);
    try { localStorage.setItem(RAIL_MIN_KEY, railMin ? '1' : '0'); } catch { /* ignore */ }
  }, [railMin]);
  useEffect(() => () => document.documentElement.classList.remove('v2-rail-min', 'v2-rail-open'), []);
  useEffect(() => { document.documentElement.classList.remove('v2-rail-open'); window.scrollTo(0, 0); }, [location.pathname]);

  useEffect(() => {
    const on = e => setThemeState(e.detail);
    window.addEventListener(THEME_CHANGE_EVENT, on);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, on);
  }, []);

  useEffect(() => {
    let t;
    const on = e => { setToast(e.detail); clearTimeout(t); t = setTimeout(() => setToast(null), 3800); };
    window.addEventListener('v2-toast', on);
    return () => { window.removeEventListener('v2-toast', on); clearTimeout(t); };
  }, []);

  useEffect(() => {
    const on = e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setCmdk(v => !v); }
      else if (e.key === '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '')) { e.preventDefault(); setCmdk(true); }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  // the scripts' "open this holding" hook: go to the basket it sits in
  useEffect(() => {
    window.v2Open = (code, basketName) => {
      const bs = ov?.baskets || [];
      const b = bs.find(x => x.name === basketName && x.holdings.some(h => h.code === code)) || bs.find(x => x.holdings.some(h => h.code === code));
      if (b) navigate(`/v2/basket/${b.key}?hl=${encodeURIComponent(code)}`);
    };
    return () => { delete window.v2Open; };
  }, [ov, navigate]);

  // welcome animation: once a day (the script remembers), as soon as the numbers are in
  const [welcomed, setWelcomed] = useState(false);
  useEffect(() => {
    if (!ov) return;
    setLegacyData(ov, first);
    if (!welcomed) { setWelcomed(true); showWelcome(false); }
  }, [ov, first, welcomed]);

  async function logout() {
    try { await axios.post(`${API_ROOT}/auth/logout`); } catch { /* best effort */ }
    clearChoice();
    clearAllTokens();
    navigate('/login', { replace: true });
  }

  const pages = useMemo(() => {
    const p = [
      { group: 'Fund', to: '/', label: 'Overview', icon: LayoutDashboard },
      { group: 'Fund', to: '/v2/flow', label: 'Market flow', icon: Waves },
      { group: 'Fund', to: '/comparison', label: 'Comparison', icon: BarChart2 },
      { group: 'Fund', to: '/calendar', label: 'Results calendar', icon: Calendar },
      { group: 'Research', to: '/actual', label: 'Actual Portfolio', icon: Briefcase },
      { group: 'Research', to: '/actual?wp=/competitor-analysis', label: 'Competitor Analysis', icon: Swords },
      { group: 'Research', to: '/simulator', label: 'Simulator', icon: Activity },
      { group: 'Research', to: '/screener', label: 'Screener', icon: Search },
      { group: 'Research', to: '/basket-analyser', label: 'Basket analyser', icon: Microscope },
    ];
    if (admin) {
      p.push(
        { group: 'Admin', to: '/admin', label: 'Activity backlog', icon: Target },
        { group: 'Admin', to: '/approved-emails', label: 'Admin panel', icon: ShieldCheck },
        { group: 'Admin', to: '/result-updates', label: 'Result updates', icon: FileText },
        { group: 'Admin', to: '/admin/simulators', label: "Users' sims", icon: Users },
      );
    }
    p.push({ group: 'You', to: '/profile', label: 'Profile', icon: User });
    return p;
  }, [admin]);

  const here = location.pathname + location.search;
  const isOn = to => (to.includes('?') ? here === to : location.pathname === to && !(to === '/actual' && location.search.includes('wp=')));
  const groups = ['Fund', 'Research', 'Admin'];
  const nifty = ov?.indices || [];
  const flush = location.pathname === '/actual';

  return (
    <div className="v2app">
      <aside className="v2-rail">
        <div className="brand">
          <span className="dot" />
          <Link to="/" className="lbl" style={{ color: 'inherit', textDecoration: 'none' }}>
            Niveshaay<small>Equity basket tracker</small>
          </Link>
          <button className="collapse" title={railMin ? 'Expand' : 'Collapse'} onClick={() => setRailMin(v => !v)}>
            {railMin ? <ChevronsRight size={15} /> : <ChevronsLeft size={15} />}
          </button>
        </div>
        <button className="search" onClick={() => setCmdk(true)}><Search size={14} /><span>Search</span><kbd>Ctrl K</kbd></button>

        {groups.map(g => {
          const items = pages.filter(p => p.group === g);
          if (!items.length) return null;
          return (
            <div key={g}>
              <h6>{g}</h6>
              {items.map(p => (
                <Link key={p.to} to={p.to} className={`it ${isOn(p.to) ? 'on' : ''}`} title={p.label}>
                  <span className="ic"><p.icon size={15} /></span><span className="nm">{p.label}</span>
                </Link>
              ))}
              {g === 'Fund' && (
                <>
                  <h6>Baskets</h6>
                  {(ov?.baskets || []).map(b => (
                    <Link key={b.key} to={`/v2/basket/${b.key}`} className={`it ${location.pathname === `/v2/basket/${b.key}` ? 'on' : ''}`} title={b.name}>
                      <span className="ic" style={{ fontSize: 10, fontWeight: 700 }}>{b.name.split(/\s|&/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase()}</span>
                      <span className="nm">{b.name}</span>
                      <span className={`d ${cls(b.dayPct)}`}>{spct(b.dayPct, 1)}</span>
                    </Link>
                  ))}
                  {!ov && [0, 1, 2, 3, 4].map(i => <div key={i} className="v2-skel" style={{ height: 22, margin: '4px 10px' }} />)}
                </>
              )}
            </div>
          );
        })}

        <button className="switch" onClick={() => { setChoice('original'); navigate('/'); }} title="Switch to the original dashboard">
          <ArrowLeftRight size={13} /><span>Switch to original</span>
        </button>
        <div className="foot">
          <Link to="/profile" className="av" title={email} style={{ textDecoration: 'none' }}>{(first[0] || email[0] || '?').toUpperCase()}</Link>
          <div className="who">{first || email}<small>{admin ? 'Admin' : 'Viewer'}</small></div>
          <div className="acts">
            <button title={theme === 'light' ? 'Dark theme' : 'Light theme'} onClick={() => setThemeState(toggleTheme())}>
              {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
            </button>
            <button className="x" title="Log out" onClick={logout}><LogOut size={15} /></button>
          </div>
        </div>
      </aside>

      <main className="v2-main">
        <div className="v2-top">
          <button className="mob" onClick={() => document.documentElement.classList.toggle('v2-rail-open')}><Menu size={14} /></button>
          {ov && (
            <span>Baskets <b className={cls(ov.totals.dayPct)}>{spct(ov.totals.dayPct, 2)}</b></span>
          )}
          {nifty.filter(i => i.key !== 'Nifty 500').map(i => (
            <span className="ix" key={i.key}>
              <span className="l">{i.label}</span> {px(i.price)} <span className={i.key === 'India VIX' ? 'mut' : cls(i.dayPct)}>{spct(i.dayPct, 2)}</span>
            </span>
          ))}
          <span className="stamp">
            {ov && <span>{ov.session.live ? 'live' : ov.session.label}</span>}
            <span className="clock">{clock.date} · {clock.time} IST</span>
            <span className={`mk ${ov?.session?.marketOpen ? 'open' : ''}`}><i />{ov?.session?.marketOpen ? 'Market open' : 'Market closed'}</span>
          </span>
        </div>
        <div className={`v2-view ${flush ? 'flush' : ''}`}>{children}</div>
      </main>

      <div id="splash" />
      <CommandPalette open={cmdk} onClose={() => setCmdk(false)} pages={pages} ov={ov} go={to => navigate(to)} />
      <div className={`v2-toast ${toast ? 'on' : ''}`}>{toast}</div>
    </div>
  );
}
