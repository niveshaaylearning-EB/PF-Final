// "Market flow" stage -- ported from pharma-market-flow.html (Downloads), fed with our real holdings.
// Left: top gainers / losers  ->  middle: breadth bar (every holding ranked by today's move)
// ->  right: treemap of the holdings, grouped by sector / industry / basket, sized by weight.
// One line per holding joins the three; particles run along it, faster for bigger moves.
// Plain DOM + one canvas, no React inside: the page hands it data with setData().

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const FLAT = 0.05; // ±0.05 % counts as unchanged (same as the overview)
const dirOf = c => (c > FLAT ? 1 : c < -FLAT ? -1 : 0);
const fmtPx = v => (v == null ? '—' : v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const fmtCh = v => (v == null ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(2) + '%');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function hexRgb(h, fb) {
  const m = /^#?([0-9a-f]{6})$/i.exec((h || '').trim());
  if (!m) return fb;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// squarified treemap (Bruls et al.), as in the original file
function squarify(items, x, y, w, h) {
  const out = [];
  const total = items.reduce((a, i) => a + i.v, 0);
  if (!total || w <= 0 || h <= 0) return out;
  const scale = (w * h) / total;
  const rest = items.map(i => ({ ...i, a: i.v * scale }));
  let row = [];
  const worst = (r, side) => {
    const s = r.reduce((a, q) => a + q.a, 0); let mx = 0, mn = Infinity;
    r.forEach(q => { mx = Math.max(mx, q.a); mn = Math.min(mn, q.a); });
    return Math.max(side * side * mx / (s * s), (s * s) / (side * side * mn));
  };
  const lay = r => {
    const s = r.reduce((a, q) => a + q.a, 0);
    if (w >= h) { const rw = s / h; let cy = y; r.forEach(q => { const rh = q.a / rw; out.push({ ...q, x, y: cy, w: rw, h: rh }); cy += rh; }); x += rw; w -= rw; }
    else { const rh = s / w; let cx = x; r.forEach(q => { const cw = q.a / rh; out.push({ ...q, x: cx, y, w: cw, h: rh }); cx += cw; }); y += rh; h -= rh; }
  };
  while (rest.length) {
    const side = Math.max(1, Math.min(w, h));
    if (!row.length || worst([...row, rest[0]], side) <= worst(row, side)) row.push(rest.shift());
    else { lay(row); row = []; }
  }
  if (row.length) lay(row);
  return out;
}

const seededJit = sym => { let h = 2166136261; for (const c of sym) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return ((h >>> 0) % 1000) / 1000; };

export function createFlow(root, { onPin, tipHtml } = {}) {
  root.innerHTML = `
    <canvas class="fl-canvas"></canvas>
    <div class="fl-list"><div class="lh">TOP GAINERS</div><div class="gain"></div><div class="lh">TOP LOSERS</div><div class="lose"></div></div>
    <div></div>
    <div class="fl-bar"><div class="seg u"></div><div class="seg f"></div><div class="seg d"></div><div class="bl t"></div><div class="bl b"></div></div>
    <div></div>
    <div class="fl-tree"></div>
    <div class="fl-tip"></div>`;
  const $ = s => root.querySelector(s);
  const canvas = $('.fl-canvas'), ctx = canvas.getContext('2d');
  const listEl = $('.fl-list'), gainEl = $('.gain'), loseEl = $('.lose');
  const barEl = $('.fl-bar'), treeEl = $('.fl-tree'), tip = $('.fl-tip');

  let stocks = [], bySym = {}, groups = [], N = 0;
  let G = {}, cellPos = {}, cellEls = {}, grpEls = {}, rowEls = {};
  let rowsPerSide = 10;
  let hover = null, pinned = null, searchSet = null, hoverSym = null;
  let col = { up: [26, 127, 75], dn: [200, 55, 45], fl: [134, 134, 139], dark: false };
  let raf = 0, alive = true, visible = true, lastInput = performance.now(), lastFrame = 0;

  const rgbOf = c => (dirOf(c) > 0 ? col.up : dirOf(c) < 0 ? col.dn : col.fl);
  const cssCol = c => (dirOf(c) > 0 ? 'var(--pos)' : dirOf(c) < 0 ? 'var(--neg)' : 'var(--ink3)');

  function readColours() {
    const cs = getComputedStyle(root);
    col = {
      up: hexRgb(cs.getPropertyValue('--pos'), col.up), dn: hexRgb(cs.getPropertyValue('--neg'), col.dn),
      fl: hexRgb(cs.getPropertyValue('--ink3'), col.fl), dark: document.documentElement.getAttribute('data-theme') === 'dark',
    };
  }

  function buildTree() {
    treeEl.innerHTML = ''; cellEls = {}; grpEls = {}; cellPos = {};
    const T = treeEl.getBoundingClientRect(), M = root.getBoundingClientRect();
    const offY = T.top - M.top;
    const gItems = groups.map(g => ({ id: g.id, v: g.members.reduce((a, m) => a + m.size, 0) })).filter(g => g.v > 0).sort((a, b) => b.v - a.v);
    squarify(gItems, 0, 0, T.width, T.height).forEach(gr => {
      const g = groups.find(x => x.id === gr.id);
      const el = document.createElement('div');
      el.className = 'grp'; el.dataset.g = g.id;
      Object.assign(el.style, { left: gr.x + 'px', top: gr.y + 'px', width: gr.w + 'px', height: gr.h + 'px' });
      const head = gr.h > 34 && gr.w > 46;
      el.innerHTML = head ? `<div class="gh" data-g="${esc(g.id)}" title="${esc(g.name)}"><span>${esc(g.name)}</span><span class="ga"></span></div>` : '';
      treeEl.appendChild(el); grpEls[g.id] = el;
      const top = head ? 18 : 1;
      const items = g.members.map(m => ({ sym: m.sym, v: m.size })).sort((a, b) => b.v - a.v);
      squarify(items, 0, top, gr.w - 2, gr.h - top - 2).forEach(c => {
        const ce = document.createElement('div');
        ce.className = 'cell'; ce.dataset.sym = c.sym;
        Object.assign(ce.style, { left: c.x + 'px', top: c.y + 'px', width: c.w + 'px', height: c.h + 'px' });
        const big = c.w > 58 && c.h > 30, mid = c.w > 44 && c.h > 15;
        ce.innerHTML = big ? `<span class="s">${esc(c.sym)}</span><span class="c"></span>` : mid ? `<span class="s">${esc(c.sym)}</span>` : '';
        el.appendChild(ce);
        (cellEls[c.sym] ||= []).push(ce);
        (cellPos[c.sym] ||= []).push(offY + gr.y + 1 + c.y + c.h / 2);
      });
    });
  }

  function layout() {
    const M = root.getBoundingClientRect();
    if (!M.width || !M.height) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = M.width * dpr; canvas.height = M.height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const L = listEl.getBoundingClientRect(), B = barEl.getBoundingClientRect(), T = treeEl.getBoundingClientRect();
    G = { w: M.width, h: M.height, xList: L.right - M.left, xBarL: B.left - M.left, xBarR: B.right - M.left, xTree: T.left - M.left, top: B.top - M.top, H: B.height, M };
    rowsPerSide = Math.max(4, Math.floor((L.height - 12 - 44) / 20 / 2));
    buildTree();
    update(true);
  }

  function renderList(sorted) {
    const maxAbs = Math.max(1, ...stocks.map(s => Math.abs(s.chg)));
    const rowHTML = s => {
      const w = (Math.abs(s.chg) / maxAbs * 100).toFixed(1) + '%';
      const pin = pinned && pinned.has(s.sym) ? ' pin' : '';
      return `<div class="row${pin}" data-sym="${esc(s.sym)}" style="--c:${cssCol(s.chg)};--w:${w}"><span class="s">${esc(s.sym)}</span><span class="p">${fmtPx(s.price)}</span><span class="c">${fmtCh(s.chg)}</span></div>`;
    };
    const n = Math.min(rowsPerSide, Math.ceil(sorted.length / 2));
    gainEl.innerHTML = sorted.slice(0, n).map(rowHTML).join('');
    loseEl.innerHTML = sorted.slice(-n).map(rowHTML).join(''); // worst at the bottom, in step with the bar
    rowEls = {};
    listEl.querySelectorAll('.row').forEach(r => { rowEls[r.dataset.sym] = r; });
  }

  function update(snap) {
    if (!G.M) return;
    readColours();
    const sorted = [...stocks].sort((a, b) => b.chg - a.chg);
    sorted.forEach((s, i) => { s.rank = i; });
    const adv = stocks.filter(s => dirOf(s.chg) > 0).length, dec = stocks.filter(s => dirOf(s.chg) < 0).length, unc = N - adv - dec;
    barEl.querySelector('.t').textContent = adv; barEl.querySelector('.b').textContent = dec;
    barEl.querySelector('.u').style.height = (N ? adv / N * 100 : 0) + '%';
    barEl.querySelector('.f').style.height = (N ? unc / N * 100 : 0) + '%';
    barEl.querySelector('.d').style.height = (N ? dec / N * 100 : 0) + '%';
    renderList(sorted);

    stocks.forEach(s => {
      (cellEls[s.sym] || []).forEach(el => {
        const t = clamp(Math.abs(s.chg) / 4, 0, 1);
        const a = dirOf(s.chg) ? (col.dark ? 0.14 : 0.16) + 0.6 * t : 0.12;
        el.style.backgroundColor = `rgba(${rgbOf(s.chg)},${a})`;
        el.style.color = !col.dark && a > 0.5 ? '#fff' : '';
        const c = el.querySelector('.c'); if (c) c.textContent = fmtCh(s.chg);
        if (!snap && Math.abs(s.delta) > 0.25) { el.classList.remove('fu', 'fd'); void el.offsetWidth; el.classList.add(s.delta > 0 ? 'fu' : 'fd'); }
      });
    });
    groups.forEach(g => {
      const el = grpEls[g.id] && grpEls[g.id].querySelector('.ga');
      if (!el) return;
      const wsum = g.members.reduce((a, m) => a + m.size, 0) || 1;
      const ga = g.members.reduce((a, m) => a + m.size * (bySym[m.sym]?.chg || 0), 0) / wsum;
      el.textContent = fmtCh(ga); el.style.color = cssCol(ga);
    });

    const maxAbs = Math.max(1, ...stocks.map(s => Math.abs(s.chg)));
    const flowW = G.xBarL - G.xList;
    const M = G.M = root.getBoundingClientRect();
    stocks.forEach(s => {
      const yb = G.top + (s.rank + 0.5) / Math.max(1, N) * G.H;
      let x0, y0;
      const row = rowEls[s.sym];
      if (row) { const r = row.getBoundingClientRect(); x0 = G.xList; y0 = r.top - M.top + r.height / 2; }
      else {
        const mag = Math.min(1, Math.abs(s.chg) / maxAbs);
        x0 = G.xBarL - 12 - mag * (flowW - 30) * 0.9 - s.jit * 10;
        y0 = yb + (s.jit - 0.5) * 8;
      }
      const ys = cellPos[s.sym] && cellPos[s.sym].length ? cellPos[s.sym] : [yb];
      s.tgt = { x0, y0, yb, y1: ys.slice() };
      if (snap || !s.cur || s.cur.y1.length !== ys.length) s.cur = { ...s.tgt, y1: ys.slice() };
    });
    applyHL();
  }

  const seg1 = (s, o) => { const { x0, y0, yb } = s.cur; const dx = (G.xBarL - x0) * 0.5; return [x0, y0 + o, x0 + dx, y0 + o, G.xBarL - dx, yb, G.xBarL, yb]; };
  const seg2 = (s, o, y1) => { const { yb } = s.cur; const dx = (G.xTree - G.xBarR) * 0.5; return [G.xBarR, yb, G.xBarR + dx, yb, G.xTree - dx, y1 + o, G.xTree, y1 + o]; };
  const bz = (p, t) => { const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t; return [a * p[0] + b * p[2] + c * p[4] + d * p[6], a * p[1] + b * p[3] + c * p[5] + d * p[7]]; };
  const curve = p => { ctx.moveTo(p[0], p[1]); ctx.bezierCurveTo(p[2], p[3], p[4], p[5], p[6], p[7]); };
  const activeSet = () => hover || pinned || searchSet;

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const splash = document.documentElement.classList.contains('splash-on');
    if (!visible || document.hidden || splash || !G.M) return;
    // quiet after 30 s without the pointer: ~15 fps is plenty for drifting dots
    if (now - lastInput > 30000 && now - lastFrame < 66) return;
    lastFrame = now;
    ctx.clearRect(0, 0, G.w, G.h);
    const hl = activeSet();
    stocks.forEach(s => {
      for (const k of ['x0', 'y0', 'yb']) s.cur[k] += (s.tgt[k] - s.cur[k]) * 0.08;
      s.cur.y1 = s.cur.y1.map((v, i) => v + ((s.tgt.y1[i] ?? v) - v) * 0.08);
    });
    ctx.globalCompositeOperation = col.dark ? 'lighter' : 'source-over';
    const k0 = col.dark ? 1 : 0.85;
    stocks.forEach(s => {
      const on = !hl || hl.has(s.sym);
      const base = (0.14 + Math.min(0.22, Math.abs(s.chg) * 0.035)) * k0;
      const a = hl ? (on ? 0.9 : 0.03) : base;
      const rgb = rgbOf(s.chg);
      [-1, 0, 1].forEach(j => {
        const o = j * s.spread;
        ctx.strokeStyle = `rgba(${rgb},${j ? a * 0.4 : a})`;
        ctx.lineWidth = hl && on && !j ? 1.6 : 0.8;
        ctx.beginPath(); curve(seg1(s, o)); s.cur.y1.forEach(y1 => curve(seg2(s, o, y1))); ctx.stroke();
      });
      ctx.fillStyle = `rgba(${rgb},${hl ? (on ? 0.95 : 0.05) : 0.4})`;
      ctx.fillRect(G.xBarL, s.cur.yb - 0.5, G.xBarR - G.xBarL, 1);
    });
    stocks.forEach(s => {
      const on = !hl || hl.has(s.sym);
      if (hl && !on) return;
      const n = Math.abs(s.chg) > 2.5 ? 2 : 1;
      const speed = 0.0025 + Math.abs(s.chg) * 0.0009;
      const rgb = rgbOf(s.chg);
      for (let k = 0; k < n; k++) {
        s.phase[k] = (s.phase[k] + speed) % 1;
        const t = s.phase[k];
        const y1 = s.cur.y1[k % s.cur.y1.length];
        let pt;
        if (t < 0.46) pt = bz(seg1(s, 0), t / 0.46);
        else if (t < 0.54) pt = [G.xBarL + (G.xBarR - G.xBarL) * (t - 0.46) / 0.08, s.cur.yb];
        else pt = bz(seg2(s, 0, y1), (t - 0.54) / 0.46);
        const r = hl ? 2.4 : 1.6;
        ctx.fillStyle = `rgba(${rgb},0.16)`;
        ctx.beginPath(); ctx.arc(pt[0], pt[1], r * 3, 0, 7); ctx.fill();
        ctx.fillStyle = `rgba(${rgb},0.95)`;
        ctx.beginPath(); ctx.arc(pt[0], pt[1], r, 0, 7); ctx.fill();
      }
    });
    ctx.globalCompositeOperation = 'source-over';
  }

  function applyHL() {
    const hl = activeSet();
    Object.entries(rowEls).forEach(([sym, el]) => el.classList.toggle('dim', !!hl && !hl.has(sym)));
    Object.entries(cellEls).forEach(([sym, els]) => els.forEach(el => {
      el.classList.toggle('dim', !!hl && !hl.has(sym));
      el.classList.toggle('hi', !!hl && hl.has(sym) && hl.size <= 3);
    }));
  }
  function moveTip(e) {
    const R = root.getBoundingClientRect();
    const th = tip.offsetHeight || 200, px0 = e.clientX - R.left, py0 = e.clientY - R.top;
    const x = px0 + 300 > R.width ? px0 - 294 : px0 + 14;          // flip left near the right edge
    const y = py0 + 14 + th > R.height ? py0 - th - 10 : py0 + 14;  // flip up near the bottom
    tip.style.left = Math.max(4, x) + 'px'; tip.style.top = Math.max(4, Math.min(y, R.height - th - 4)) + 'px';
  }
  function setHover(set, sym, e) {
    hover = set; hoverSym = sym || null; applyHL();
    if (sym && e && bySym[sym]) { tip.innerHTML = tipHtml ? tipHtml(bySym[sym].raw, bySym[sym].rank + 1, N) : esc(sym); tip.classList.add('on'); moveTip(e); }
    else tip.classList.remove('on');
  }
  const input = () => { lastInput = performance.now(); };

  listEl.addEventListener('mouseover', e => { const r = e.target.closest('.row'); if (r) setHover(new Set([r.dataset.sym]), r.dataset.sym, e); });
  treeEl.addEventListener('mouseover', e => {
    const c = e.target.closest('.cell'), h = e.target.closest('.gh');
    if (c) setHover(new Set([c.dataset.sym]), c.dataset.sym, e);
    else if (h) { const g = groups.find(x => x.id === h.dataset.g); setHover(new Set(g ? g.members.map(m => m.sym) : [])); }
  });
  const onMove = e => {
    input();
    if (hoverSym) moveTip(e);
    if (e.target.closest('.fl-list') || e.target.closest('.fl-tree') || !G.M) return;
    const x = e.clientX - G.M.left, y = e.clientY - G.M.top;
    if (x < G.xList || x > G.xTree) { if (hover) setHover(null); return; }
    let best = null, bd = 7;
    stocks.forEach(s => {
      let pys;
      if (x < G.xBarL) { if (x < s.cur.x0) return; pys = [bz(seg1(s, 0), clamp((x - s.cur.x0) / (G.xBarL - s.cur.x0), 0, 1))[1]]; }
      else if (x <= G.xBarR) pys = [s.cur.yb];
      else pys = s.cur.y1.map(y1 => bz(seg2(s, 0, y1), clamp((x - G.xBarR) / (G.xTree - G.xBarR), 0, 1))[1]);
      pys.forEach(py => { const d = Math.abs(py - y); if (d < bd) { bd = d; best = s; } });
    });
    if (best) setHover(new Set([best.sym]), best.sym, e);
    else if (hover) setHover(null);
  };
  root.addEventListener('mousemove', onMove);
  root.addEventListener('mouseleave', () => setHover(null));
  root.addEventListener('click', () => {
    input();
    if (hover && hover.size) {
      const same = pinned && pinned.size === hover.size && [...hover].every(s => pinned.has(s));
      pinned = same ? null : new Set(hover);
    } else pinned = null;
    update();
    onPin && onPin(pinned ? [...pinned] : null);
  });

  const ro = new ResizeObserver(() => { clearTimeout(ro.t); ro.t = setTimeout(layout, 120); });
  ro.observe(root);
  const io = new IntersectionObserver(es => { visible = es[0].isIntersecting; });
  io.observe(root);
  raf = requestAnimationFrame(frame);

  return {
    // rows: [{sym, chg (%), price, raw}], grps: [{id, name, members: [{sym, size}]}]
    setData(rows, grps, { rebuild } = {}) {
      const old = bySym;
      stocks = rows.map(r => {
        const o = old[r.sym];
        const jit = o ? o.jit : seededJit(r.sym);
        return { ...r, delta: o ? r.chg - o.chg : 0, jit, spread: o ? o.spread : 1.5 + jit * 3.5,
          phase: o ? o.phase : [jit, (jit * 7.3) % 1], cur: o ? o.cur : null, tgt: o ? o.tgt : null, rank: 0 };
      });
      bySym = Object.fromEntries(stocks.map(s => [s.sym, s]));
      N = stocks.length; groups = grps;
      if (rebuild || !G.M) layout(); else update();
    },
    search(q) {
      const v = (q || '').trim().toUpperCase();
      searchSet = v ? new Set(stocks.filter(s => s.sym.includes(v) || (s.find || '').includes(v)).map(s => s.sym)) : null;
      applyHL();
    },
    pin(syms) { pinned = syms && syms.length ? new Set(syms) : null; update(); },
    clear() { pinned = null; searchSet = null; hover = null; update(); },
    destroy() { alive = false; cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); root.innerHTML = ''; },
    get alive() { return alive; },
  };
}
