/* Copied from the 'ajay portfolio' dashboard for the local v2 'New look'; small patches marked [v2]. */
/* =====================================================================================
   Welcome screen ("cover"). Layers, back to front:
     .sp-board   two canvases of LED-style ticker text, painted once, tilted in 3D by CSS
                 and scrolled by a CSS animation (no per-frame work)
     .sp-tint    colour wash that follows the time of day (morning / day / evening / night)
     sp-main     drifting chart lines + the "rain" of your holdings + ripples + ticker tape + frame
     sp-bokeh    the biggest falling names, drawn on a canvas at 14% resolution so the browser's
                 upscaling blurs them for free (a depth-of-field effect with no filter cost)
     .sp-vig     vignette
     sp-dawn     sun (or moon) that rises once the hiker reaches the top
     sp-trail    the gold rising path, painted once; revealed by animating clip-path
     sp-walker   a small 192×224 canvas with the hiker, moved with translate3d each frame
   Rain: each name is a holding; its colour is today's move, its speed grows with the size of the
   move, the front layer cycles through every holding so nothing is left out, the back layers pick
   names weighted by √weight. The pointer adds parallax and a hover card.
   Budget: deterministic seeded randomness (Park–Miller) so the scene is the same every visit;
   frames drop to ~8 fps after 30 s without input; a frame-time budget switches to a lighter mode
   on slow machines; nothing runs while the tab is hidden; prefers-reduced-motion gets a still.
   Privacy: an optional password (salted SHA-256 in localStorage). It hides the screen on this
   browser; it does not encrypt anything.
   ===================================================================================== */
'use strict';
const SPL = {on: false, raf: 0, stars: [], drops: [], lines: [], rip: [], hover: null, mx: -1, my: -1, px: 0, t: 0};
const C_UP = '#58E0AE', C_DN = '#FF7C88', C_FLAT = '#A9B4C6', C_GOLD = '#E7C98B', C_CY = '#46C8F5', C_OR = '#FF8E4D';
const MONO = '"SF Mono",SFMono-Regular,Consolas,Menlo,"DejaVu Sans Mono",monospace';
const QUIET_MS = 30000;
let splSeed = 1;
const rnd = () => (splSeed = (splSeed * 16807) % 2147483647) / 2147483647;

function splPeriod(h) { return h < 5 || h >= 19 ? 'night' : h < 10 ? 'morning' : h < 16 ? 'day' : 'evening'; }
function splTodayIST() { return istNow().toISOString().slice(0, 10); }

/* -------- frame-time budget: go "lite" when frames keep running long -------- */
function budget(limitMs) {
  // windows of ~1.2 s of frames: go lite when the average frame runs 1.5x over budget; come back only after
  // three healthy windows in a row (no flapping). reset() after idle / tab switch starts a fresh measure.
  let total = 0, count = 0, healthy = 0;
  return {light: false, reset() { total = count = healthy = 0; },
    sample(gap) {
      if (!gap || gap > 500) return;
      total += gap; count++;
      if (total < 1200) return;
      const avg = total / count; total = count = 0;
      if (avg > limitMs * 1.5) { this.light = true; healthy = 0; }
      else if (this.light && avg < limitMs * 1.16) { if (++healthy >= 3) { this.light = false; healthy = 0; } }
      else healthy = 0;
    }};
}

/* -------- markup -------- */
function splMarkup() {
  const el = document.getElementById('splash');
  el.innerHTML = `<div class="sp-board" aria-hidden="true"><canvas class="sp-back"></canvas><canvas class="sp-strip"></canvas><canvas class="sp-strip"></canvas></div>
    <div class="sp-tint"></div>
    <canvas class="sp-main" aria-hidden="true"></canvas><canvas class="sp-bokeh" aria-hidden="true"></canvas><div class="sp-vig"></div>
    <canvas class="sp-dawn" aria-hidden="true"></canvas><canvas class="sp-trail" aria-hidden="true"></canvas><canvas class="sp-walker" aria-hidden="true"></canvas>
    <div class="sp-top"><b></b><span></span></div>
    <div class="sp-fig"><div class="l">Niveshaay baskets</div><div class="v">—</div><div class="d"></div>
      <div class="lg"><i style="background:${C_UP}"></i>up today <i style="background:${C_DN}"></i>down <i style="background:${C_FLAT}"></i>flat · each falling name is a holding, bigger = larger weight · hover one for its price</div></div>
    <form class="sp-lock" autocomplete="off"><div class="l" id="spLbl">Welcome</div>
      <div class="row" id="spOpenRow"><button type="submit" class="sp-open">Open the dashboard <span>→</span></button></div>
      <div class="row" id="spPwRow" hidden><input class="sp-pw" id="spPw" type="password" placeholder="Password"><button type="submit" class="sp-go" aria-label="Enter">→</button></div>
      <div class="row" id="spPw2Row" hidden style="margin-top:8px"><input class="sp-pw" id="spPw2" type="password" placeholder="Repeat password"></div>
      <div class="msg" id="spMsg">Press Enter or click anywhere to continue.</div>
      <div class="links"><button type="button" class="lk" id="spSet">Lock with a password</button><button type="button" class="lk" id="spForgot" hidden>Forgot password</button><button type="button" class="lk" id="spSkip" hidden>Skip</button></div></form>
    <div class="sp-tip" hidden></div>`;
  return el;
}

/* -------- scene building -------- */
function splBuild() {
  splSeed = 20261218;
  SPL.lines = [];
  for (let i = 1; i < 11; i += 2) {   // five background "chart" traces at different depths
    const pts = []; let v = 0.5;
    for (let k = 0; k < 140; k++) { v += (rnd() - 0.5) * 0.07 + (0.5 - v) * 0.02; pts.push(v); }
    SPL.lines.push({pts, y: 0.12 + i * 0.075, amp: 0.07 + rnd() * 0.1, speed: 0.4 + rnd() * 0.9, off: rnd(), depth: 0.2 + (i % 6) * 0.14});
  }
  SPL.candles = []; let v = 0.5;
  for (let k = 0; k < 90; k++) { const o = v; v += (rnd() - 0.5) * 0.09 + (0.5 - v) * 0.03; SPL.candles.push([o, v, Math.max(o, v) + rnd() * 0.03, Math.min(o, v) - rnd() * 0.03]); }
  // pre-rendered sprites: a fading tail and a soft glow per colour
  const tail = c => { const cv = document.createElement('canvas'); cv.width = 4; cv.height = 128; const x = cv.getContext('2d'), g = x.createLinearGradient(0, 0, 0, 128); g.addColorStop(0, c + '00'); g.addColorStop(1, c + 'cc'); x.fillStyle = g; x.fillRect(0, 0, 4, 128); return cv; };
  const glow = c => { const cv = document.createElement('canvas'); cv.width = cv.height = 96; const x = cv.getContext('2d'), g = x.createRadialGradient(48, 48, 0, 48, 48, 48); g.addColorStop(0, c + '66'); g.addColorStop(.5, c + '22'); g.addColorStop(1, c + '00'); x.fillStyle = g; x.fillRect(0, 0, 96, 96); return cv; };
  SPL.tail = {}; SPL.glow = {}; [C_UP, C_DN, C_FLAT].forEach(c => { SPL.tail[c] = tail(c); SPL.glow[c] = glow(c); });
}

/* LED ticker wall: a few 960-px tiles of random quote text, reused with offsets */
function splBoard() {
  let sd = 4242; const r = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
  const sizes = [13, 14, 13, 15, 13, 14, 13, 16, 13, 14], cols = ['#FF8F33', '#F3F7FF', '#7FB2FF', '#FFB35C', '#F3F7FF', '#5F98F5'];
  const tiles = SPL.tiles || (SPL.tiles = []);
  const tile = fs => {
    const c = document.createElement('canvas'); c.width = 960; c.height = Math.round(fs * 1.28);
    const x = c.getContext('2d'), h = c.height; x.font = `700 ${fs}px ${MONO}`; x.textBaseline = 'middle'; let p = 0;
    while (p < c.width - fs * 2) {
      const m = [90, 900, 4000][Math.floor(r() * 3)], val = 10 + r() * m, ch = (r() - 0.48) * 5, up = ch >= 0, col = cols[Math.floor(r() * cols.length)];
      if (r() < 0.5) { const lb = ['VOL', 'HI', 'LO', 'BID', 'ASK', 'OPEN', 'LTP', 'CHG', 'AVG', 'OI'][Math.floor(r() * 10)]; x.fillStyle = 'rgba(127,178,255,.55)'; x.fillText(lb, p, h / 2); p += x.measureText(lb).width + fs * .45; }
      if (r() < 0.22) { for (let k = 0; k < 7; k++) { const bh = (0.2 + r() * 0.75) * fs * 0.9; x.fillStyle = r() < .5 ? 'rgba(127,178,255,.6)' : 'rgba(255,143,51,.6)'; x.fillRect(p + k * fs * .28, h / 2 + fs * .42 - bh, fs * .18, bh); } p += fs * 2.3; }
      const a = val >= 1000 ? val.toFixed(1) : val.toFixed(2), b = (up ? '+' : '−') + Math.abs(ch).toFixed(2) + '%';
      x.fillStyle = col; x.fillText(a, p, h / 2); p += x.measureText(a).width + fs * .45; x.fillText(b, p, h / 2); p += x.measureText(b).width + fs * .3;
      x.fillStyle = up ? '#7FB2FF' : '#FF8F33'; x.beginPath(); const tw = fs * .5, ty = h / 2;
      if (up) { x.moveTo(p, ty + tw / 2); x.lineTo(p + tw, ty + tw / 2); x.lineTo(p + tw / 2, ty - tw / 2); } else { x.moveTo(p, ty - tw / 2); x.lineTo(p + tw, ty - tw / 2); x.lineTo(p + tw / 2, ty + tw / 2); }
      x.fill(); p += tw + fs * .7;
    }
    return c;
  };
  SPL.wall = []; let y = -18, i = 0;
  while (y < SPL.H && i < 200) { const k = i % sizes.length, c = tiles[k] || (tiles[k] = tile(sizes[k])); SPL.wall.push({c, y, a: .66 + (i % 3) * .1, o: r() * c.width}); y += c.height; i++; }
}

/* background paint (once per size): gradient, LED strips, a big soft candle chart */
function splBackdrop() {
  const {gb, W, H} = SPL;
  const bg = gb.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#020818'); bg.addColorStop(.55, '#06204F'); bg.addColorStop(1, '#030C24');
  gb.globalCompositeOperation = 'source-over'; gb.globalAlpha = 1; gb.fillStyle = bg; gb.fillRect(0, 0, W, H);
  const strips = Array.from(SPL.el.querySelectorAll('.sp-strip'), cv => {   // each strip is one tile wider, so the CSS loop is seamless
    const k = .75; cv.width = Math.ceil((W + 960) * k); cv.height = Math.ceil(H * k);
    const g = cv.getContext('2d'); g.setTransform(cv.width / (W + 960), 0, 0, cv.height / H, 0, 0); return g; });
  SPL.wall.forEach(({c, y, a, o}, i) => { const g = strips[i % 2]; g.globalAlpha = a * .77; for (let x = Math.round(o) - c.width; x < W + c.width; x += c.width) g.drawImage(c, x, y); });
  gb.globalCompositeOperation = 'lighter';
  const n = SPL.candles.length, cw = Math.max(26, W / 34), base = H * .4, amp = H;
  for (let k = 0; k < 37; k++) {
    const c = SPL.candles[(30 + k) % n], x = k * cw, up = c[1] >= c[0], col = up ? C_CY : C_OR;
    const yo = base - (c[0] - .5) * amp, yc = base - (c[1] - .5) * amp, yh = base - (c[2] - .5) * amp, yl = base - (c[3] - .5) * amp;
    const bx = x + cw * .28, bw = cw * .44, by = Math.min(yo, yc), bh = Math.max(4, Math.abs(yc - yo));
    gb.globalAlpha = .1; gb.fillStyle = col; gb.fillRect(bx - 7, by - 7, bw + 14, bh + 14); gb.globalAlpha = .55; gb.fillRect(x + cw * .5 - 1, yh, 2, yl - yh); gb.globalAlpha = .8; gb.fillRect(bx, by, bw, bh);
  }
  gb.globalAlpha = 1; gb.globalCompositeOperation = 'source-over';
}

/* the gold path (painted once) + the sun/moon canvas anchored to its end */
function splTrail() {
  const {W, H, trail} = SPL, g = trail.getContext('2d'), dpr = Math.min(devicePixelRatio || 1, 1.5);
  trail.width = Math.round(W * dpr); trail.height = Math.round(H * dpr); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const k = Math.min(1.55, Math.max(.85, H / 620), W / 375), scale = Math.min(2, devicePixelRatio || 1);
  SPL.walker.width = 192 * scale; SPL.walker.height = 224 * scale;
  if (!SPL.rise) {   // a rising, gently noisy curve, smoothed with a triangular kernel
    let sd = 4242; const r = () => (sd = (sd * 16807) % 2147483647) / 2147483647, n = 220, a = []; let w = 0;
    for (let i = 0; i < n; i++) { const u = i / (n - 1); w = w * .9 + (r() - .5) * .02; a.push(Math.pow(u, 1.22) + w * Math.sin(Math.PI * u) * 1.6 + .022 * Math.sin(u * 21) * Math.sin(Math.PI * u) + .012 * Math.sin(u * 47 + 1) * Math.sin(Math.PI * u)); }
    SPL.rise = a.map((v, i) => { if (!i || i === n - 1) return v; let y = 0; for (let d = -4; d <= 4; d++) y += a[Math.max(0, Math.min(n - 1, i + d))] * (5 - Math.abs(d)); return y / 25; });
  }
  const panelTop = SPL.el.querySelector('.sp-lock').getBoundingClientRect().top || H * .75;
  const y0 = Math.max(100, H * .23), bottom = Math.min(H * .65, panelTop - 28), f = SPL.rise, hh = Math.max(24, bottom - y0), xw = Math.max(1, W - 34), m = f.length - 1;
  const X = i => i / m * xw, Y = v => y0 + (1 - v) * hh;
  const height = x => { const q = Math.max(0, Math.min(m, x / xw * m)), i = Math.min(m - 1, Math.floor(q)); return Y(f[i] + (f[i + 1] - f[i]) * (q - i)); };
  SPL.track = {height, xw, k, scale, altitude: Math.max(20, Math.min(49 * k, y0 - 96))};
  // sky: sunrise colours by time of day, or a moon with craters and stars at night
  const sun = SPL.dawn, r = Math.min(16, 12 * k); SPL.sun = null; sun.width = 1120; sun.height = 680; sun.style.top = (height(xw) - 170) + 'px';
  const sky = sun.getContext('2d'); sky.setTransform(2, 0, 0, 2, 2 * (560 - 68), 2 * 170);
  const glowE = (rx, ry, cs) => { sky.save(); sky.scale(rx, ry); const gr = sky.createRadialGradient(0, 0, 0, 0, 0, 1); cs.forEach((c, i) => gr.addColorStop(i / (cs.length - 1), c)); sky.fillStyle = gr; sky.fillRect(-1, -1, 2, 2); sky.restore(); };
  if (SPL.period === 'night') {
    glowE(370, 157, ['#93beff88', '#637ace3f', '#3938741b', '#1b254000']); glowE(89, 89, ['#cdf1ffa8', '#649cdb55', '#6793ff00']);
    sky.fillStyle = '#f1f8ff'; sky.beginPath(); sky.arc(0, 0, r, 0, 7); sky.fill(); sky.fillStyle = '#c5d9ed';
    for (const [x, y, s] of [[-.42, .08, .23], [.35, -.31, .17], [.2, .57, .12]]) { sky.beginPath(); sky.arc(r * x, r * y, r * s, 0, 7); sky.fill(); }
    for (let i = 1; i <= 36; i++) { sky.fillStyle = i % 3 ? '#dbeaff80' : '#fffceec0'; sky.beginPath(); sky.arc(-(i * 71 % 460), i * 37 % 184 - 98, .45 + i % 4 * .19, 0, 7); sky.fill(); }
  } else {
    const warm = SPL.period === 'evening', day = SPL.period === 'day';
    glowE(456, 170, day ? ['#ffeab682', '#a5dbff40', '#9fd8fc19', '#88bcff00'] : warm ? ['#ff983fc0', '#ed664568', '#ce3c5230', '#ed525000'] : ['#ffad59a8', '#ef8c5345', '#eb63641b', '#ed525000']);
    glowE(235, 22, ['#ffd189af', '#fdaa5d3b', '#fa784500']); glowE(76, 76, ['#fff8d9', warm ? '#ff714980' : '#ffae5b80', '#ff9a3c00']); glowE(r, r, ['#fffef2', '#fff6c8', '#ffdf97', '#ffdf9700']);
  }
  // the path: three strokes (wide faint, medium, fine bright) with additive blending, then a soft fill below
  g.globalCompositeOperation = 'lighter'; g.beginPath();
  for (let i = 0; i <= m; i++) i ? g.lineTo(X(i), Y(f[i])) : g.moveTo(X(i), Y(f[i]));
  g.lineJoin = 'round'; g.globalAlpha = .1; g.strokeStyle = C_GOLD; g.lineWidth = 12; g.stroke(); g.globalAlpha = .22; g.lineWidth = 5; g.stroke(); g.globalAlpha = 1; g.strokeStyle = '#FFF4DC'; g.lineWidth = 1.5; g.stroke();
  g.lineTo(X(m), y0 + hh + 60); g.lineTo(0, y0 + hh + 60); g.closePath();
  const ag = g.createLinearGradient(0, y0, 0, y0 + hh + 60); ag.addColorStop(0, 'rgba(231,201,139,.10)'); ag.addColorStop(1, 'rgba(231,201,139,0)'); g.fillStyle = ag; g.fill();
}

/* the hiker: walks the path in ~6.4 s with eased start/stop, then lifts binoculars at the top */
function splClimb(t) {
  const {height: LY, xw, k, scale} = SPL.track, {walker, trail, still} = SPL, g = walker.getContext('2d');
  const dur = 6.4, u = still ? 1 : Math.min(1, t / dur);
  const dawn = still ? 1 : Math.min(1, Math.max(0, (t - dur + 1.15) / 3.15)), sunK = dawn * dawn * (3 - 2 * dawn);
  if (SPL.sun !== sunK) { SPL.sun = sunK; SPL.dawn.style.opacity = sunK; SPL.dawn.style.transform = 'translateY(' + (5 - SPL.track.altitude * sunK) + 'px)'; }
  const ramp = .12, dist = v => v < ramp ? v * v / (2 * ramp) : v - ramp / 2;
  const reveal = u < .5 ? dist(u) / (1 - ramp) : 1 - dist(1 - u) / (1 - ramp);
  const lead = Math.min(34 * k, xw * .095), bx = 27 * k + (xw - lead - 27 * k) * reveal, by = LY(bx), ex = bx + lead, ey = LY(ex), pu = still ? 1 : .6 + .4 * Math.sin(t * 3);
  trail.style.clipPath = 'inset(0 ' + Math.max(0, SPL.W - ex) + 'px 0 0)';
  walker.style.transform = 'translate3d(' + (bx - 64) + 'px,' + (by - 148) + 'px,0)';
  g.setTransform(scale, 0, 0, scale, 0, 0); g.clearRect(0, 0, 192, 224); g.translate(64 - bx, 148 - by); g.globalAlpha = 1;
  g.fillStyle = '#FFF4DC'; g.beginPath(); g.arc(ex, ey, 3 + pu * 2, 0, 6.283); g.fill(); g.globalAlpha = .2; g.fillStyle = C_GOLD; g.beginPath(); g.arc(ex, ey, 11 + pu * 9, 0, 6.283); g.fill();
  const walking = u < 1, stride = Math.min(1, u * 12, (1 - u) * 12), cycles = Math.max(7, Math.min(15, Math.round(xw / (78 * k))));
  const ph = reveal * Math.PI * 2 * cycles, sw = Math.sin(ph) * stride, bob = (1 - Math.cos(ph * 2)) * 1.15 * stride + (still ? 0 : Math.sin(t * 1.4) * .35);
  const hip = [bx, by - (21 + bob) * k], sh = [bx + (3 + 3 * stride) * k, hip[1] - 18 * k], hd = [sh[0] + 3 * k, sh[1] - 7.5 * k];
  const boot = side => { const x = bx + k * (side * 6 * (1 - stride) + side * 10 * sw), gr = Math.max(by - 10 * k, Math.min(by + 10 * k, LY(x))), swing = Math.max(0, side * Math.cos(ph)); return [x, gr - k * 7 * stride * swing * swing]; };
  const knee = ft => { const dx = ft[0] - hip[0], dy = ft[1] - hip[1], len = Math.max(1, Math.hypot(dx, dy)), bend = Math.sqrt(Math.max(0, (12.5 * k) ** 2 - len * len / 4)); return [hip[0] + dx / 2 + dy * bend / len, hip[1] + dy / 2 - dx * bend / len]; };   // two-bone IK
  const fb = boot(-1), ff = boot(1), kb = knee(fb), kf = knee(ff);
  const reach = still ? 1 : Math.max(0, Math.min(1, (t - dur - .56) / .85)), lift = reach * reach * (3 - 2 * reach);
  const th = -.26 + (walking || still ? 0 : .3 * lift * Math.sin(t * .9)), dx = Math.cos(th), dy = Math.sin(th);
  const eye = [hd[0] + 3.6 * k, hd[1] - .4 * k], tip = [eye[0] + dx * 10 * k, eye[1] + dy * 10 * k], mix = (a, b) => a + (b - a) * lift;
  const hand = [mix(sh[0] + (7 - 10 * sw) * k, eye[0] + dx * 5 * k), mix(sh[1] + 12 * k, eye[1] + dy * 5 * k + 2 * k)], elb = [sh[0] + mix(2 - 6 * sw, 7.5) * k, sh[1] + mix(8, 3.5) * k];
  const path = pts => { g.beginPath(); pts.forEach((q, i) => i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1])); };
  const seg = (pts, w, col) => { path(pts); g.strokeStyle = 'rgba(5,8,22,.92)'; g.lineWidth = (w + 2.2) * k; g.stroke(); g.strokeStyle = col; g.lineWidth = w * k; g.stroke(); };   // dark outline then colour
  const dot = (x, y, r, col) => { g.beginPath(); g.arc(x, y, (r + 1.1) * k, 0, 6.283); g.fillStyle = 'rgba(5,8,22,.92)'; g.fill(); g.beginPath(); g.arc(x, y, r * k, 0, 6.283); g.fillStyle = col; g.fill(); };
  const JACKET = '#E2572B', KHAKI = '#CDAA6E', BOOT = '#6B3F22', PACK = '#2F7F5C', ROLL = '#E8C98A', SKIN = '#F2C9A0', HAT = '#9A6630', SCARF = '#2D74E0';
  g.save(); g.globalCompositeOperation = 'source-over'; g.globalAlpha = Math.min(1, t * 5); g.lineCap = 'round'; g.lineJoin = 'round';
  seg([hip, kb, fb], 3.9, KHAKI); seg([fb, [fb[0] + 3.6 * k, fb[1]]], 3.6, BOOT);
  seg([hip, kf, ff], 3.9, KHAKI); seg([ff, [ff[0] + 3.6 * k, ff[1]]], 3.6, BOOT);
  const wind = t * 4.4 + .4 * Math.sin(t * 1.8), fl = still ? 0 : Math.sin(wind), endW = still ? 0 : Math.sin(wind - .95) + .3 * Math.sin(wind * 2 - .7), nk = [sh[0] + 1.2 * k, sh[1] - 2.2 * k];
  seg([nk, [nk[0] - 6 * k, nk[1] + (1 + 1.2 * fl) * k], [nk[0] - 11.5 * k, nk[1] + (2.1 + 2.5 * endW) * k]], 2.3, SCARF);
  seg([[sh[0] - 4.4 * k, sh[1] + 3.4 * k], [hip[0] - 4.8 * k, hip[1] - 6 * k]], 8, PACK);
  seg([[sh[0] - 6.6 * k, sh[1] - 1.2 * k], [sh[0] - 1.6 * k, sh[1] - 2.2 * k]], 4.2, ROLL);
  seg([hip, sh], 6.2, JACKET);
  seg([[hip[0] - 2.6 * k, hip[1] - 1.2 * k], [hip[0] + 2.8 * k, hip[1] - 2 * k]], 1.6, BOOT);
  seg([[sh[0] - k, sh[1] + 2 * k], [hip[0] - 1.6 * k, hip[1] - 7 * k]], 1.3, ROLL);
  dot(hd[0], hd[1], 4.6, SKIN);
  seg([[hd[0] - 6.8 * k, hd[1] - 2.4 * k], [hd[0] + 7.6 * k, hd[1] - 3.2 * k]], 2, HAT);
  g.beginPath(); g.ellipse(hd[0] + .2 * k, hd[1] - 3.4 * k, 4.9 * k, 4.4 * k, -.06, Math.PI, 0); g.closePath(); g.lineWidth = 2.2 * k; g.strokeStyle = 'rgba(5,8,22,.92)'; g.stroke(); g.fillStyle = HAT; g.fill();
  seg([[hd[0] - 4.4 * k, hd[1] - 4 * k], [hd[0] + 4.8 * k, hd[1] - 4.6 * k]], 1.3, C_GOLD);
  if (lift > .6) { g.globalAlpha = Math.min(1, t * 5) * (lift - .6) / .4; g.lineCap = 'butt'; seg([eye, tip], 4.4, '#232838'); seg([[tip[0] - dx * 2.6 * k, tip[1] - dy * 2.6 * k], tip], 6, '#C9A45A');
    g.beginPath(); g.arc(tip[0] + dx * .5 * k, tip[1] + dy * .5 * k, (1.6 + .8 * Math.max(0, Math.sin(t * 1.9))) * k, 0, 6.283); g.fillStyle = '#FFF4DC'; g.fill(); g.lineCap = 'round'; g.globalAlpha = Math.min(1, t * 5); }
  seg([sh, elb, hand], 3.3, JACKET); dot(hand[0], hand[1], 1.7, SKIN);
  g.restore();
}

/* -------- data: holdings become falling names -------- */
function splStars(f) {
  const hs = (f.holdings || []).filter(h => h.value > 0 && h.price > 0).sort((a, b) => b.wt - a.wt);
  if (!hs.length) return;
  // interleave biggest weights with biggest movers so a sharp fall is as visible as a rally
  const movers = hs.filter(h => h.dayPct).sort((a, b) => Math.abs(b.dayPct) - Math.abs(a.dayPct)), ranked = new Set();
  hs.forEach((h, i) => { ranked.add(h); if (movers[i]) ranked.add(movers[i]); });
  SPL.stars = Array.from(ranked, h => ({h, t: h.ticker, w: h.wt || 0, d: h.dayPct || 0, ind: h.sector,
    detail: '₹' + px(h.price) + '  ·  ' + ((h.wt || 0) * 100).toFixed(1) + '%', p: (h.dayPct >= 0 ? '+' : '−') + Math.abs((h.dayPct || 0) * 100).toFixed(1) + '%',
    col: Math.abs(h.dayPct || 0) < 0.0005 ? C_FLAT : h.dayPct > 0 ? C_UP : C_DN}));
  splSeed = 20261218 + hs.length; splDrops();
}
function splDrops() {
  SPL.drops = [];
  const W = SPL.W, H = SPL.H, toks = SPL.stars, small = W < 800; if (!toks.length) return;
  const tot = toks.reduce((a, x) => a + Math.sqrt(x.w || .01), 0);
  const pick = () => { let r = rnd() * tot; for (const x of toks) { r -= Math.sqrt(x.w || .01); if (r <= 0) return x; } return toks[0]; };
  const mk = (L, i, n) => { const tk = L === 2 ? toks[i % toks.length] : pick();
    return {tk, layer: L, x: (i + .15 + rnd() * .7) / n * W, y: SPL.still ? rnd() * (H - 60) : -rnd() * Math.min(350, 45 * n), v: [22, 52, 92, 150][L] * (.75 + rnd() * .6) * (1 + Math.min(.9, Math.abs(tk.d) * 12))}; };
  const c = toks.length, n = [0, Math.min(small ? 10 : 20, Math.floor(c * .8)), Math.min(small ? 6 : 12, c), Math.min(small ? 1 : 3, Math.floor(c / 8))];
  for (let L = 1; L < 4; L++) for (let i = 0; i < n[L]; i++) SPL.drops.push(mk(L, i, n[L]));
}

/* -------- per frame -------- */
function splFrame(tm) {
  if (!SPL.on || SPL.leaving || document.hidden) { SPL.raf = 0; return; }
  SPL.raf = requestAnimationFrame(splFrame);
  const idle = tm - SPL.lastInput >= QUIET_MS;
  if (idle !== SPL.idle) { SPL.idle = idle; SPL.el.classList.toggle('idle', idle); SPL.budget.reset(); }
  const gap = SPL.last ? Math.max(0, tm - SPL.last) : 0;
  if (idle && SPL.last && gap < 120) return;   // idle: ~8 fps
  if (!idle && !SPL.still) SPL.budget.sample(gap);
  if (SPL.lite !== SPL.budget.light) { SPL.lite = SPL.budget.light; SPL.el.classList.toggle('lite', SPL.lite); }
  SPL.last = tm; SPL.t += Math.min(idle ? 150 : 34, gap) / 1000;
  splClimb(SPL.still ? 9 : SPL.t);
  const interval = idle ? 240 : SPL.drops.length ? (SPL.lite ? 48 : 30) : (SPL.lite ? 95 : 48);   // market layer runs at its own, lower rate
  if (SPL.mLast && tm - SPL.mLast < interval) return;
  const g = SPL.g, gk = SPL.gk, W = SPL.W, H = SPL.H, still = SPL.still, t = still ? 0 : SPL.t;
  const dt = Math.min(idle ? .12 : .055, (tm - (SPL.mLast || tm)) / 1000); SPL.mLast = tm;
  SPL.px += ((SPL.mx < 0 ? 0 : SPL.mx / W - .5) - SPL.px) * .05;   // eased parallax
  g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, W, H); if (!SPL.lite) gk.clearRect(0, 0, W, H);
  g.globalCompositeOperation = 'lighter';
  for (const L of SPL.lines) {
    const n = L.pts.length, ph = still ? L.off * n : t * L.speed * 3 + L.off * n, i0 = Math.floor(ph), fr = ph - i0, span = 70, step = W / (span - 2), y0 = L.y * H, amp = L.amp * H;
    const up = L.pts[(i0 + span - 1) % n] <= L.pts[i0 % n], col = up ? C_UP : C_DN;
    g.beginPath(); for (let k = 0; k < span; k++) { const v = L.pts[(i0 + k) % n], x = (k - fr) * step - SPL.px * 40 * L.depth, y = y0 + (v - .5) * amp * 2; k ? g.lineTo(x, y) : g.moveTo(x, y); }
    g.globalAlpha = .16 + L.depth * .22; g.strokeStyle = col; g.lineWidth = 1 + L.depth; g.stroke();
    g.lineTo(W + 40, H); g.lineTo(-40, H); g.closePath(); const fg = g.createLinearGradient(0, y0 - amp, 0, y0 + amp * 2.2); fg.addColorStop(0, col + '26'); fg.addColorStop(1, col + '00'); g.globalAlpha = .35 * L.depth; g.fillStyle = fg; g.fill();
  }
  let hov = null, best = 1e9; const floor = H - 58;
  for (const d of SPL.drops) {
    if ((SPL.lite || idle) && d.layer === 3) continue;
    const L = d.layer, fs = [0, 15, 22, 84][L], held = d === SPL.hover, gg = L === 3 ? gk : g;
    if (!held && !still) d.y += d.v * dt;
    if (d.y > floor + (L === 2 ? 0 : L === 3 ? 260 : 40)) { if (L < 3 && !still) SPL.rip.push({x: d.x - SPL.px * [14, 34, 70, 150][L], t: tm, col: d.tk.col, big: L === 2}); d.y = -40 - rnd() * 200; d.x = rnd() * W; if (L !== 2) d.tk = SPL.stars[Math.floor(rnd() * SPL.stars.length)]; }
    const x = d.x - SPL.px * [14, 34, 70, 150][L], y = d.y, col = d.tk.col;
    gg.textAlign = 'center'; gg.textBaseline = 'alphabetic';
    if (L === 3) { gg.globalAlpha = .16; gg.font = `700 ${fs}px ${MONO}`; gg.fillStyle = col; gg.fillText(d.tk.t, x, y); continue; }
    const tl = [80, 120, 190][L] * (.7 + Math.min(1, d.v / 120));
    g.globalAlpha = [.55, .6, .85][L]; g.drawImage(SPL.tail[col], x - (L === 2 ? 1 : .5), y - fs - tl, L === 2 ? 2 : 1, tl);
    g.font = `${L === 2 ? 700 : 600} ${fs}px ${MONO}`;
    if (L === 2) { const gw = d.tk.t.length * fs * (held ? 1.55 : 1.25) + 40; g.globalAlpha = held ? 1 : .64; g.drawImage(SPL.glow[col], x - gw / 2, y - fs * .35 - gw * .3, gw, gw * .6); }
    g.globalAlpha = [.62, .55, 1][L]; g.fillStyle = L === 2 ? '#FFFFFF' : col; g.fillText(d.tk.t, x, y);
    g.font = `600 ${Math.round(fs * .62)}px ${MONO}`; g.fillStyle = col; g.fillText(d.tk.p, x, y + fs * .78);
    if (L === 2) { const ww = Math.max(6, Math.sqrt(d.tk.w) * 150); g.globalAlpha = .9; g.fillStyle = C_GOLD; g.fillRect(x - ww / 2, y + fs * 1.02, ww, 1); g.globalAlpha = .6; g.font = `500 ${Math.round(fs * .45)}px ${MONO}`; g.fillStyle = '#C9D2E0'; g.fillText(d.tk.detail, x, y + fs * 1.55); }
    const ddx = SPL.mx - x, ddy = SPL.my - (y - fs * .2), dd = ddx * ddx + ddy * ddy, hit = L === 2 ? 46 : 30;
    if (dd < hit * hit && dd < best) { best = dd; hov = d; d.sx = x; d.sy = y; d.fs = fs; }
  }
  SPL.rip = SPL.rip.filter(r => tm - r.t < 1100);   // landing ripples on a fine gold floor
  for (const r of SPL.rip) { const k = (tm - r.t) / 1100, rr = (r.big ? 60 : 30) * k; g.globalAlpha = (1 - k) * (r.big ? .8 : .45); g.strokeStyle = r.col; g.lineWidth = 1; g.beginPath(); g.ellipse(r.x, floor, rr, rr * .16, 0, 0, 6.283); g.stroke(); if (r.big) { g.beginPath(); g.ellipse(r.x, floor, rr * .55, rr * .09, 0, 0, 6.283); g.stroke(); } }
  g.globalAlpha = .5; g.fillStyle = C_GOLD; g.fillRect(0, floor, W, 1);
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
  // index tape (measured once, then scrolled)
  g.fillStyle = 'rgba(2,4,10,.82)'; g.fillRect(0, floor + 1, W, 58);
  const ix = SPL.indices || [];
  if (ix.length) { g.font = `500 11px ${MONO}`; g.textBaseline = 'middle'; g.textAlign = 'left';
    if (!SPL.tape) { let width = 0; const items = ix.map(q => { const label = q.label.toUpperCase() + '  ', price = inr(q.price, q.key === 'VIX' ? 2 : 0) + '  ', change = spct(q.dayPct), a = g.measureText(label).width, b = a + g.measureText(price).width, w = b + g.measureText(change).width + 56; width += w; return {label, price, change, a, b, w, col: q.dayPct == null ? C_FLAT : q.dayPct >= 0 ? C_UP : C_DN}; }); SPL.tape = {items, width}; }
    const {items, width} = SPL.tape; let x = -(t * 38 % width); const yy = floor + 30;
    for (let i = 0; x < W; i++) { const q = items[i % items.length]; if (x + q.w > 0) { g.globalAlpha = .55; g.fillStyle = C_GOLD; g.fillText(q.label, x, yy); g.globalAlpha = .9; g.fillStyle = '#E9EEF6'; g.fillText(q.price, x + q.a, yy); g.fillStyle = q.col; g.fillText(q.change, x + q.b, yy); g.globalAlpha = .3; g.fillStyle = C_GOLD; g.fillRect(x + q.w - 30, yy - 1, 3, 3); } x += q.w; } }
  // hairline frame with corner ticks
  g.globalAlpha = .35; g.strokeStyle = C_GOLD; g.lineWidth = 1; const mm = 18; g.strokeRect(mm + .5, mm + .5, W - 2 * mm - 1, H - 2 * mm - 1); g.globalAlpha = .9;
  for (const [cx, cy, sx, sy] of [[mm, mm, 1, 1], [W - mm, mm, -1, 1], [mm, H - mm, 1, -1], [W - mm, H - mm, -1, -1]]) { g.beginPath(); g.moveTo(cx + .5, cy + sy * 14 + .5); g.lineTo(cx + .5, cy + .5); g.lineTo(cx + sx * 14 + .5, cy + .5); g.stroke(); }
  g.globalAlpha = 1;
  if (hov !== SPL.hover) { SPL.hover = hov; splTip(); }
  if (SPL.hover) { const d = SPL.hover, w = d.tk.t.length * d.fs * .62 + 22; g.strokeStyle = 'rgba(255,255,255,.8)'; g.strokeRect(Math.round(d.sx - w / 2) + .5, Math.round(d.sy - d.fs - 8) + .5, w, d.fs * 1.9 + 14); }
  if (still) { cancelAnimationFrame(SPL.raf); SPL.raf = 0; }
}
function splTip() {
  const tip = SPL.el.querySelector('.sp-tip'), d = SPL.hover;
  if (!d) { tip.hidden = true; return; }
  const h = d.tk.h;
  tip.innerHTML = `<b>${esc(h.name)}</b>${esc(d.tk.ind || '')} · ${pct(h.wt)} ${window.V2_SHARE || 'of fund'} · <span class="${h.dayPct >= 0 ? 'up' : 'dn'}">${spct(h.dayPct)} today</span>`;
  tip.style.left = d.sx + 'px'; tip.style.top = (d.sy - d.fs - 16) + 'px'; tip.hidden = false;
}
function splSize() {
  const dpr = Math.min(1.25, devicePixelRatio || 1, Math.sqrt(1600000 / (innerWidth * innerHeight)));
  SPL.W = innerWidth; SPL.H = innerHeight; splBoard();
  for (const [cv, g, k] of [[SPL.cv, SPL.g, dpr], [SPL.cvb, SPL.gb, .8], [SPL.cvk, SPL.gk, .14]]) { cv.width = SPL.W * k; cv.height = SPL.H * k; g.setTransform(k, 0, 0, k, 0, 0); }
  SPL.tape = null; SPL.mLast = 0; splBackdrop(); splTrail(); splClimb(SPL.still ? 9 : SPL.t); splKick();
}
function splKick() { if (SPL.on && !SPL.leaving && !document.hidden && !SPL.raf) SPL.raf = requestAnimationFrame(splFrame); }

/* -------- password (privacy screen only) -------- */
async function splHash(pw, salt) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + '|' + pw));
  return Array.from(new Uint8Array(b)).map(x => x.toString(16).padStart(2, '0')).join('');
}
function splUi(mode, msg, bad) {   // mode: open | unlock | create
  SPL.mode = mode;
  const $s = id => SPL.el.querySelector(id);
  $s('#spOpenRow').hidden = mode !== 'open'; $s('#spPwRow').hidden = mode === 'open'; $s('#spPw2Row').hidden = mode !== 'create';
  $s('#spSet').hidden = mode !== 'open'; $s('#spForgot').hidden = mode !== 'unlock'; $s('#spSkip').hidden = mode !== 'create';
  const who = (S.settings.owner || '').split(' ')[0];
  $s('#spLbl').textContent = mode === 'open' ? 'Welcome' + (who ? ', ' + who : '') : mode === 'unlock' ? 'Password' : 'Create a password';
  const m = $s('#spMsg'); m.textContent = msg || (mode === 'open' ? 'Press Enter or click anywhere to continue.' : mode === 'create' ? 'Choose a password for this browser. You will be asked for it each time the dashboard opens.' : ''); m.classList.toggle('bad', !!bad);
  if (bad) { const f = $s('.sp-lock'); f.classList.remove('shake'); void f.offsetWidth; f.classList.add('shake'); }
  if (mode !== 'open') setTimeout(() => $s('#spPw').focus({preventScroll: true}), 30); else $s('.sp-open').focus({preventScroll: true});
}
async function splSubmit() {
  const pw = SPL.el.querySelector('#spPw').value;
  if (SPL.mode === 'open') return splEnter();
  if (SPL.mode === 'create') {
    if (pw.length < 4) return splUi('create', 'Use at least 4 characters.', true);
    if (pw !== SPL.el.querySelector('#spPw2').value) return splUi('create', 'The two entries do not match.', true);
    const salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('pf_lock', JSON.stringify({salt, hash: await splHash(pw, salt)})); return splEnter();
  }
  let rec = null; try { rec = JSON.parse(localStorage.getItem('pf_lock')); } catch (e) {}
  SPL.el.querySelector('#spPw').value = '';
  if (rec && rec.hash === await splHash(pw, rec.salt)) splEnter(); else splUi('unlock', 'That is not the password.', true);
}

/* -------- open / close -------- */
function splEnter() {
  if (!SPL.on || SPL.leaving) return;
  localStorage.setItem('pf_splash_seen', splTodayIST());
  SPL.leaving = true; SPL.el.classList.add('out'); SPL.el.querySelector('.sp-tip').hidden = true;
  cancelAnimationFrame(SPL.raf); SPL.raf = 0;
  setTimeout(splClose, SPL.still ? 150 : 650);
}
function splClose() {
  SPL.on = false; SPL.leaving = false; clearInterval(SPL.poll);
  setTimeout(() => document.dispatchEvent(new Event('splashclosed')), 0);
  document.documentElement.classList.remove('splash-on');
  SPL.el.classList.remove('out', 'in');
  for (const cv of SPL.el.querySelectorAll('canvas')) { cv.width = 1; cv.height = 1; }   // free the big backing stores
  SPL.tape = null; SPL.drops = []; SPL.stars = [];
}
function splText() {
  const s = istStamp(); SPL.el.querySelector('.sp-top span').textContent = s.date + ' · ' + s.time + ' IST';
  const p = splPeriod(s.hour); if (p !== SPL.period) { SPL.period = p; SPL.el.dataset.sky = p; if (SPL.track) { splTrail(); splClimb(SPL.t); } }
}
async function showSplash(force) {
  const mode = (S.settings && S.settings.splash) || 'daily', locked = !!localStorage.getItem('pf_lock');
  if (!force && !locked && (mode === 'never' || (mode === 'daily' && localStorage.getItem('pf_splash_seen') === splTodayIST()))) { document.documentElement.classList.remove('splash-on'); return; }
  if (SPL.on) return;
  const el = SPL.el = splMarkup();
  SPL.cv = el.querySelector('.sp-main'); SPL.g = SPL.cv.getContext('2d'); SPL.cvb = el.querySelector('.sp-back'); SPL.gb = SPL.cvb.getContext('2d');
  SPL.cvk = el.querySelector('.sp-bokeh'); SPL.gk = SPL.cvk.getContext('2d'); SPL.dawn = el.querySelector('.sp-dawn'); SPL.trail = el.querySelector('.sp-trail'); SPL.walker = el.querySelector('.sp-walker');
  SPL.still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  Object.assign(SPL, {on: true, leaving: false, t: 0, last: 0, mLast: 0, idle: false, lite: false, budget: budget(18), lastInput: performance.now(), rip: [], hover: null, stars: [], drops: [], track: null, sun: null, period: null});
  document.documentElement.classList.add('splash-on'); el.classList.add('in');
  el.querySelector('.sp-top b').textContent = (S.settings.brand || 'Portfolio').toUpperCase();
  splText();
  splUi(locked ? 'unlock' : 'open');
  el.querySelector('.sp-lock').onsubmit = e => { e.preventDefault(); splSubmit(); };
  el.querySelector('#spSet').onclick = e => { e.stopPropagation(); splUi('create'); };
  el.querySelector('#spSkip').onclick = e => { e.stopPropagation(); splEnter(); };
  el.querySelector('#spForgot').onclick = e => { e.stopPropagation(); const a = prompt('To remove the password on this browser, type RESET. You can then set a new one.'); if (a && a.trim().toUpperCase() === 'RESET') { localStorage.removeItem('pf_lock'); splUi('open', 'Password removed.'); } };
  el.onclick = e => { if (SPL.mode === 'open' && !e.target.closest('.sp-lock .links')) splEnter(); };
  el.onpointermove = e => { SPL.mx = e.clientX; SPL.my = e.clientY; SPL.lastInput = performance.now(); if (SPL.idle) { SPL.idle = false; el.classList.remove('idle'); } splKick(); };
  el.onpointerleave = () => { SPL.mx = SPL.my = -1; };
  if (!SPL.bound) {
    SPL.bound = true;
    document.addEventListener('keydown', e => { if (!SPL.on) return; SPL.lastInput = performance.now(); if (SPL.mode === 'open' && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); splEnter(); } e.stopPropagation(); }, true);
    addEventListener('resize', () => { if (!SPL.on) return; clearTimeout(SPL.rt); SPL.rt = setTimeout(() => { if (SPL.on && (innerWidth !== SPL.W || innerHeight !== SPL.H)) { splSize(); splDrops(); } }, 120); });
    document.addEventListener('visibilitychange', () => { if (!SPL.on) return; if (document.hidden) { cancelAnimationFrame(SPL.raf); SPL.raf = 0; SPL.last = 0; } else splKick(); });
  }
  // let the form paint first, then allocate the canvases
  requestAnimationFrame(() => requestAnimationFrame(() => { if (!SPL.on) return; splBuild(); splSize(); }));
  SPL.poll = setInterval(() => { if (!document.hidden) { splText(); splCheckQuotes(); } }, 1000);
  SPL.t0 = performance.now(); SPL.lastReq = 0;
  await splLoad();
}
/* the figures and the falling names; asked again every 20 s while the screen is up and prices are missing or
   the market is open, so a screen left open at 09:14 shows live numbers at 09:16 */
function splCheckQuotes() {
  if (!SPL.on || SPL.leaving || document.hidden || SPL.loading) return;
  const now = performance.now();
  if (now - SPL.t0 < 2500 || (SPL.lastReq && now - SPL.lastReq < 20000)) return;
  if (SPL.stars.length && SPL.priced !== false && !(S.status && S.status.market_open)) return;
  splLoad(true);
}
async function splLoad(again) {
  SPL.loading = true; SPL.lastReq = performance.now();
  const el = SPL.el;
  try {
    const f = await GET('/api/fund');
    if (!SPL.on) return;
    SPL.priced = f.totals ? f.totals.priced : undefined;
    SPL.indices = f.indices; SPL.tape = null;
    const t = f.totals;
    if (window.V2_SPLASH_FIG) window.V2_SPLASH_FIG(el, f); else {   // [v2] our figures: baskets have weights, not AUM
    el.querySelector('.sp-fig .v').innerHTML = t.aum ? `${money(t.aum).replace(' Cr', '<small>crore</small>').replace(' L', '<small>lakh</small>')}` : '—';
    el.querySelector('.sp-fig .d').innerHTML = t.aum ? `<span class="${t.dayPl >= 0 ? 'up' : 'dn'}">${money(t.dayPl, {sign: 1})} · ${spct(t.dayPct)}</span> today &nbsp;·&nbsp; <b>${t.stocks}</b> stocks in <b>${t.books}</b> book${t.books === 1 ? '' : 's'}` : 'Add a book to see it here';
    }
    if (again && SPL.stars.length) {   // same names: update moves in place, the rain keeps falling
      const by = new Map((f.holdings || []).map(h => [h.ticker, h]));
      SPL.stars.forEach(s => { const h = by.get(s.t); if (!h) return; s.d = h.dayPct || 0; s.p = (s.d >= 0 ? '+' : '−') + Math.abs(s.d * 100).toFixed(1) + '%';
        s.detail = '₹' + px(h.price) + '  ·  ' + ((h.wt || 0) * 100).toFixed(1) + '%'; s.col = Math.abs(s.d) < 0.0005 ? C_FLAT : s.d > 0 ? C_UP : C_DN; });
    } else { const wait = () => SPL.W ? splStars(f) : setTimeout(wait, 50); wait(); }
  } catch (e) {} finally { SPL.loading = false; }
}
