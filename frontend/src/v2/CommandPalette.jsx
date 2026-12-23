import { useEffect, useMemo, useRef, useState } from 'react';
import { spct, cls } from './fmt.js';

// Ctrl/⌘ K search (ajay #cmdk): pages, baskets and every held stock.
export default function CommandPalette({ open, onClose, pages, ov, go }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const inp = useRef(null);

  useEffect(() => { if (open) { setQ(''); setSel(0); setTimeout(() => inp.current?.focus(), 0); } }, [open]);

  const groups = useMemo(() => {
    const s = q.trim().toLowerCase();
    const m = (...t) => !s || t.some(x => String(x || '').toLowerCase().includes(s));
    const pg = pages.filter(p => m(p.label, p.group)).map(p => ({ id: 'p' + p.to, label: p.label, k: p.group, to: p.to }));
    const bk = (ov?.baskets || []).filter(b => m(b.name, b.key)).map(b => ({
      id: 'b' + b.key, label: b.name, k: <span className={cls(b.dayPct)}>{spct(b.dayPct, 2)}</span>, to: `/v2/basket/${b.key}`,
    }));
    const st = s ? (ov?.stocks || []).filter(x => !x.cash && m(x.code, x.name)).slice(0, 12).map(x => ({
      id: 's' + x.code, label: <>{x.name} <span className="mut" style={{ fontSize: 12 }}>{x.code}</span></>,
      k: x.baskets.map(b => b.name).join(', '), to: `/v2/basket/${x.baskets[0]?.key}?hl=${encodeURIComponent(x.code)}`,
    })) : [];
    return [['Pages', pg], ['Baskets', bk], ['Stocks', st]].filter(g => g[1].length);
  }, [q, pages, ov]);
  const flat = groups.flatMap(g => g[1]);

  if (!open) return null;
  const pick = it => { if (it) { onClose(); go(it.to); } };
  const onKey = e => {
    if (e.key === 'Escape') onClose();
    else if (e.key === 'ArrowDown') { e.preventDefault(); setSel(i => Math.min(flat.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel(i => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') pick(flat[sel]);
  };
  let n = -1;
  return (
    <div className="v2-cmdk" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="box">
        <input ref={inp} autoFocus value={q} placeholder="Search pages, baskets, stocks…" onChange={e => { setQ(e.target.value); setSel(0); }} onKeyDown={onKey} />
        <div className="res">
          {groups.map(([title, items]) => (
            <div key={title}>
              <h6>{title}</h6>
              {items.map(it => { n++; const i = n; return (
                <a key={it.id} className={i === sel ? 'on' : ''} onMouseEnter={() => setSel(i)} onClick={() => pick(it)}>
                  <span>{it.label}</span><span className="k">{it.k}</span>
                </a>
              ); })}
            </div>
          ))}
          {!flat.length && <div className="v2-empty">Nothing matches “{q}”.</div>}
        </div>
      </div>
    </div>
  );
}
