import { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { getEmail, getToken, isAdmin } from '../utils/auth.js';
import { getTheme, setTheme, THEME_CHANGE_EVENT } from '../utils/theme.js';

// Actual Portfolio / Competitor Analysis inside the new shell: the same
// webportal iframe and URL as pages/ActualPortfolio.jsx, but filling the main
// area under the index strip instead of being pinned under the old header.
const IS_LOCAL = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
const WP_BASE = IS_LOCAL ? `http://${window.location.hostname}:8001` : `${window.location.origin}/wp/`;
const WP_ORIGIN = IS_LOCAL ? `http://${window.location.hostname}:8001` : window.location.origin;
const THEME_SYNC_TYPE = 'nia-theme-sync';

export default function V2Embedded() {
  const wpPath = new URLSearchParams(useLocation().search).get('wp') || '';
  const [loaded, setLoaded] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    const push = theme => ref.current?.contentWindow?.postMessage({ type: THEME_SYNC_TYPE, theme }, WP_ORIGIN);
    const onOuter = e => push(e.detail);
    const onMsg = e => {
      if (e.origin !== WP_ORIGIN) return;
      if (e.data?.type === THEME_SYNC_TYPE && (e.data.theme === 'light' || e.data.theme === 'dark')) setTheme(e.data.theme);
    };
    window.addEventListener(THEME_CHANGE_EVENT, onOuter);
    window.addEventListener('message', onMsg);
    return () => { window.removeEventListener(THEME_CHANGE_EVENT, onOuter); window.removeEventListener('message', onMsg); };
  }, []);

  useEffect(() => { setLoaded(false); }, [wpPath]);

  const src = `${WP_BASE.replace(/\/$/, '')}${wpPath || '/'}?ui=v2&u=${encodeURIComponent(getEmail() || '')}&edit=${isAdmin() ? '1' : '0'}&t=${encodeURIComponent(getToken() || '')}&theme=${getTheme()}`;

  return (
    <div className="v2-frame">
      {!loaded && <div className="ld">Loading {wpPath ? 'Competitor Analysis' : 'Actual Portfolio'}…</div>}
      <iframe
        key={wpPath}
        ref={ref}
        src={src}
        title={wpPath ? 'Competitor Analysis' : 'Actual Portfolio'}
        onLoad={() => { setLoaded(true); ref.current?.contentWindow?.postMessage({ type: THEME_SYNC_TYPE, theme: getTheme() }, WP_ORIGIN); }}
        style={{ opacity: loaded ? 1 : 0 }}
        allowFullScreen
      />
    </div>
  );
}
