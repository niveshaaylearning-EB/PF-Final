import { useEffect } from 'react';
import { getFirstName } from '../utils/auth.js';
import { setChoice } from './uiVersion.js';
import './chooser.css';

// Asked on the homepage, once per browser session, for accounts that have the
// new look enabled. Keys: 1 = original, 2 = new look.
export default function VersionChooser() {
  useEffect(() => {
    const onKey = e => {
      if (e.key === '1') setChoice('original');
      if (e.key === '2') setChoice('new');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const name = getFirstName();
  return (
    <div className="vc-wrap" role="dialog" aria-modal="true" aria-labelledby="vc-title">
      <div className="vc-inner">
        <div className="vc-eyebrow">Niveshaay Equity Basket Tracker</div>
        <h1 id="vc-title">{name ? `Hi ${name}, which` : 'Which'} version do you want to open?</h1>
        <p className="vc-sub">Same baskets, rebalances and calculations in both. Only the look and layout differ. You can switch any time.</p>

        <div className="vc-cards">
          <button className="vc-card" onClick={() => setChoice('original')}>
            <div className="vc-prev vc-prev-orig" aria-hidden="true">
              <div className="po-head"><i /><span /><span /><span /></div>
              <div className="po-grid">{Array.from({ length: 6 }).map((_, i) => <div key={i} className="po-tile"><b /><span /><span /></div>)}</div>
            </div>
            <div className="vc-meta">
              <div className="vc-name">Original <kbd>1</kbd></div>
              <div className="vc-desc">The dashboard as it is today: home tiles, top menu, every page unchanged.</div>
            </div>
          </button>

          <button className="vc-card vc-card-new" onClick={() => setChoice('new')}>
            <div className="vc-prev vc-prev-new" aria-hidden="true">
              <div className="pn-rail"><i /><span /><span className="on" /><span /><span /><span /><span /></div>
              <div className="pn-main">
                <div className="pn-strip"><span /><span /><span /><span /><span /></div>
                <div className="pn-cover"><div className="pn-earth" /><div className="pn-orbit" /><div className="pn-orbit o2" /></div>
                <div className="pn-kpis"><span /><span /><span /><span /></div>
                <div className="pn-tree"><i style={{ flex: 3, background: '#7EBD98' }} /><i style={{ flex: 2, background: '#D88A80' }} /><i style={{ flex: 2, background: '#1F7A4A' }} /><i style={{ flex: 1, background: '#C9CCD3' }} /></div>
              </div>
            </div>
            <div className="vc-meta">
              <div className="vc-name">New look <span className="vc-beta">beta</span> <kbd>2</kbd></div>
              <div className="vc-desc">Welcome animation, Earth cover, side menu, index strip, day-move map and movers, in the style of the Portfolio Dashboard.</div>
            </div>
          </button>
        </div>
        <div className="vc-foot">Press <kbd>1</kbd> or <kbd>2</kbd></div>
      </div>
    </div>
  );
}
