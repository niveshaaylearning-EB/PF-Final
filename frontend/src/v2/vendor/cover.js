/* Copied from the 'ajay portfolio' dashboard for the local v2 'New look'; small patches marked [v2]. */
/* The Earth cover, above the Overview and every book.
   The Earth turns slowly with India facing us at the start; each orbit is an industry, each satellite a holding
   (span grows with the square root of weight, so its area tracks the allocation), and the period of every orbit
   follows Kepler (T ∝ r^1.5). Cash is the space station on its own low orbit, with a crew that watches holdings,
   comes home in a capsule and goes back up. Rockets lift off from spaceports facing us and dock with satellites.

   Layers, back to front: deep sky (a WebGL shader rendered once: Milky Way band, dust lanes, star fields, a far
   galaxy, plus a few bright stars with spikes) → twinkling stars → far halves of the orbits and satellites behind
   the Earth → the globe (a WebGL shader re-rendered every second frame: NASA Blue Marble day map, relief from the
   height map, sea glint, moving fbm cloud with shadows, city lights on the night side, air glow at the limb) →
   near halves and satellites in front → rockets, docking rings, crew → name labels.
   Cost control: one shared globe renderer; satellites are pre-rendered sprites; nothing draws while the cover is
   off-screen, the tab is hidden or the welcome screen is up; reduced motion draws one still frame.
   No WebGL (or the pictures fail): the same orbits around a drawn star, as a 2D orrery. */

const COVER = {sig: '', node: null};
const EARTH = {ready: false, failed: false, loading: false, waiters: [], drawn: false};
const EARTH_VIEW = {tilt: 0.30, roll: 0.10, lon0: 79, turn: 150, halo: 1.14};
const SPACEPORTS = [[13.72, 80.23], [28.57, -80.65], [5.24, -52.77], [45.96, 63.31], [30.40, 130.97], [40.96, 100.29], [-2.94, 40.21], [34.63, -120.61]];

/* ---------------- switches ---------------- */
function coverOff(kind) { try { return localStorage.getItem(kind === 'book' ? 'pf_cover_bk' : 'pf_cover') === 'off'; } catch (e) { return false; } }
function setCoverOff(kind, off) {
  try { const k = kind === 'book' ? 'pf_cover_bk' : 'pf_cover'; if (off) localStorage.setItem(k, 'off'); else localStorage.removeItem(k); } catch (e) {}
  COVER.sig = '';
  toast(off ? `${kind === 'book' ? 'Basket covers' : 'Overview cover'} hidden. “Show the Earth cover” at the top of the page brings it back.`   /* [v2] */ : `${kind === 'book' ? 'Basket covers' : 'Overview cover'} on.`);
  if ((kind === 'fund' && S.view === 'fund') || (kind === 'book' && S.view === 'book')) refreshView();
}
function coverSlot(kind) { return coverOff(kind) ? '' : `<section class="cover" id="cover" data-kind="${kind}"></section>`; }

/* ---------------- the globe ---------------- */
const EARTH_FS = `
precision highp float;
varying vec2 vP;
uniform sampler2D uDay, uTopo, uWater, uNight;
uniform float uLon, uTilt, uRoll, uTime, uPx, uHalo;
uniform vec3 uSun;
const float PI = 3.14159265;
float h3(vec3 p){ p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }
float n3(vec3 x){ vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  float a = mix(mix(h3(i), h3(i + vec3(1.0, 0.0, 0.0)), f.x), mix(h3(i + vec3(0.0, 1.0, 0.0)), h3(i + vec3(1.0, 1.0, 0.0)), f.x), f.y);
  float b = mix(mix(h3(i + vec3(0.0, 0.0, 1.0)), h3(i + vec3(1.0, 0.0, 1.0)), f.x), mix(h3(i + vec3(0.0, 1.0, 1.0)), h3(i + vec3(1.0, 1.0, 1.0)), f.x), f.y);
  return mix(a, b, f.z); }
float fbm(vec3 p){ float s = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { s += a * n3(p); p = p * 2.07 + vec3(3.1, 1.3, 7.7); a *= 0.5; } return s; }
float cloud(vec3 e){                                         // domain-warped fbm, drifting east, thinner at the poles
  vec3 q = e * 2.2 + vec3(uTime * 0.011, 0.0, uTime * 0.007);
  vec3 w = vec3(fbm(q * 1.3 + 2.0), fbm(q * 1.3 + 8.5), fbm(q * 1.3 + 4.4));
  float c = fbm(q + 1.8 * w) * (0.82 + 0.18 * cos(e.y * 6.0));
  return smoothstep(0.52, 0.80, c) * 0.82; }
vec3 toGlobe(vec3 v){ float cr = cos(uRoll), sr = sin(uRoll), ct = cos(uTilt), st = sin(uTilt);
  vec3 a = vec3(v.x * cr + v.y * sr, -v.x * sr + v.y * cr, v.z); return vec3(a.x, a.y * ct + a.z * st, -a.y * st + a.z * ct); }
vec3 toView(vec3 e){ float cr = cos(uRoll), sr = sin(uRoll), ct = cos(uTilt), st = sin(uTilt);
  vec3 b = vec3(e.x, e.y * ct - e.z * st, e.y * st + e.z * ct); return vec3(b.x * cr - b.y * sr, b.x * sr + b.y * cr, b.z); }
void main(){
  vec2 p = vP * uHalo; float r = length(p);
  vec3 L = normalize(uSun), air = vec3(0.30, 0.56, 1.0);
  float side = clamp(dot(vec3(p / max(r, 1e-4), 0.0), L) * 0.7 + 0.66, 0.0, 1.0);
  if (r >= 1.0) { float h = (r - 1.0) / (uHalo - 1.0), a = pow(max(0.0, 1.0 - h), 4.0) * side * 0.8; gl_FragColor = vec4(air * a, a); return; }
  float rc = min(r, 0.9992); vec2 pc = p * (rc / max(r, 1e-5));
  float z = sqrt(1.0 - rc * rc); vec3 n = vec3(pc, z), e = toGlobe(n);
  vec2 uv = vec2(atan(e.x, e.z) / (2.0 * PI) + 0.5 + uLon, 0.5 - asin(clamp(e.y, -1.0, 1.0)) / PI);
  vec3 day = texture2D(uDay, uv).rgb; float sea = texture2D(uWater, uv).r, lights = texture2D(uNight, uv).r;
  float d = 1.0 / 2048.0, h0 = texture2D(uTopo, uv).r, hE = texture2D(uTopo, uv + vec2(d, 0.0)).r, hN = texture2D(uTopo, uv - vec2(0.0, d)).r;
  vec3 east = normalize(vec3(e.z, 0.0, -e.x) + vec3(1e-5, 0.0, 0.0)), north = cross(e, east);
  vec3 nb = toView(normalize(e - 9.0 * ((hE - h0) * east + (hN - h0) * north)));       // the bumped normal, back in view space
  float nl = dot(n, L), dif = max(nl, 0.0), difB = max(dot(nb, L), 0.0), dayF = smoothstep(-0.10, 0.22, nl);
  float relief = mix(1.0, clamp(1.0 + (difB - dif) * 2.2, 0.4, 1.75), smoothstep(0.02, 0.3, z));
  vec3 col = mix(vec3(dot(day, vec3(0.299, 0.587, 0.114))), day, 1.3);                 // a little more colour than the photo
  col = pow(max(col, 0.0), vec3(0.92)) * (0.05 + 1.3 * pow(dif, 0.7)) * mix(relief, 1.0, sea);
  col += vec3(1.0, 0.96, 0.88) * pow(max(dot(n, normalize(L + vec3(0.0, 0.0, 1.0))), 0.0), 55.0) * sea * 0.42;   // sun glint on the sea
  float cl = cloud(e), shade = cloud(normalize(e + 0.012 * vec3(1.0, -0.6, 0.0)));
  col *= 1.0 - 0.3 * shade * (1.0 - cl);
  col = mix(col, vec3(0.10 + 1.08 * pow(dif, 0.65)), cl);
  col += vec3(1.0, 0.84, 0.58) * lights * (1.0 - dayF) * (1.0 - cl) * 1.7;              // cities after dark
  col += air * pow(1.0 - z, 2.4) * (0.1 + 0.9 * dayF) * 0.95;                           // air at the limb
  float edge = 1.0 - smoothstep(1.0 - 1.6 * uPx, 1.0, r), a0 = side * 0.8;
  gl_FragColor = vec4(col, 1.0) * edge + vec4(air * a0, a0) * (1.0 - edge);
}`;
function glProgram(gl, fs, vs) {
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const pr = gl.createProgram(); gl.attachShader(pr, sh(gl.VERTEX_SHADER, vs || 'attribute vec2 aP; varying vec2 vP; void main(){ vP = aP; gl_Position = vec4(aP, 0.0, 1.0); }'));
  gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(pr);
  if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
  gl.useProgram(pr);
  const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const l = gl.getAttribLocation(pr, 'aP'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 2, gl.FLOAT, false, 0, 0);
  return pr;
}
function earthInit(cb) {                                   // one renderer for every cover; the four pictures load once
  if (EARTH.ready) return cb(true);
  if (EARTH.failed) return cb(false);
  EARTH.waiters.push(cb); if (EARTH.loading) return; EARTH.loading = true;
  const done = ok => { EARTH.ready = ok; EARTH.failed = !ok; EARTH.loading = false; EARTH.waiters.splice(0).forEach(f => { try { f(ok); } catch (e) {} }); };
  try {
    const cv = document.createElement('canvas'), gl = cv.getContext('webgl', {alpha: true, premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: true});
    if (!gl) return done(false);
    const pr = glProgram(gl, EARTH_FS);
    EARTH.cv = cv; EARTH.gl = gl; EARTH.u = {};
    ['uLon', 'uTilt', 'uRoll', 'uTime', 'uPx', 'uHalo', 'uSun'].forEach(k => EARTH.u[k] = gl.getUniformLocation(pr, k));
    cv.addEventListener('webglcontextlost', e => { e.preventDefault(); EARTH.ready = false; EARTH.failed = true; });
    const maxT = gl.getParameter(gl.MAX_TEXTURE_SIZE), aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    const files = [['uDay', 'earth-day.jpg'], ['uTopo', 'earth-topo.jpg'], ['uWater', 'earth-water.jpg'], ['uNight', 'earth-night.jpg']];
    let left = files.length, bad = false;
    files.forEach(([un, file], i) => { const im = new Image();
      im.onload = () => { if (bad) return; try {
        let src = im; if (im.width > maxT) { const c2 = document.createElement('canvas'); c2.width = maxT; c2.height = maxT / 2; c2.getContext('2d').drawImage(im, 0, 0, c2.width, c2.height); src = c2; }
        const tx = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, tx);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src); gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
        gl.uniform1i(gl.getUniformLocation(pr, un), i);
        if (--left === 0) done(true);
      } catch (e) { bad = true; done(false); } };
      im.onerror = () => { if (!bad) { bad = true; done(false); } };
      im.src = (window.V2_EARTH && window.V2_EARTH[file]) || '/static/assets/' + file; });   // [v2] bundled textures
  } catch (e) { console.warn('Earth cover: no WebGL', e); done(false); }
}
function earthLon(t) { return EARTH_VIEW.lon0 - 360 * t / EARTH_VIEW.turn; }        // turns eastward once every 'turn' seconds
function earthSun() {                                       // for someone looking at India: in front at noon IST, to the right in the morning
  const n = istNow(), h = n.getHours() + n.getMinutes() / 60, a = Math.max(-2.1, Math.min(2.1, (h - 12) / 24 * 2 * Math.PI));
  return [-Math.sin(a) * 0.9 - 0.15, 0.34, Math.cos(a)];     // never fully behind: at night a lit crescent and the city lights stay
}
function earthRender(px, t) {
  const gl = EARTH.gl, cv = EARTH.cv; if (!gl || gl.isContextLost()) return false;
  if (cv.width !== px) cv.width = cv.height = px;
  gl.viewport(0, 0, px, px); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
  const u = EARTH.u, V = EARTH_VIEW, L = earthSun();
  gl.uniform1f(u.uLon, earthLon(t) / 360); gl.uniform1f(u.uTilt, V.tilt); gl.uniform1f(u.uRoll, V.roll); gl.uniform1f(u.uTime, t);
  gl.uniform1f(u.uHalo, V.halo); gl.uniform1f(u.uPx, V.halo / (px / 2)); gl.uniform3f(u.uSun, L[0], L[1], L[2]);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  return true;
}
function earthSpot(lat, lon, t) {                           // a place on the globe → [x, y (down), z (>0 faces us)] in Earth radii
  const V = EARTH_VIEW, la = lat * Math.PI / 180, lo = (lon - earthLon(t)) * Math.PI / 180;
  const ex = Math.cos(la) * Math.sin(lo), ey = Math.sin(la), ez = Math.cos(la) * Math.cos(lo);
  const ct = Math.cos(V.tilt), st = Math.sin(V.tilt), cr = Math.cos(V.roll), sr = Math.sin(V.roll);
  const bx = ex, by = ey * ct - ez * st, bz = ey * st + ez * ct;
  return [bx * cr - by * sr, -(bx * sr + by * cr), bz];
}

/* ---------------- deep sky ---------------- */
const SKY_FS = `
precision highp float;
uniform vec2 uR; uniform float uD; uniform vec2 uE;
float h2(vec2 p){ p = fract(p * vec2(234.34, 435.35)); p += dot(p, p + 34.23); return fract(p.x * p.y); }
float n2(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2(1.0, 0.0)), f.x), mix(h2(i + vec2(0.0, 1.0)), h2(i + vec2(1.0, 1.0)), f.x), f.y); }
float fbm(vec2 p){ float s = 0.0, a = 0.5; mat2 m = mat2(1.6, 1.2, -1.2, 1.6); for (int i = 0; i < 7; i++) { s += a * n2(p); p = m * p + 2.3; a *= 0.5; } return s; }
float field(vec2 px, float cell, float keep, float size, float pw){       // one star per cell (some cells empty), gaussian discs
  vec2 c = floor(px / cell); float s = 0.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) { vec2 k = c + vec2(float(i), float(j)); if (h2(k + 5.1) > keep) continue;
    vec2 o = (k + vec2(h2(k), h2(k + 9.7))) * cell; float b = pow(h2(k + 2.3), pw), d = length(px - o);
    s += b * exp(-d * d / (size * size * (0.5 + 1.5 * b))); }
  return s; }
void main(){
  vec2 px = vec2(gl_FragCoord.x, uR.y - gl_FragCoord.y); float S = min(uR.x, uR.y); vec2 p = (px - 0.5 * uR) / S;
  float an = -0.42; vec2 q = vec2(p.x * cos(an) - p.y * sin(an), p.x * sin(an) + p.y * cos(an) + 0.06);
  float v = q.y + 0.08 * (fbm(q * 1.8 + 7.0) - 0.5);
  float band = exp(-v * v / 0.022), wide = exp(-v * v / 0.12);
  vec2 bc = q - vec2(0.55, 0.0); float bulge = exp(-(bc.x * bc.x / 0.14 + v * v / 0.016));
  float c1 = fbm(q * 3.0 + vec2(3.0, 8.0)), c2 = fbm(q * 8.0 + 4.0), c3 = fbm(q * 21.0 - 2.0);
  float lum = band * pow(c1, 1.6) * (0.65 + 0.7 * c2) * (0.8 + 0.4 * c3) * 1.7 + wide * 0.1 * c1 + bulge * (0.45 + 0.45 * c2) * (0.7 + 0.6 * c3);
  float rift = smoothstep(0.38, 0.72, fbm(q * vec2(2.2, 7.0) + vec2(5.0, 1.0))) * exp(-(v + 0.006) * (v + 0.006) / 0.0035);
  float dust = clamp(rift * 0.95 + pow(1.0 - abs(2.0 * fbm(q * vec2(4.0, 10.0)) - 1.0), 3.0) * 0.35 * band, 0.0, 0.97);
  vec3 light = mix(vec3(0.74, 0.80, 1.0), vec3(1.0, 0.88, 0.72), clamp(bulge * 1.3 + 0.2 * c2, 0.0, 1.0));
  vec3 col = light * lum * (1.0 - dust) * 0.42 + vec3(0.30, 0.17, 0.09) * lum * dust * 0.10;
  col += vec3(0.85, 0.2, 0.26) * smoothstep(0.68, 0.9, fbm(q * 4.0 + vec2(17.0, 3.0))) * band * (1.0 - rift) * 0.2;   // faint red nebulae
  vec2 gp = (px - vec2(0.85, 0.16) * uR) / S; float ga = -0.5;                          // a far spiral galaxy, upper right
  gp = vec2(gp.x * cos(ga) - gp.y * sin(ga), (gp.x * sin(ga) + gp.y * cos(ga)) / 0.36);
  float gr = length(gp), gt = atan(gp.y, gp.x), R0 = 0.055;
  float arms = pow(0.5 + 0.5 * cos(2.0 * (gt - 3.2 * log(gr / R0 + 0.06))), 2.5);
  col += (vec3(0.7, 0.78, 1.0) * exp(-gr / (R0 * 0.38)) * (0.35 + 0.9 * arms) * 0.55 + vec3(1.0, 0.9, 0.75) * exp(-gr * gr / (R0 * R0 * 0.012)) * 0.9) * smoothstep(R0 * 2.2, R0 * 1.2, gr);
  col *= 0.5 + 0.5 * smoothstep(0.0, 0.85, length((px - uE) / S));                    // darker behind the Earth
  float dens = clamp(0.06 + 1.4 * band * c1, 0.0, 0.95) * (1.0 - 0.85 * dust);
  float micro = field(px, 2.4 * uD, clamp(dens + 0.5 * bulge, 0.0, 0.97), 0.4 * uD, 3.0) * 0.75;
  float st = field(px + 300.0, 9.0 * uD, 0.42 + 0.4 * band, 0.55 * uD, 7.0) * (1.0 - 0.6 * dust) + field(px + 911.0, 34.0 * uD, 0.5, 0.8 * uD, 6.0) * 1.3 + field(px + 77.0, 120.0 * uD, 0.55, 1.05 * uD, 4.0) * 1.6;
  vec3 sc = mix(vec3(0.78, 0.84, 1.0), vec3(1.0, 0.88, 0.74), smoothstep(0.5, 1.0, h2(floor(px / (9.0 * uD)) + 3.0)));
  col += light * micro * (0.6 + 0.6 * band) + sc * st + vec3(0.008, 0.010, 0.022);
  col *= 1.0 - 0.5 * smoothstep(0.4, 1.1, length(p * vec2(0.8, 1.0)));
  col = 1.0 - exp(-col * 1.3);
  gl_FragColor = vec4(pow(col, vec3(0.95)), 1.0);
}`;
function skyCanvas(W, H, dpr, cx, cy) {
  const out = document.createElement('canvas'); out.width = Math.round(W * dpr); out.height = Math.round(H * dpr);
  const g = out.getContext('2d');
  let done = false;
  try {
    const c = document.createElement('canvas'); c.width = out.width; c.height = out.height;
    const gl = c.getContext('webgl', {preserveDrawingBuffer: true, antialias: false});
    if (gl) { const pr = glProgram(gl, SKY_FS, 'attribute vec2 aP; void main(){ gl_Position = vec4(aP, 0.0, 1.0); }');
      gl.viewport(0, 0, c.width, c.height); gl.uniform2f(gl.getUniformLocation(pr, 'uR'), c.width, c.height); gl.uniform1f(gl.getUniformLocation(pr, 'uD'), dpr); gl.uniform2f(gl.getUniformLocation(pr, 'uE'), cx * dpr, cy * dpr);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); g.drawImage(c, 0, 0); done = true;
      const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext(); }
  } catch (e) {}
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  let sd = 1231; const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
  if (!done) {                                              // no WebGL: a plain deep sky with drawn stars
    const bg = g.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(W, H) * 0.7); bg.addColorStop(0, '#0B1024'); bg.addColorStop(1, '#03040A'); g.fillStyle = bg; g.fillRect(0, 0, W, H);
    for (let i = 0; i < W * H / 1400; i++) { g.globalAlpha = 0.2 + rnd() * 0.7; g.fillStyle = rnd() < 0.3 ? '#FFE2C0' : '#DDE6FF'; g.fillRect(rnd() * W, rnd() * H, rnd() < 0.92 ? 1 : 1.6, rnd() < 0.92 ? 1 : 1.6); } g.globalAlpha = 1;
  }
  g.globalCompositeOperation = 'lighter';                   // a few bright stars with halos and four-point spikes
  for (let i = 0; i < 8; i++) { const x = rnd() * W, y = rnd() * H; if (Math.hypot(x - cx, y - cy) < Math.min(W, H) * 0.3 || (x < W * 0.28 && y > H * 0.6)) continue;
    const s = 1.2 + rnd() * 1.6, col = rnd() < 0.35 ? '255,214,170' : '200,215,255';
    let q = g.createRadialGradient(x, y, 0, x, y, s * 7); q.addColorStop(0, `rgba(${col},.4)`); q.addColorStop(0.25, `rgba(${col},.08)`); q.addColorStop(1, `rgba(${col},0)`); g.fillStyle = q; g.fillRect(x - s * 7, y - s * 7, s * 14, s * 14);
    [[1, 0], [0, 1]].forEach(([dx, dy]) => { const L = s * (9 + rnd() * 8); q = g.createLinearGradient(x - dx * L, y - dy * L, x + dx * L, y + dy * L); q.addColorStop(0, `rgba(${col},0)`); q.addColorStop(0.5, `rgba(${col},.45)`); q.addColorStop(1, `rgba(${col},0)`);
      g.strokeStyle = q; g.lineWidth = 0.7; g.beginPath(); g.moveTo(x - dx * L, y - dy * L); g.lineTo(x + dx * L, y + dy * L); g.stroke(); });
    g.fillStyle = '#fff'; g.beginPath(); g.arc(x, y, s * 0.55, 0, 6.283); g.fill(); }
  const sun = g.createRadialGradient(-W * 0.04, -H * 0.08, 0, -W * 0.04, -H * 0.08, Math.hypot(W, H) * 0.55);   // the Sun, out of frame upper left
  sun.addColorStop(0, 'rgba(255,236,200,.30)'); sun.addColorStop(0.25, 'rgba(255,214,150,.09)'); sun.addColorStop(1, 'rgba(255,214,150,0)'); g.fillStyle = sun; g.fillRect(0, 0, W, H);
  g.globalCompositeOperation = 'source-over';
  return out;
}

/* ---------------- the craft: one kind per industry ---------------- */
const CRAFT_SET = [                                         // [match, body, colour]; the first match wins
  [/unlisted|private/, 'vault', '#A8A0D0'], [/data ?cent|cloud|\bai\b/, 'rack', '#A397D0'],
  [/transformer|cable|switchgear|electrical equip|power equip/, 'trafo', '#D6C285'], [/semicon|electronic|\bems\b|pcb/, 'chip', '#86B9A2'],
  [/pharma|health|hospital|bio|diagnos|life ?sci/, 'pill', '#93C6C3'], [/batter|storage|lithium|\bev\b/, 'cell', '#AFC694'],
  [/aero|defen[cs]e|space/, 'jet', '#D6C493'], [/telecom|network|wireless/, 'dish', '#94B4D0'],
  [/software|\bit\b|digital|internet|technolog/, 'screen', '#98A8CF'], [/renew|solar|wind|green/, 'turbine', '#9CC3A2'],
  [/metal|steel|alumin|mining|copper|forg|cast/, 'ingot', '#D3A084'], [/petro|oil|gas|refin/, 'barrel', '#C9A27A'],
  [/chem|fertil|agro|paint|specialty/, 'flask', '#B3A0CE'], [/polymer|packag|plastic/, 'bottle', '#D4B585'],
  [/textile|apparel|yarn|fabric|garment/, 'spool', '#CFA3BC'], [/logistic|shipping|freight|port|warehous/, 'box', '#8FBDB2'],
  [/cement|building|tile|ceramic|sanitary|material/, 'bricks', '#C6A088'], [/infra|utilit|construct|road|power|energy/, 'pylon', '#97BFB9'],
  [/auto|vehicle|tyre|tire|mobility/, 'wheel', '#CF979A'], [/capital goods|engineer|machin|industrial|equipment/, 'gear', '#D2A986'],
  [/financ|bank|nbfc|insur|broking|lending|amc/, 'coin', '#DCC48A'], [/consum|retail|fmcg|food|beverag|leisure|media|hotel|durable/, 'bag', '#D2A7B4']];
function craftKind(industry) {
  const s = String(industry || '').toLowerCase();
  for (const [re, body, col] of CRAFT_SET) if (re.test(s)) return {body, col};
  return {body: 'cube', col: '#C3C9D4'};
}
function mixHex(hex, f) { const n = parseInt(hex.slice(1), 16), to = f > 0 ? 255 : 0, k = Math.abs(f); return `rgb(${[n >> 16, (n >> 8) & 255, n & 255].map(v => Math.round(v + (to - v) * k)).join(',')})`; }
function rgba(hex, a) { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; }
/* Drawn in unit space (the craft spans 1), centred, upright, lit from the upper left where the Sun sits. */
function craftDraw(g, kind, w, t) {
  const C = kind.col, body = kind.body;
  g.save(); g.scale(w, w); g.lineJoin = 'round'; g.lineCap = 'round';
  const lw = Math.max(0.5 / w, 0.012), edge = 'rgba(8,10,20,.55)';
  const lg = (x0, y0, x1, y1, st) => { const q = g.createLinearGradient(x0, y0, x1, y1); st.forEach((c, i) => q.addColorStop(i / (st.length - 1), c)); return q; };
  const rg = (x, y, r, st) => { const q = g.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.05, x, y, r); st.forEach((c, i) => q.addColorStop(i / (st.length - 1), c)); return q; };
  const tint = [mixHex(C, 0.55), C, mixHex(C, -0.45)], steel = ['#FFFFFF', '#DDE2EA', '#8C95A5'], gold = ['#FFF2C8', '#E9C46F', '#8A6418'];
  const fillE = f => { g.fillStyle = f; g.fill(); g.strokeStyle = edge; g.lineWidth = lw; g.stroke(); };
  const rr = (x, y, bw, bh, r) => { g.beginPath(); g.roundRect ? g.roundRect(x, y, bw, bh, r) : g.rect(x, y, bw, bh); };
  const circ = (x, y, r) => { g.beginPath(); g.arc(x, y, r, 0, 6.2832); };
  const poly = pts => { g.beginPath(); pts.forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y)); g.closePath(); };
  const wing = (x, y, pw, ph) => {                         // a solar panel: gold frame, deep-blue cells, a sheen
    g.fillStyle = lg(x, y, x, y + ph, ['#EADCB8', '#A88E5C']); g.fillRect(x - lw, y - lw, pw + 2 * lw, ph + 2 * lw);
    g.fillStyle = '#1C2333'; g.fillRect(x, y, pw, ph);
    const cols = Math.max(2, Math.round(pw / ph * 2)), gap = 0.006, cw = (pw - gap * (cols + 1)) / cols, ch = (ph - gap * 3) / 2;
    for (let i = 0; i < cols; i++) for (let j = 0; j < 2; j++) { g.fillStyle = lg(0, y, 0, y + ph, ['#3E62A6', '#1D3462', '#0E1830']); g.fillRect(x + gap + i * (cw + gap), y + gap + j * (ch + gap), cw, ch); }
    g.fillStyle = lg(x, y, x + pw, y + ph, ['rgba(210,222,255,0)', 'rgba(220,230,255,.22)', 'rgba(210,222,255,0)']); g.fillRect(x, y, pw, ph); };
  const wings = (x0, hh) => { g.strokeStyle = '#CFC3A6'; g.lineWidth = lw * 1.4; g.beginPath(); g.moveTo(-x0, 0); g.lineTo(x0, 0); g.stroke(); wing(-0.5, -hh, 0.5 - x0, 2 * hh); wing(x0, -hh, 0.5 - x0, 2 * hh); };
  const ant = (x0, y0, x1, y1) => { g.strokeStyle = '#E8ECF2'; g.lineWidth = lw; g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); circ(x1, y1, 0.012); g.fillStyle = '#F4D58A'; g.fill(); };
  if (body !== 'jet' && body !== 'astro') wings(0.2, 0.075);
  switch (body) {
    case 'coin': circ(0, 0, 0.16); fillE(rg(0, 0, 0.16, gold)); circ(0, 0, 0.115); g.strokeStyle = 'rgba(110,80,20,.6)'; g.lineWidth = lw * 1.5; g.stroke();
      g.fillStyle = '#7A5A16'; g.font = 'bold 0.17px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('₹', 0, 0.01); break;
    case 'screen': rr(-0.17, -0.13, 0.34, 0.23, 0.02); fillE(lg(0, -0.13, 0, 0.1, tint)); rr(-0.145, -0.108, 0.29, 0.18, 0.01); g.fillStyle = '#0C1426'; g.fill();
      g.strokeStyle = '#7FE0B4'; g.lineWidth = lw * 1.4; g.beginPath(); [[-0.12, 0.04], [-0.06, 0.0], [0.0, 0.02], [0.05, -0.05], [0.12, -0.07]].forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y)); g.stroke();
      poly([[-0.04, 0.1], [0.04, 0.1], [0.06, 0.15], [-0.06, 0.15]]); fillE(lg(0, 0.1, 0, 0.15, steel)); break;
    case 'dish': rr(-0.07, 0.02, 0.14, 0.11, 0.015); fillE(lg(0, 0, 0, 0.13, tint)); g.save(); g.translate(0, -0.03); g.rotate(-0.5);
      g.beginPath(); g.ellipse(0, 0, 0.16, 0.075, 0, 0, 6.2832); fillE(rg(0, 0, 0.16, steel)); g.beginPath(); g.ellipse(0, 0, 0.11, 0.05, 0, 0, 6.2832); g.strokeStyle = 'rgba(80,90,110,.4)'; g.lineWidth = lw; g.stroke();
      g.strokeStyle = '#D9DEE8'; g.lineWidth = lw * 1.2; g.beginPath(); g.moveTo(0, 0); g.lineTo(0, -0.12); g.stroke(); circ(0, -0.125, 0.016); g.fillStyle = C; g.fill(); g.restore(); break;
    case 'pill': g.save(); g.rotate(-0.6); rr(-0.17, -0.07, 0.34, 0.14, 0.07); g.save(); g.clip(); g.fillStyle = lg(0, -0.07, 0, 0.07, tint); g.fillRect(-0.17, -0.07, 0.17, 0.14); g.fillStyle = lg(0, -0.07, 0, 0.07, steel); g.fillRect(0, -0.07, 0.17, 0.14);
      g.fillStyle = 'rgba(255,255,255,.4)'; g.fillRect(-0.14, -0.05, 0.27, 0.025); g.restore(); g.strokeStyle = edge; g.lineWidth = lw; g.stroke(); g.restore(); break;
    case 'pylon': poly([[0, -0.19], [0.1, 0.17], [-0.1, 0.17]]); g.strokeStyle = mixHex(C, 0.4); g.lineWidth = lw * 1.8; g.stroke(); g.lineWidth = lw;
      g.beginPath(); for (let k = 0; k < 4; k++) { const y0 = -0.1 + k * 0.07, x0 = 0.027 + k * 0.02; g.moveTo(-x0, y0); g.lineTo(x0 + 0.02, y0 + 0.07); g.moveTo(x0, y0); g.lineTo(-x0 - 0.02, y0 + 0.07); } g.stroke();
      g.lineWidth = lw * 1.6; g.beginPath(); g.moveTo(-0.13, -0.09); g.lineTo(0.13, -0.09); g.moveTo(-0.09, -0.02); g.lineTo(0.09, -0.02); g.stroke(); [-0.13, 0.13, -0.09, 0.09].forEach((x, i) => { circ(x, i < 2 ? -0.07 : 0, 0.012); g.fillStyle = '#E9D6A4'; g.fill(); }); break;
    case 'bag': poly([[-0.14, -0.06], [0.14, -0.06], [0.16, 0.16], [-0.16, 0.16]]); fillE(lg(-0.14, 0, 0.16, 0, tint));
      g.strokeStyle = mixHex(C, -0.5); g.lineWidth = lw * 2; g.beginPath(); g.arc(0, -0.06, 0.07, Math.PI, 0); g.stroke(); g.fillStyle = 'rgba(255,255,255,.35)'; g.fillRect(-0.12, -0.03, 0.05, 0.16); break;
    case 'gear': { g.beginPath(); for (let k = 0; k < 24; k++) { const a = k / 24 * 6.2832, r = k % 2 ? 0.17 : 0.13; g.lineTo(Math.cos(a) * r, Math.sin(a) * r); } g.closePath(); fillE(rg(0, 0, 0.17, tint)); circ(0, 0, 0.05); g.fillStyle = '#1A1F2B'; g.fill(); break; }
    case 'barrel': rr(-0.11, -0.16, 0.22, 0.32, 0.03); fillE(lg(-0.11, 0, 0.11, 0, [mixHex(C, 0.5), C, mixHex(C, -0.5)])); g.strokeStyle = 'rgba(30,20,10,.45)'; g.lineWidth = lw * 1.5;
      g.beginPath(); [-0.08, 0, 0.08].forEach(y => { g.moveTo(-0.11, y); g.lineTo(0.11, y); }); g.stroke(); g.beginPath(); g.ellipse(0, -0.16, 0.11, 0.025, 0, 0, 6.2832); fillE(mixHex(C, 0.3)); break;
    case 'trafo': rr(-0.12, -0.1, 0.24, 0.22, 0.02); fillE(lg(-0.12, 0, 0.12, 0, tint)); g.strokeStyle = 'rgba(20,20,30,.35)'; g.lineWidth = lw; g.beginPath(); for (let x = -0.09; x < 0.1; x += 0.03) { g.moveTo(x, -0.07); g.lineTo(x, 0.09); } g.stroke();
      [-0.06, 0, 0.06].forEach(x => { rr(x - 0.012, -0.17, 0.024, 0.07, 0.01); fillE('#CFC3A6'); }); poly([[0.01, -0.05], [-0.03, 0.02], [0.0, 0.02], [-0.01, 0.07], [0.035, -0.0], [0.005, -0.0]]); g.fillStyle = '#FFE27A'; g.fill(); break;
    case 'chip': rr(-0.13, -0.13, 0.26, 0.26, 0.02); fillE(lg(-0.13, -0.13, 0.13, 0.13, ['#3A4253', '#1A1F2B'])); g.fillStyle = '#E9D6A4';
      for (let k = -2; k <= 2; k++) { g.fillRect(k * 0.045 - 0.01, -0.17, 0.02, 0.04); g.fillRect(k * 0.045 - 0.01, 0.13, 0.02, 0.04); g.fillRect(-0.17, k * 0.045 - 0.01, 0.04, 0.02); g.fillRect(0.13, k * 0.045 - 0.01, 0.04, 0.02); }
      rr(-0.06, -0.06, 0.12, 0.12, 0.01); fillE(lg(-0.06, -0.06, 0.06, 0.06, tint)); break;
    case 'cell': rr(-0.08, -0.15, 0.16, 0.3, 0.03); fillE(lg(-0.08, 0, 0.08, 0, steel)); rr(-0.03, -0.18, 0.06, 0.035, 0.01); fillE('#CFC3A6');
      rr(-0.055, -0.03, 0.11, 0.15, 0.01); g.fillStyle = lg(0, -0.03, 0, 0.12, tint); g.fill(); g.fillStyle = '#20402A'; g.font = 'bold 0.08px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('+', 0, -0.08); break;
    case 'jet': poly([[0, -0.36], [0.04, -0.2], [0.04, -0.02], [0.3, 0.12], [0.3, 0.17], [0.04, 0.1], [0.04, 0.24], [0.12, 0.31], [0.12, 0.35], [0, 0.31], [-0.12, 0.35], [-0.12, 0.31], [-0.04, 0.24], [-0.04, 0.1], [-0.3, 0.17], [-0.3, 0.12], [-0.04, -0.02], [-0.04, -0.2]]);
      fillE(lg(-0.3, 0, 0.3, 0, [mixHex(C, 0.5), C, mixHex(C, -0.4)])); g.beginPath(); g.ellipse(0, -0.17, 0.02, 0.06, 0, 0, 6.2832); g.fillStyle = '#1B2A44'; g.fill(); break;
    case 'turbine': poly([[-0.015, 0.2], [0.015, 0.2], [0.008, -0.04], [-0.008, -0.04]]); fillE(lg(0, 0, 0.02, 0, steel)); g.save(); g.translate(0, -0.05); g.rotate((t || 0) * 0.8);
      for (let k = 0; k < 3; k++) { g.rotate(2.094); poly([[0, 0], [0.025, -0.03], [0.01, -0.17], [-0.008, -0.03]]); fillE(lg(0, 0, 0, -0.17, steel)); } circ(0, 0, 0.022); fillE(C); g.restore(); break;
    case 'ingot': [[0, 0.05], [-0.075, 0.12], [0.075, 0.12]].forEach(([x, y]) => { poly([[x - 0.07, y], [x + 0.07, y], [x + 0.05, y - 0.06], [x - 0.05, y - 0.06]]); fillE(lg(x - 0.07, y - 0.06, x + 0.07, y, [mixHex(C, 0.55), C, mixHex(C, -0.4)])); });
      poly([[-0.07, -0.01], [0.07, -0.01], [0.05, -0.07], [-0.05, -0.07]]); fillE(lg(-0.07, -0.07, 0.07, 0, [mixHex(C, 0.55), C, mixHex(C, -0.4)])); break;
    case 'flask': poly([[-0.03, -0.17], [0.03, -0.17], [0.03, -0.06], [0.13, 0.14], [-0.13, 0.14], [-0.03, -0.06]]); fillE('rgba(230,240,255,.5)');
      poly([[-0.075, 0.03], [0.075, 0.03], [0.12, 0.13], [-0.12, 0.13]]); g.fillStyle = lg(0, 0.03, 0, 0.13, tint); g.fill(); circ(0.02, 0.07, 0.012); g.fillStyle = 'rgba(255,255,255,.7)'; g.fill(); break;
    case 'bottle': poly([[-0.03, -0.18], [0.03, -0.18], [0.03, -0.1], [0.08, -0.05], [0.08, 0.16], [-0.08, 0.16], [-0.08, -0.05], [-0.03, -0.1]]); fillE(lg(-0.08, 0, 0.08, 0, tint));
      g.fillStyle = 'rgba(255,255,255,.75)'; g.fillRect(-0.08, -0.0, 0.16, 0.07); rr(-0.035, -0.21, 0.07, 0.035, 0.01); fillE('#E8ECF2'); break;
    case 'spool': rr(-0.12, -0.15, 0.24, 0.04, 0.01); fillE('#C8A878'); rr(-0.12, 0.11, 0.24, 0.04, 0.01); fillE('#C8A878'); rr(-0.09, -0.11, 0.18, 0.22, 0.01); fillE(lg(-0.09, 0, 0.09, 0, tint));
      g.strokeStyle = 'rgba(255,255,255,.3)'; g.lineWidth = lw; g.beginPath(); for (let y = -0.09; y < 0.11; y += 0.025) { g.moveTo(-0.09, y); g.lineTo(0.09, y + 0.01); } g.stroke(); break;
    case 'box': poly([[-0.14, -0.06], [0, -0.12], [0.14, -0.06], [0, 0.0]]); fillE(mixHex(C, 0.35)); poly([[-0.14, -0.06], [0, 0.0], [0, 0.16], [-0.14, 0.1]]); fillE(C); poly([[0.14, -0.06], [0, 0.0], [0, 0.16], [0.14, 0.1]]); fillE(mixHex(C, -0.35));
      g.strokeStyle = 'rgba(255,245,220,.6)'; g.lineWidth = lw * 2; g.beginPath(); g.moveTo(-0.07, -0.09); g.lineTo(0.07, -0.03); g.stroke(); break;
    case 'bricks': for (let r = 0; r < 4; r++) for (let k = 0; k < 3; k++) { const x = -0.15 + k * 0.1 + (r % 2 ? 0.05 : 0) - (r % 2 && k === 2 ? 0.3 : 0), y = -0.12 + r * 0.06; rr(Math.max(-0.15, x), y, Math.min(0.095, 0.15 - x), 0.055, 0.006); fillE(lg(0, y, 0, y + 0.055, tint)); } break;
    case 'wheel': circ(0, 0, 0.17); fillE(rg(0, 0, 0.17, ['#4A505C', '#20242C', '#0C0E12'])); circ(0, 0, 0.1); fillE(rg(0, 0, 0.1, steel));
      g.strokeStyle = mixHex(C, -0.2); g.lineWidth = lw * 2; g.beginPath(); for (let k = 0; k < 5; k++) { const a = k / 5 * 6.2832; g.moveTo(Math.cos(a) * 0.03, Math.sin(a) * 0.03); g.lineTo(Math.cos(a) * 0.09, Math.sin(a) * 0.09); } g.stroke(); circ(0, 0, 0.03); fillE(C); break;
    case 'rack': rr(-0.11, -0.17, 0.22, 0.34, 0.015); fillE(lg(-0.11, 0, 0.11, 0, ['#4A5266', '#22283A']));
      for (let k = 0; k < 6; k++) { const y = -0.15 + k * 0.053; rr(-0.09, y, 0.18, 0.04, 0.005); g.fillStyle = '#151A26'; g.fill(); circ(0.065, y + 0.02, 0.008); g.fillStyle = k % 3 ? C : '#7FE0B4'; g.fill(); } break;
    case 'vault': rr(-0.15, -0.15, 0.3, 0.3, 0.03); fillE(lg(-0.15, -0.15, 0.15, 0.15, steel)); circ(0, 0, 0.09); fillE(rg(0, 0, 0.09, tint));
      g.strokeStyle = '#2A2F3A'; g.lineWidth = lw * 1.6; g.beginPath(); for (let k = 0; k < 3; k++) { const a = k / 3 * 6.2832; g.moveTo(0, 0); g.lineTo(Math.cos(a) * 0.075, Math.sin(a) * 0.075); } g.stroke(); break;
    case 'astro': {                                         // the crew member: white suit, gold visor, binoculars held up
      rr(-0.13, -0.08, 0.1, 0.24, 0.03); fillE(lg(0, 0, 0.1, 0, ['#B8BEC8', '#7C8494']));                       // backpack
      rr(-0.07, -0.06, 0.16, 0.22, 0.05); fillE(lg(-0.07, 0, 0.09, 0, ['#FFFFFF', '#D9DDE4', '#9AA1AE']));     // torso
      rr(-0.06, 0.14, 0.06, 0.13, 0.025); fillE('#E4E7EC'); rr(0.02, 0.14, 0.06, 0.13, 0.025); fillE('#D2D6DE');
      circ(0.02, -0.15, 0.1); fillE(rg(0.02, -0.15, 0.1, ['#FFFFFF', '#E1E4EA', '#9AA1AE']));
      g.beginPath(); g.ellipse(0.05, -0.15, 0.06, 0.05, 0, 0, 6.2832); fillE(lg(0, -0.2, 0.1, -0.1, ['#FFE7A6', '#C8912E', '#5C3A0A']));
      rr(0.08, -0.03, 0.14, 0.05, 0.02); fillE('#E4E7EC'); rr(0.18, -0.08, 0.06, 0.08, 0.015); fillE('#2A2F3A'); break; }
    default: rr(-0.12, -0.12, 0.24, 0.24, 0.02); fillE(lg(-0.12, -0.12, 0.12, 0.12, gold)); g.strokeStyle = 'rgba(110,80,20,.35)'; g.lineWidth = lw; g.beginPath(); g.moveTo(-0.12, 0); g.lineTo(0.12, 0); g.moveTo(0, -0.12); g.lineTo(0, 0.12); g.stroke();
  }
  if (body !== 'jet' && body !== 'astro') ant(0.0, -0.17, 0.06, -0.26);
  g.restore();
}
function craftSprite(kind, w, dpr) {
  const pad = Math.ceil(w * 0.14) + 3, S = Math.ceil(w + pad * 2), c = document.createElement('canvas'); c.width = c.height = Math.ceil(S * dpr);
  const g = c.getContext('2d'); g.scale(dpr, dpr); g.translate(S / 2, S / 2);
  g.shadowColor = 'rgba(0,0,0,.45)'; g.shadowBlur = Math.max(1.5, w * 0.05) * dpr; g.shadowOffsetX = Math.max(0.6, w * 0.02) * dpr; g.shadowOffsetY = Math.max(0.8, w * 0.03) * dpr;
  craftDraw(g, kind, w, 0);
  return {c, S};
}
/* The space station: a truss with four pairs of bronze arrays, radiators and the pressurised modules, turning slowly
   about its vertical axis so its depth shows. Returns where the crew member stands. */
function stationDraw(g, w, t) {
  const yaw = 0.5 * Math.sin(t * 0.11) - 0.2, cy = Math.cos(yaw), sy = Math.sin(yaw), tilt = 0.72;
  const P = (x, y, z) => { const x1 = x * cy + z * sy, z1 = -x * sy + z * cy, k = 1 / (1 - z1 * Math.cos(tilt) * 0.3); return [x1 * w * k, (-y + z1 * Math.sin(tilt) * 0.62) * w * k, z1]; };
  const quads = [];
  const quad = (pts, fill, line) => { const q = pts.map(p => P(...p)); quads.push({q, z: q.reduce((a, v) => a + v[2], 0) / 4, fill, line}); };
  const bronze = k => `rgb(${Math.round(150 + 60 * k)},${Math.round(104 + 44 * k)},${Math.round(56 + 26 * k)})`;
  for (const x of [-0.41, -0.31, 0.31, 0.41]) for (const s of [-1, 1]) {        // eight arrays, fore and aft of the truss
    const lit = 0.5 + 0.5 * Math.cos(yaw * 1.6 + (s > 0 ? 0.6 : -0.4));
    for (let j = 0; j < 4; j++) quad([[x - 0.036, 0, s * (0.03 + j * 0.06)], [x + 0.036, 0, s * (0.03 + j * 0.06)], [x + 0.036, 0, s * (0.087 + j * 0.06)], [x - 0.036, 0, s * (0.087 + j * 0.06)]], bronze(lit), 'rgba(60,36,12,.5)'); }
  quad([[-0.46, 0.016, 0], [0.46, 0.016, 0], [0.46, -0.016, 0], [-0.46, -0.016, 0]], '#C4C8CE', 'rgba(20,24,34,.4)');                   // the truss
  for (const x of [-0.19, 0.19]) quad([[x - 0.05, -0.02, 0.0], [x + 0.05, -0.02, 0.0], [x + 0.05, -0.14, 0.03], [x - 0.05, -0.14, 0.03]], '#EDEDE8', 'rgba(20,24,34,.3)');   // radiators
  quad([[-0.028, -0.01, -0.2], [0.028, -0.01, -0.2], [0.028, -0.01, 0.22], [-0.028, -0.01, 0.22]], '#E6E6E0', 'rgba(20,24,34,.35)');    // modules along the line of flight
  quad([[-0.12, -0.01, -0.15], [0.12, -0.01, -0.15], [0.12, -0.01, -0.11], [-0.12, -0.01, -0.11]], '#DADAD4', 'rgba(20,24,34,.35)');
  quad([[-0.13, -0.01, 0.16], [-0.03, -0.01, 0.16], [-0.03, -0.01, 0.19], [-0.13, -0.01, 0.19]], '#2C4880', 'rgba(10,14,24,.5)');
  quad([[0.03, -0.01, 0.16], [0.13, -0.01, 0.16], [0.13, -0.01, 0.19], [0.03, -0.01, 0.19]], '#2C4880', 'rgba(10,14,24,.5)');
  quads.sort((a, b) => a.z - b.z);
  for (const o of quads) { g.beginPath(); o.q.forEach((p, i) => i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])); g.closePath(); g.fillStyle = o.fill; g.fill(); g.strokeStyle = o.line; g.lineWidth = Math.max(0.3, w * 0.004); g.stroke(); }
  const seat = P(0, 0.03, -0.13); return [seat[0], seat[1]];
}
/* our own rocket, pointing right: 'stack', 'upper' (flies on) or 'booster' (comes back) */
function rocketSprite(L, dpr, part) {
  const S = Math.ceil(L * 1.3) + 6, c = document.createElement('canvas'); c.width = c.height = Math.ceil(S * dpr);
  const g = c.getContext('2d'); g.scale(dpr, dpr); g.translate(S / 2, S / 2);
  const hb = 0.065 * L, J = 0.04 * L, lw = Math.max(0.5, L * 0.014);
  const body = g.createLinearGradient(0, -hb, 0, hb); [[0, '#B4BBC6'], [0.18, '#FBFCFD'], [0.4, '#D6DBE2'], [0.75, '#8E96A3'], [1, '#6C7480']].forEach(([o, k]) => body.addColorStop(o, k));
  const accent = g.createLinearGradient(0, -hb, 0, hb); accent.addColorStop(0, '#9FC2FF'); accent.addColorStop(0.5, '#3D6FD6'); accent.addColorStop(1, '#1B3A80');
  const edge = () => { g.strokeStyle = 'rgba(24,30,42,.8)'; g.lineWidth = lw; g.stroke(); };
  if (part !== 'upper') {
    [-1, 1].forEach(s => { g.fillStyle = accent; g.beginPath(); g.moveTo(-0.34 * L, s * hb); g.lineTo(-0.52 * L, s * (hb + 0.09 * L)); g.lineTo(-0.47 * L, s * hb); g.closePath(); g.fill(); edge(); });
    g.fillStyle = '#2A2F3A'; g.beginPath(); g.moveTo(-0.46 * L, -hb * 0.7); g.lineTo(-0.52 * L, -hb * 0.95); g.lineTo(-0.52 * L, hb * 0.95); g.lineTo(-0.46 * L, hb * 0.7); g.closePath(); g.fill();
    g.fillStyle = body; g.beginPath(); g.rect(-0.46 * L, -hb, J + 0.46 * L, 2 * hb); g.fill(); edge();
    g.fillStyle = accent; g.fillRect(-0.3 * L, -hb, 0.05 * L, 2 * hb); g.fillRect(J - 0.04 * L, -hb, 0.04 * L, 2 * hb);
  }
  if (part !== 'booster') {
    g.fillStyle = body; g.beginPath(); g.moveTo(J, -hb); g.lineTo(0.24 * L, -hb); g.quadraticCurveTo(0.43 * L, -hb * 0.8, 0.5 * L, 0); g.quadraticCurveTo(0.43 * L, hb * 0.8, 0.24 * L, hb); g.lineTo(J, hb); g.closePath(); g.fill(); edge();
    g.save(); g.clip(); g.fillStyle = accent; g.fillRect(0.4 * L, -hb, 0.2 * L, 2 * hb); g.restore();
    g.fillStyle = '#0F1A30'; g.beginPath(); g.arc(0.29 * L, 0, hb * 0.38, 0, 6.2832); g.fill(); g.strokeStyle = '#F2F4F8'; g.lineWidth = lw; g.stroke();
  }
  return {c, S};
}
/* the crew's ride: 'capsule' coming home heat shield first, 'rocket' going up. Points along +x. */
function crewCraft(g, L, mode, burn) {
  const cap = (x, s) => { const h = 0.26 * L * s, n = 0.13 * L * s, len = 0.34 * L * s; g.beginPath(); g.moveTo(x, -h); g.lineTo(x - len, -n); g.quadraticCurveTo(x - len - n * 0.6, 0, x - len, n); g.lineTo(x, h); g.closePath();
    const q = g.createLinearGradient(0, -h, 0, h); q.addColorStop(0, '#FFFFFF'); q.addColorStop(0.5, '#E2E5EA'); q.addColorStop(1, '#9AA1AE'); g.fillStyle = q; g.fill(); g.strokeStyle = 'rgba(20,24,34,.45)'; g.lineWidth = 0.5; g.stroke(); };
  if (mode === 'capsule') {
    g.save(); g.scale(-1, 1); cap(-0.16 * L, 1); g.restore();
    g.fillStyle = '#2A2318'; g.beginPath(); g.ellipse(0.16 * L, 0, 0.07 * L, 0.27 * L, 0, -1.5708, 1.5708); g.fill();
    if (burn > 0) { g.globalCompositeOperation = 'lighter'; const q = g.createRadialGradient(0.26 * L, 0, 0, 0.26 * L, 0, 0.9 * L * (0.6 + burn)); q.addColorStop(0, `rgba(255,235,200,${0.75 * burn})`); q.addColorStop(0.35, `rgba(255,150,70,${0.45 * burn})`); q.addColorStop(1, 'rgba(255,90,40,0)');
      g.fillStyle = q; g.beginPath(); g.ellipse(0.1 * L, 0, 1.1 * L * (0.6 + burn), 0.5 * L * (0.6 + burn), 0, 0, 6.283); g.fill(); g.globalCompositeOperation = 'source-over'; }
  } else {
    const hb = 0.085 * L;
    if (burn > 0) { g.globalCompositeOperation = 'lighter'; const q = g.createLinearGradient(-0.62 * L, 0, -0.62 * L - L * 0.7 * burn, 0); q.addColorStop(0, 'rgba(255,250,235,.95)'); q.addColorStop(0.3, 'rgba(255,190,110,.7)'); q.addColorStop(1, 'rgba(255,100,40,0)');
      g.fillStyle = q; g.beginPath(); g.moveTo(-0.62 * L, -hb * 0.8); g.quadraticCurveTo(-0.62 * L - 0.4 * L * burn, -hb * 1.3, -0.62 * L - 0.7 * L * burn, 0); g.quadraticCurveTo(-0.62 * L - 0.4 * L * burn, hb * 1.3, -0.62 * L, hb * 0.8); g.closePath(); g.fill(); g.globalCompositeOperation = 'source-over'; }
    const q = g.createLinearGradient(0, -hb, 0, hb); q.addColorStop(0, '#FFFFFF'); q.addColorStop(0.5, '#E6E8EC'); q.addColorStop(1, '#A3AAB6'); g.fillStyle = q; g.fillRect(-0.62 * L, -hb, 0.66 * L, 2 * hb);
    g.fillStyle = '#1B2130'; g.fillRect(-0.2 * L, -hb, 0.04 * L, 2 * hb); cap(0.34 * L, 0.62);
  }
}

/* ---------------- the cover ---------------- */
COVER.nav = 0; addEventListener('hashchange', () => { COVER.nav++; });
function mountCover(host, d) {
  if (!host) return;
  const hs = (d.holdings || []).filter(h => h.value > 0);
  const sig = [d.kind, d.id, Math.round(d.aum / 1000), Math.round((d.cash || 0) / 1000), hs.length, hs.map(h => (h.dayPct || 0).toFixed(3)).join(','), Math.round(host.parentElement.clientWidth / 40), innerHeight].join('|');
  const seenKey = 'pf_cv_seen_' + d.kind + (d.id || '');
  if (COVER.node && COVER.sig === sig && COVER.nav === COVER.navAt && COVER.node !== host) { host.replaceWith(COVER.node); return; }   // a refresh with nothing new, same visit: keep the running cover
  COVER.sig = sig; COVER.node = host; COVER.navAt = COVER.nav;
  let strip = false; try { strip = sessionStorage.getItem(seenKey) === '1'; sessionStorage.setItem(seenKey, '1'); } catch (e) {}
  host.classList.toggle('strip', strip);
  host.innerHTML = `<div class="cv-stage"><div class="cv-hd"><h3>${esc(d.title)}</h3><span class="cv-key">each orbit a basket, with its own kind of satellite · bigger satellite, bigger holding · hover for the name, click to open</span></div>
      <div class="cv-orb" aria-hidden="true"></div>
      <div class="cv-acts"><button type="button" class="cv-off" title="Skip this cover from now on; Display settings, bottom left, brings it back">Don’t show cover</button><a class="cv-down" href="#">${esc(d.downLabel || 'Overview')} <kbd>↓</kbd></a></div></div>
    <button type="button" class="cv-open">Open the cover</button>`;
  $('.cv-off', host).onclick = e => { e.stopPropagation(); setCoverOff(d.kind, true); };
  $('.cv-down', host).onclick = e => { e.preventDefault(); e.stopPropagation(); const n = host.nextElementSibling; if (n) window.scrollTo({top: n.getBoundingClientRect().top + scrollY - 56, behavior: 'smooth'}); };
  host.onclick = e => { if (!host.classList.contains('strip')) return; e.preventDefault(); e.stopPropagation(); host.classList.remove('strip'); window.scrollTo({top: 0, behavior: 'smooth'}); };
  if (!host._io && window.IntersectionObserver) { host._io = new IntersectionObserver(es => host.classList.toggle('cv-idle', !es[0].isIntersecting)); host._io.observe(host); }
  coverDraw($('.cv-orb', host), d);
}
function coverStop(box) { const o = box && box._orb; if (o) { o.dead = true; cancelAnimationFrame(o.raf); } }
function coverDraw(box, d, again) {
  if (!box) return;
  coverStop(box);
  const hs = (d.holdings || []).filter(h => h.value > 0);
  const W = box.clientWidth, H = box.clientHeight;
  if (!hs.length) { box.innerHTML = `<div class="cv-wait">No holdings yet: the satellites appear once there are some.</div>`; return; }
  if (W < 160 || H < 160) return;
  if (!EARTH.ready && !EARTH.failed) { box.innerHTML = '<div class="cv-wait">Bringing the Earth into view…</div>'; earthInit(() => { if (box.isConnected) coverDraw(box, d); }); return; }
  const globe = EARTH.ready, aum = d.aum || hs.reduce((a, h) => a + h.value, 0) + (d.cash || 0);
  // industries become orbits, heaviest innermost; under 4% they share one ring
  const groups = {}; hs.forEach(h => (groups[h.sector || 'Unclassified'] = groups[h.sector || 'Unclassified'] || []).push(h));
  let rings = Object.entries(groups).map(([k, v]) => ({k, v, w: v.reduce((a, h) => a + (h.wt || 0), 0)})).sort((a, b) => b.w - a.w);
  const small = rings.filter(R => R.w < 0.04); rings = rings.filter(R => R.w >= 0.04);
  if (small.length) rings.push({k: small.length === 1 ? small[0].k : 'Others', v: small.flatMap(R => R.v), w: small.reduce((a, R) => a + R.w, 0)});
  const dpr = Math.min(2, window.devicePixelRatio || 1), FF = getComputedStyle(document.body).fontFamily || 'sans-serif', cx = W / 2, cy = H * 0.5;
  // every orbit its own plane: a turn (ph) and a flattening (kf); fit the set to the frame, then size the Earth to it
  const PHS = [-0.40, 0.30, -0.14, 0.42, -0.28, 0.10, -0.36, 0.20, -0.06], KS = [0.36, 0.30, 0.44, 0.27, 0.40, 0.33, 0.29, 0.38, 0.31], n = rings.length, rho0 = 0.35;
  rings.forEach((R, i) => { R.rho = n === 1 ? 0.7 : rho0 + (1 - rho0) * i / (n - 1); R.ph = PHS[i % 9] * (1 - 0.55 * (n === 1 ? 0 : i / (n - 1))); R.kf = KS[i % 9]; R.cp = Math.cos(R.ph); R.sp = Math.sin(R.ph);
    R.ex = R.rho * Math.hypot(R.cp, R.kf * R.sp); R.ey = R.rho * Math.hypot(R.sp, R.kf * R.cp); });
  const RX = Math.min(W * 0.455 / Math.max(...rings.map(R => R.ex)), H * 0.41 / Math.max(...rings.map(R => R.ey)));
  const RE = Math.min(RX * rho0 / 1.24, H * 0.2), sc = Math.max(0.6, Math.min(1.1, RX / 520));
  rings.forEach(R => { R.r = Math.max(R.rho * RX, RE * 1.24); });
  const P = (R, th) => { const x = R.r * Math.cos(th), y = R.r * R.kf * Math.sin(th); return [cx + x * R.cp - y * R.sp, cy + x * R.sp + y * R.cp]; };
  const used = new Set(), bodies = [];
  rings.forEach((R, i) => { R.kind = craftKind(R.k); if (used.has(R.kind.col)) R.kind = {body: R.kind.body, col: palette(i)}; used.add(R.kind.col);
    const T = 46 * Math.pow(R.r / rings[0].r, 1.5), off = (i * 67 + 25) % 360;     // Kepler: period grows with r^1.5
    R.v.sort((a, b) => (b.wt || 0) - (a.wt || 0)).forEach((h, j) => { const w = (15 + Math.sqrt(h.wt || 0) * 112) * sc;
      bodies.push({h, R, th0: (off + j * 360 / R.v.length) * Math.PI / 180, om: 6.2832 / T, w, sp: craftSprite(R.kind, w, dpr), big: null}); }); });
  {                                                         // cash: the station, one standard size, on its own low tilted orbit
    const cw = aum > 0 ? (d.cash || 0) / aum : 0, rOut = Math.max(RE * 1.3, ...rings.map(q => q.r));
    const R = {k: 'Cash', iss: true, r: rOut * 1.04, kf: 0.46, ph: -0.12, kind: {body: 'iss', col: '#E2CFA0'}, w: cw, v: []}; R.cp = Math.cos(R.ph); R.sp = Math.sin(R.ph);
    rings.push(R);
    bodies.push({h: {name: 'Cash', cash: true, wt: cw, value: d.cash || 0, dayPct: null}, R, th0: 1.2, om: 6.2832 / 70, w: 66 * sc, sp: null, big: null});
  }
  const named = new Set(bodies.filter(b => !b.h.cash).sort((a, b) => (b.h.wt || 0) - (a.h.wt || 0)).slice(0, W < 600 ? 5 : 10)); bodies.forEach(b => { if (b.h.cash) named.add(b); b.lab = (b.h.cash ? 'CASH' : String(b.h.ticker || tk(b.h.symbol || '')).toUpperCase()).split('').join(' '); });
  const share = d.share || 'of fund', cashTxt = v => (window.V2_CASH_TXT ? window.V2_CASH_TXT(v) : money(v || 0));   // [v2]
  box.innerHTML = `<canvas class="cv-cv" width="${Math.round(W * dpr)}" height="${Math.round(H * dpr)}" style="width:${W}px;height:${H}px"></canvas>
    <div class="cv-leg"><div class="lh">Orbits, by basket</div>${rings.map((R, i) => `<div class="lr" data-i="${i}"><canvas width="${Math.round(46 * dpr)}" height="${Math.round(30 * dpr)}" data-i="${i}"></canvas><span>${esc(R.k)}</span><b>${R.iss ? cashTxt(d.cash) : /*[v2]*/ d.kind === 'fund' ? R.v.length + ' stocks' : (R.w * 100).toFixed(0) + '%'}</b></div>`).join('')}</div>
    <div class="cv-cap">${hs.length} satellite${hs.length === 1 ? '' : 's'} · ${rings.length} orbits${globe ? '' : ' · drawn as an orrery: this browser could not show the Earth'}</div><div class="cv-tip" hidden></div><div class="cv-ind" hidden></div>`;
  const legEl = $('.cv-leg', box), legBox = legEl && legEl.offsetWidth ? {r: legEl.offsetLeft + legEl.offsetWidth + 4, t: legEl.offsetTop - 16} : null;   // names keep clear of the legend
  $$('.cv-leg canvas', box).forEach(c => { const R = rings[+c.dataset.i], q = c.getContext('2d'); q.scale(dpr, dpr); q.translate(23, 15); if (R.iss) stationDraw(q, 44, 0); else craftDraw(q, R.kind, 40, 0); });
  const cv = $('canvas.cv-cv', box), g = cv.getContext('2d');
  const sky = skyCanvas(W, H, dpr, cx, cy);
  let sd = 4711; const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
  const tw = []; for (let i = 0; i < 44; i++) tw.push({x: rnd() * W, y: rnd() * H, s: 0.5 + rnd() * 0.7, ph: rnd() * 6.28, sp: 0.5 + rnd() * 1.4});
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const ES = Math.min(2048, Math.ceil(RE * EARTH_VIEW.halo * dpr) * 2), ED = RE * EARTH_VIEW.halo * 2;
  const RL = 66 * sc, rk = {stack: rocketSprite(RL, dpr, 'stack'), upper: rocketSprite(RL, dpr, 'upper'), booster: rocketSprite(RL, dpr, 'booster')};
  const o = box._orb = {raf: 0, dead: false, lost: 0, t: 0, last: 0, age: still || again ? 9 : 0, hover: -1, pos: [], rockets: [], pulses: [], nextLaunch: 3, frame: 0, legR: null, legPin: null};
  o.crew = {phase: 'aboard', face: 1, faceV: 1, tilt: 0, tiltT: 0, tgt: -1, nextAim: 1.5, until: 26};
  const issI = bodies.findIndex(b => b.R.iss), watchList = bodies.map((b, i) => i).filter(i => !bodies[i].R.iss).sort((a, b) => (bodies[b].h.wt || 0) - (bodies[a].h.wt || 0)).slice(0, 10);
  const posAt = (b, t) => { const th = b.th0 + b.om * t, p = P(b.R, th); return {th, x: p[0], y: p[1], dep: Math.sin(th)}; };
  const bez = (p, u) => { const v = 1 - u, a = v * v * v, b = 3 * v * v * u, c = 3 * v * u * u, e = u * u * u; return [a * p[0][0] + b * p[1][0] + c * p[2][0] + e * p[3][0], a * p[0][1] + b * p[1][1] + c * p[2][1] + e * p[3][1]]; };
  const facingPad = (t, min) => { for (const pd of SPACEPORTS) { const s = earthSpot(pd[0], pd[1], t); if (s[2] > min) return pd; } return null; };
  const launch = t => {                                     // pick a satellite in clear sky a few seconds ahead and fly to where it will be
    for (let k = 0; k < 12; k++) {
      const i = Math.floor(rnd() * bodies.length), b = bodies[i]; if (b.R.iss) continue;
      const T = 11 + rnd() * 4, a = posAt(b, t + T); if (Math.hypot(a.x - cx, a.y - cy) < RE * 1.22 || a.x < 30 || a.x > W - 30 || a.y < 30 || a.y > H - 30) continue;
      const pad = facingPad(t, 0.35); if (!pad) return;
      const s0 = earthSpot(pad[0], pad[1], t), p0 = [cx + s0[0] * RE, cy + s0[1] * RE], ux = a.x - p0[0], uy = a.y - p0[1], ul = Math.hypot(ux, uy) || 1, side = rnd() < 0.5 ? -1 : 1;
      const c1 = [p0[0] + ux * 0.3 - uy * 0.28 * side, p0[1] + uy * 0.3 + ux * 0.28 * side];
      const R = b.R, vx0 = -R.r * Math.sin(a.th), vy0 = R.r * R.kf * Math.cos(a.th), vx = vx0 * R.cp - vy0 * R.sp, vy = vx0 * R.sp + vy0 * R.cp, vl = Math.hypot(vx, vy) || 1;
      o.rockets.push({i, t0: t, T, pad, p: [p0, c1, [a.x - vx / vl * ul * 0.32, a.y - vy / vl * ul * 0.32], [a.x, a.y]]}); o.nextLaunch = t + T + 4 + rnd() * 6; return;
    }
  };
  const glow = (x, y, r, f) => { g.globalCompositeOperation = 'lighter'; const q = g.createRadialGradient(x, y, 0, x, y, r); q.addColorStop(0, `rgba(255,236,190,${0.9 * f})`); q.addColorStop(0.3, `rgba(255,170,80,${0.4 * f})`); q.addColorStop(1, 'rgba(255,140,60,0)'); g.fillStyle = q; g.beginPath(); g.arc(x, y, r, 0, 6.283); g.fill(); g.globalCompositeOperation = 'source-over'; };
  const flame = (L, len, wide) => { const q = g.createLinearGradient(-L * 0.5, 0, -L * 0.5 - len, 0); q.addColorStop(0, 'rgba(255,255,240,.95)'); q.addColorStop(0.3, 'rgba(255,196,90,.8)'); q.addColorStop(1, 'rgba(255,90,30,0)');
    g.globalCompositeOperation = 'lighter'; g.fillStyle = q; g.beginPath(); g.moveTo(-L * 0.5, -L * wide); g.quadraticCurveTo(-L * 0.5 - len * 0.6, -L * wide * 1.4, -L * 0.5 - len, 0); g.quadraticCurveTo(-L * 0.5 - len * 0.6, L * wide * 1.4, -L * 0.5, L * wide); g.closePath(); g.fill(); g.globalCompositeOperation = 'source-over'; };
  const star = () => {                                      // the orrery's centre when the Earth cannot be drawn
    const r = RE; let q = g.createRadialGradient(cx, cy, r * 0.2, cx, cy, r * 2.4); q.addColorStop(0, 'rgba(255,220,150,.5)'); q.addColorStop(1, 'rgba(255,200,120,0)'); g.fillStyle = q; g.beginPath(); g.arc(cx, cy, r * 2.4, 0, 6.283); g.fill();
    q = g.createRadialGradient(cx - r * 0.3, cy - r * 0.35, r * 0.1, cx, cy, r); q.addColorStop(0, '#FFF8E4'); q.addColorStop(0.5, '#F7C873'); q.addColorStop(1, '#C9762B'); g.fillStyle = q; g.beginPath(); g.arc(cx, cy, r, 0, 6.283); g.fill(); };
  // [v2] each orbit's basket name, placed once at a clear spot on its near half (off the globe, the title and the list)
  let tags = null;
  const ringTags = focus => {
    if (!window.V2_RING_LABEL || d.kind !== 'fund') return;   // all-baskets cover only
    const font = `650 9.5px ${FF}`;
    g.font = font; if ('letterSpacing' in g) g.letterSpacing = '0.9px';
    if (!tags) {
      tags = [];
      const ov = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
      const boxes = [{x0: 0, y0: 0, x1: Math.min(W, 720), y1: 95}, {x0: W - 210, y0: 0, x1: W, y1: 48},
        {x0: 0, y0: H - 430, x1: 300, y1: H}, {x0: W - 330, y0: H - 66, x1: W, y1: H}];
      // try the orbit's two ends first (rings are far apart there), alternating sides ring by ring, then work inward
      const side = (s, k) => (s ? 0.22 + k * 0.08 : Math.PI - 0.22 - k * 0.08);
      let n = 0;
      rings.forEach(R => {
        if (R.iss) return;
        const s0 = n++ % 2 === 0, ths = []; for (let k = 0; k <= 16; k++) ths.push(side(s0, k), side(!s0, k));
        for (let k = 0; k <= 16; k++) ths.push(-side(s0, k), -side(!s0, k));   // fallback: the far half (still off the globe)
        const text = String(window.V2_RING_LABEL(R.k) || R.k).toUpperCase(), tw = g.measureText(text).width + 10;
        // a wide berth round the globe first; the innermost orbit never gets that far out, so then a narrower one
        place: for (const clear of [1.3, 1.08]) for (const th of ths) {
          const [x, y] = P(R, th), bx = {x0: x - tw / 2, x1: x + tw / 2, y0: y - 9, y1: y + 6};
          if (bx.x0 < 6 || bx.x1 > W - 6 || bx.y1 > H - 6 || Math.hypot(x - cx, y - cy) < RE * clear || boxes.some(b => ov(bx, b))) continue;
          boxes.push(bx); tags.push({R, text, x, y}); break place;
        }
      });
    }
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
    for (const tg of tags) {
      const on = focus === tg.R, dim = focus && !on ? 0.45 : 1;
      g.strokeStyle = 'rgba(3,4,12,.9)'; g.lineWidth = 3.5; g.strokeText(tg.text, tg.x, tg.y - 1);
      g.fillStyle = rgba(tg.R.kind.col.length === 7 ? tg.R.kind.col : '#E7C98B', (on ? 1 : 0.88) * dim); g.fillText(tg.text, tg.x, tg.y - 1);
    }
    if ('letterSpacing' in g) g.letterSpacing = '0px';
    g.textBaseline = 'alphabetic';
  };
  const draw = () => {
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'; g.drawImage(sky, 0, 0, W, H);
    const t = o.t, ease = 1 - Math.pow(1 - Math.min(1, o.age / 1.6), 3);
    g.fillStyle = '#fff'; for (const s of tw) { g.globalAlpha = 0.12 + 0.5 * (0.5 + 0.5 * Math.sin(t * s.sp + s.ph)); g.beginPath(); g.arc(s.x, s.y, s.s, 0, 6.283); g.fill(); } g.globalAlpha = 1;
    o.pos = bodies.map((b, i) => { const q = posAt(b, t), k = 1 + 0.15 * q.dep; return {i, b, th: q.th, x: q.x, y: q.y, dep: q.dep, k, rad: b.w * k * 0.5 * (0.5 + 0.5 * ease)}; });
    const hv = o.hover >= 0 ? o.pos[o.hover] : null, focus = hv ? hv.b.R : o.legR;
    const orbit = (R, far) => { const on = focus === R, dim = focus && !on ? 0.5 : 1;
      g.beginPath(); g.ellipse(cx, cy, R.r, R.r * R.kf, R.ph, far ? Math.PI : 0, far ? 6.2832 : Math.PI);
      if (on) { g.globalCompositeOperation = 'lighter'; g.strokeStyle = rgba(R.kind.col, far ? 0.10 : 0.18); g.lineWidth = 4; g.stroke(); g.globalCompositeOperation = 'source-over'; }
      g.strokeStyle = on ? rgba(R.kind.col, far ? 0.55 : 0.95) : `rgba(226,214,190,${(far ? 0.13 : 0.34) * dim})`; g.lineWidth = on ? 1.3 : far ? 0.7 : 0.9; g.stroke(); };
    const sat = p => { const b = p.b, R = b.R, a = (0.74 + 0.26 * (p.dep + 1) / 2) * ease * (focus && focus !== R && hv !== p ? 0.3 : 1);
      const arc = Math.min(1.2, (40 + b.w * 1.6) / R.r), N = 12; g.lineCap = 'round'; g.globalCompositeOperation = 'lighter';
      for (let k = 0; k < N; k++) { const q0 = P(R, p.th - arc * k / N), q1 = P(R, p.th - arc * (k + 1) / N); g.strokeStyle = `rgba(240,230,205,${0.32 * a * Math.pow(1 - k / N, 1.7)})`; g.lineWidth = Math.max(0.6, 1.6 * (1 - k / N)); g.beginPath(); g.moveTo(q0[0], q0[1]); g.lineTo(q1[0], q1[1]); g.stroke(); }
      g.globalCompositeOperation = 'source-over';
      const vx0 = -Math.sin(p.th), vy0 = R.kf * Math.cos(p.th), ang = Math.atan2(vx0 * R.sp + vy0 * R.cp, vx0 * R.cp - vy0 * R.sp);
      const grow = 0.5 + 0.5 * ease, mag = hv === p ? 2.3 : 1, rot = R.kind.body === 'jet' ? ang + Math.PI / 2 : 0.09 * Math.sin(t * 0.7 + b.th0 * 3);
      g.save(); g.translate(p.x, p.y); g.globalAlpha = mag > 1 ? 1 : a;
      if (R.iss) { const iw = b.w * p.k * grow * mag, seat = stationDraw(g, iw, t); o.issAt = [p.x + seat[0], p.y + seat[1]]; o.issW = iw;
        if (o.crew.phase === 'aboard') { g.save(); g.translate(seat[0], seat[1] - iw * 0.07); g.scale(o.crew.faceV, 1); g.rotate(o.crew.tilt); craftDraw(g, {body: 'astro', col: '#E2CFA0'}, iw * 0.42, t); g.restore(); } }
      else { let spr = b.sp; if (mag > 1) spr = b.big || (b.big = craftSprite(R.kind, b.w, dpr * 2.4)); const S = b.sp.S * p.k * grow * mag; g.rotate(rot); g.drawImage(spr.c, -S / 2, -S / 2, S, S); }
      g.restore();
      const dp = b.h.dayPct, ww = b.w * p.k * grow * mag;                   // the session's direction: one small dot
      if (dp != null && Math.abs(dp) >= 0.002) { const qx = p.x + ww * 0.3, qy = p.y - ww * 0.3; g.globalAlpha = 1; g.beginPath(); g.arc(qx, qy, 3.2, 0, 6.283); g.fillStyle = 'rgba(5,8,22,.95)'; g.fill(); g.beginPath(); g.arc(qx, qy, 2.1, 0, 6.283); g.fillStyle = dp > 0 ? '#4CC38A' : '#F0726A'; g.fill(); }
      g.globalAlpha = 1; };
    const order = o.pos.slice().sort((a, b) => a.dep - b.dep);
    rings.forEach(R => orbit(R, true)); order.filter(p => p.dep < 0 && p !== hv).forEach(sat); if (hv && hv.dep < 0) sat(hv);
    if (globe) { if (o.frame % 2 === 0 || !EARTH.drawn) EARTH.drawn = earthRender(ES, t); if (EARTH.drawn) { g.globalAlpha = ease; g.drawImage(EARTH.cv, cx - ED / 2, cy - ED / 2, ED, ED); g.globalAlpha = 1; } }
    else star();
    o.frame++;
    rings.forEach(R => orbit(R, false)); order.filter(p => p.dep >= 0 && p !== hv).forEach(sat); if (hv && hv.dep >= 0) sat(hv);
    ringTags(focus);   // [v2]
    if (globe && !still && ease >= 1) {                     // rockets: glow at lift-off, a plume, stages parting, the booster flying home, a ring at docking
      if (t >= o.nextLaunch && !o.rockets.length) { o.nextLaunch = t + 1.5; launch(t); }
      o.rockets = o.rockets.filter(r => { if ((t - r.t0) / r.T >= 1) { o.pulses.push({i: r.i, t0: t}); return false; } return true; });
      const SEP = 0.3, TB = 6.2, uOf = s => s * s * (3 - 2 * s) * 0.55 + s * 0.45, growOf = s => 0.34 + 0.66 * Math.min(1, s / 0.38);
      for (const r of o.rockets) { const s = (t - r.t0) / r.T, u = uOf(s), grow = growOf(s), parted = s >= SEP;
        if (s < 0.22) glow(r.p[0][0], r.p[0][1], 26 * sc, 1 - s / 0.22);
        g.globalCompositeOperation = 'lighter'; g.lineCap = 'round'; g.lineJoin = 'round';
        const N = 26, back = Math.min(u, 0.36), pts = []; for (let k = 0; k <= N; k++) pts.push(bez(r.p, u - back * k / N));
        [[8, 0.09], [4, 0.2], [1.6, 0.6]].forEach(([wd, al]) => { const q = g.createLinearGradient(pts[0][0], pts[0][1], pts[N][0], pts[N][1]); q.addColorStop(0, `rgba(255,238,204,${al})`); q.addColorStop(0.4, `rgba(255,214,170,${al * 0.55})`); q.addColorStop(1, 'rgba(255,200,150,0)');
          g.strokeStyle = q; g.lineWidth = wd * sc * grow * (parted ? 0.7 : 1); g.beginPath(); pts.forEach((pt, k) => k ? g.lineTo(pt[0], pt[1]) : g.moveTo(pt[0], pt[1])); g.stroke(); });
        g.globalCompositeOperation = 'source-over';
        if (parted) { const tb = (s - SEP) * r.T / TB;                         // the booster coasts, turns tail-first and lands on its pad
          if (tb < 1.12) { const ps = bez(r.p, uOf(SEP)), pa = bez(r.p, uOf(SEP) + 0.06), hd = [pa[0] - ps[0], pa[1] - ps[1]];
            const sp = earthSpot(r.pad[0], r.pad[1], t), home = [cx + sp[0] * RE, cy + sp[1] * RE], seen = sp[2] > 0.05;
            if (tb < 1) { const e2 = 1 - Math.pow(1 - tb, 1.8), v = 1 - e2, c0 = [ps[0] + hd[0] * 3.2, ps[1] + hd[1] * 3.2];
              const bx = v * v * ps[0] + 2 * v * e2 * c0[0] + e2 * e2 * home[0], by = v * v * ps[1] + 2 * v * e2 * c0[1] + e2 * e2 * home[1];
              const e3 = Math.min(1, e2 + 0.02), v3 = 1 - e3, nx = v3 * v3 * ps[0] + 2 * v3 * e3 * c0[0] + e3 * e3 * home[0] - bx, ny = v3 * v3 * ps[1] + 2 * v3 * e3 * c0[1] + e3 * e3 * home[1] - by;
              const up = Math.atan2(hd[1], hd[0]), down = Math.atan2(-ny, -nx), turn = Math.min(1, tb / 0.28), dA = Math.atan2(Math.sin(down - up), Math.cos(down - up)), ang = up + dA * turn * turn * (3 - 2 * turn);
              const Lb = RL * (growOf(SEP) - (growOf(SEP) - 0.6) * e2);
              g.save(); g.translate(bx, by); g.rotate(ang); g.globalAlpha = seen ? 1 : 0.25;
              if (tb < 0.1 || tb > 0.62) flame(Lb, Lb * (tb > 0.62 ? 0.8 + 0.25 * Math.sin(t * 47) : 0.3), 0.07);
              const Sb = rk.booster.S * Lb / RL; g.drawImage(rk.booster.c, -Sb / 2, -Sb / 2, Sb, Sb); g.restore(); g.globalAlpha = 1;
            } else if (seen) glow(home[0], home[1], 24 * sc, 1 - (tb - 1) / 0.12); } }
        const p0 = bez(r.p, u), p1 = bez(r.p, Math.min(1, u + 0.01)), ang = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]), L = RL * grow, spr = parted ? rk.upper : rk.stack;
        if (parted && s < SEP + 0.035) glow(p0[0], p0[1], 12 * sc, 1 - (s - SEP) / 0.035);
        g.save(); g.translate(p0[0], p0[1]); g.rotate(ang);
        if (parted) { g.translate(L * 0.54, 0); flame(L, L * (0.34 + 0.14 * Math.sin(t * 41 + r.i)), 0.045); g.translate(-L * 0.54, 0); }
        else flame(L, L * (0.6 + 0.25 * Math.sin(t * 41 + r.i) + 0.1 * Math.sin(t * 67)), 0.07);
        const S2 = spr.S * grow; g.drawImage(spr.c, -S2 / 2, -S2 / 2, S2, S2); g.restore(); }
    }
    g.globalCompositeOperation = 'lighter';                 // docking rings
    o.pulses = o.pulses.filter(pu => { const s = (t - pu.t0) / 1.1; if (s >= 1) return false; const q = o.pos[pu.i]; g.strokeStyle = rgba(q.b.R.kind.col, 0.9 * (1 - s)); g.lineWidth = 1.6 * (1 - s) + 0.4; g.beginPath(); g.arc(q.x, q.y, q.rad * 0.6 + 34 * s * sc, 0, 6.283); g.stroke();
      g.fillStyle = `rgba(255,244,214,${0.5 * (1 - s) * (1 - s)})`; g.beginPath(); g.arc(q.x, q.y, q.rad * (0.5 + 0.5 * s), 0, 6.283); g.fill(); return true; });
    g.globalCompositeOperation = 'source-over';
    if (issI >= 0 && ease >= 1) crew(t);
    g.textBaseline = 'middle'; g.lineJoin = 'round';        // the heaviest holdings carry their names on a fine leader
    for (const p of o.pos) { if (!named.has(p.b) && hv !== p) continue;
      const ox = p.x - cx, oy = p.y - cy, ol = Math.hypot(ox, oy) || 1; if (p.dep < 0 && ol < RE * 1.02) continue;
      const a = (0.55 + 0.45 * (p.dep + 1) / 2) * ease * (hv && hv !== p ? 0.45 : 1), ux = ox / ol, uy = oy / ol - 0.35, ul = Math.hypot(ux, uy) || 1;
      const sx = p.x + ux / ul * (p.rad * 0.7 + 3), sy = p.y + uy / ul * (p.rad * 0.7 + 3), ex = p.x + ux / ul * (p.rad * 0.7 + 17), ey = p.y + uy / ul * (p.rad * 0.7 + 17);
      g.font = `600 10px ${FF}`; const lw = g.measureText(p.b.lab).width + 4;   // keep the name inside the frame: flip sides near an edge
      let right = ux >= 0; if (right && ex + 12 + lw > W - 6) right = false; else if (!right && (ex - 12 - lw < 6 || (legBox && ex - 12 - lw < legBox.r && ey + 12 > legBox.t))) right = true; const tx = ex + (right ? 12 : -12);
      g.globalAlpha = a; g.strokeStyle = 'rgba(231,201,139,.65)'; g.lineWidth = 0.8; g.beginPath(); g.moveTo(sx, sy); g.lineTo(ex, ey); g.lineTo(ex + (right ? 8 : -8), ey); g.stroke();
      g.textAlign = right ? 'left' : 'right'; g.strokeStyle = 'rgba(3,4,12,.88)'; g.lineWidth = 3.5;
      g.font = `600 10px ${FF}`; g.strokeText(p.b.lab, tx, ey - 5); g.fillStyle = '#F3EFE4'; g.fillText(p.b.lab, tx, ey - 5);
      const wt = p.b.h.cash ? cashTxt(p.b.h.value) : (/*[v2]*/ (p.b.h.bwt ?? p.b.h.wt ?? 0) * 100).toFixed(1) + '%'; g.font = `500 9.5px ${FF}`; g.strokeText(wt, tx, ey + 7); g.fillStyle = 'rgba(231,201,139,.92)'; g.fillText(wt, tx, ey + 7); }
    g.globalAlpha = 1;
  };
  const crew = t => {                                       // the crew member watches holdings; now and then goes home in a capsule and comes back up
    const C = o.crew, dt = Math.min(0.05, Math.max(0, t - (C.tl || t))); C.tl = t;
    if (C.phase === 'aboard' && o.issAt) {
      if (t >= C.nextAim) { const pool = watchList.filter(i => o.pos[i] && o.pos[i].dep >= -0.2 && i !== C.tgt); C.tgt = pool.length ? pool[Math.floor(rnd() * pool.length)] : -1; C.nextAim = t + 3.2 + rnd() * 2.4; C.aimT = t; }
      const q = C.tgt >= 0 ? o.pos[C.tgt] : null;
      if (q) { const dx = q.x - o.issAt[0], dy = q.y - o.issAt[1]; C.face = dx >= 0 ? 1 : -1; C.tiltT = Math.max(-0.55, Math.min(0.55, Math.atan2(dy, Math.abs(dx)) * 0.6)); }
      C.faceV += (C.face - C.faceV) * Math.min(1, dt * 5); C.tilt += (C.tiltT - C.tilt) * Math.min(1, dt * 3);
      if (q && Math.abs(C.faceV - C.face) < 0.08 && t - C.aimT > 0.8) {        // the sightline from the binoculars
        const k = Math.min(1, (t - C.aimT - 0.8) / 0.6), a2 = 0.55 * k, bx = o.issAt[0] + C.faceV * o.issW * 0.09, by = o.issAt[1] - o.issW * 0.12;
        g.save(); g.setLineDash([1.5, 4]); g.strokeStyle = `rgba(233,214,164,${a2 * 0.55})`; g.lineWidth = 0.8; g.beginPath(); g.moveTo(bx, by); g.lineTo(q.x, q.y); g.stroke(); g.setLineDash([]);
        g.strokeStyle = `rgba(233,214,164,${a2})`; g.lineWidth = 0.9; g.beginPath(); g.arc(q.x, q.y, q.rad + 7 + 2 * Math.sin(t * 3), 0, 6.283); g.stroke(); g.restore(); }
      if (!still && globe && t >= C.until) { const pad = facingPad(t + 11, 0.4); if (pad) { C.phase = 'down'; C.t0 = t; C.T = 11; C.pad = pad; C.p0 = o.issAt.slice(); } else C.until = t + 3; }
    } else if (C.phase === 'down') {
      const u = Math.min(1, (t - C.t0) / C.T), s2 = earthSpot(C.pad[0], C.pad[1], t), p3 = [cx + s2[0] * RE, cy + s2[1] * RE], ox = (p3[0] - cx) / RE, oy = (p3[1] - cy) / RE;
      const P4 = [C.p0, [C.p0[0] + (C.p0[0] - cx) * 0.25, C.p0[1] - RE * 0.35], [p3[0] + ox * RE * 0.9, p3[1] + oy * RE * 0.9 - RE * 0.2], p3];
      const e = u * u * (3 - 2 * u), a = bez(P4, e), b2 = bez(P4, Math.min(1, e + 0.01));
      g.save(); g.translate(a[0], a[1]); g.rotate(Math.atan2(b2[1] - a[1], b2[0] - a[0])); g.globalAlpha = u > 0.92 ? (1 - u) / 0.08 : 1; crewCraft(g, 22 * sc * (1 - 0.45 * u), 'capsule', Math.max(0, (u - 0.55) / 0.45)); g.restore(); g.globalAlpha = 1;
      if (u >= 1) { C.phase = 'ground'; C.t0 = t; }
    } else if (C.phase === 'ground') {
      if (t - C.t0 < 1.2) { const s2 = earthSpot(C.pad[0], C.pad[1], t); glow(cx + s2[0] * RE, cy + s2[1] * RE, 16 * sc, 0.8 * (1 - (t - C.t0) / 1.2)); }
      if (t - C.t0 > 7) { const pad = facingPad(t, 0.4); if (pad) { const T = 12, f = posAt(bodies[issI], t + T); C.phase = 'up'; C.t0 = t; C.T = T; C.pad = pad; C.to = [f.x, f.y]; } }
    } else if (C.phase === 'up') {
      const u = Math.min(1, (t - C.t0) / C.T), s2 = earthSpot(C.pad[0], C.pad[1], C.t0), p0 = [cx + s2[0] * RE, cy + s2[1] * RE], ox = (p0[0] - cx) / RE, oy = (p0[1] - cy) / RE;
      const live = posAt(bodies[issI], t + (1 - u) * C.T), to = [C.to[0] * (1 - u) + live.x * u, C.to[1] * (1 - u) + live.y * u];
      const P4 = [p0, [p0[0] + ox * RE * 0.8, p0[1] + oy * RE * 0.8 - RE * 0.3], [to[0] - (to[0] - cx) * 0.15, to[1] + RE * 0.25], to];
      const e = u * u * (3 - 2 * u) * 0.6 + u * 0.4, a = bez(P4, e), b2 = bez(P4, Math.min(1, e + 0.01));
      if (u < 0.15) glow(p0[0], p0[1], 22 * sc, 1 - u / 0.15);
      g.save(); g.translate(a[0], a[1]); g.rotate(Math.atan2(b2[1] - a[1], b2[0] - a[0])); crewCraft(g, 26 * sc * (0.5 + 0.5 * Math.min(1, u / 0.3)), 'rocket', u < 0.88 ? 0.75 + 0.25 * Math.sin(t * 40) : Math.max(0, 1 - (u - 0.88) / 0.12)); g.restore();
      if (u >= 1) { C.phase = 'aboard'; C.until = t + 24 + rnd() * 10; C.nextAim = t + 0.6; o.pulses.push({i: issI, t0: t}); }
    }
  };
  const tick = ts => {
    if (o.dead) return;
    if (!box.isConnected) { if (++o.lost > 3) { o.dead = true; return; } } else o.lost = 0;
    const dt = o.last ? Math.min(0.05, (ts - o.last) / 1000) : 0; o.last = ts;
    const host = box.closest('.cover');
    if (box.isConnected && !(typeof SPL !== "undefined" && SPL.on)   /* [v2] const SPL is not on window */ && !document.hidden && !(host && host.classList.contains('cv-idle'))) { o.age += dt; if (o.hover < 0) o.t += dt; draw(); }
    o.raf = requestAnimationFrame(tick);
  };
  draw(); if (!still) o.raf = requestAnimationFrame(tick);
  // pointer: hover names a satellite and stops the clock; click opens the stock
  const tip = $('.cv-tip', box), panel = $('.cv-ind', box), when = d.when || 'today';
  const pick = e => { const r = box.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top; let best = -1, bd = 1e9;
    for (const p of o.pos) { if (p.dep < 0 && Math.hypot(p.x - cx, p.y - cy) < RE) continue; const dd = Math.hypot(p.x - x, p.y - y) - p.rad * 0.8; if (dd < 6 && dd < bd) { bd = dd; best = p.i; } } return {best, x, y, w: r.width}; };
  const legOn = R => $$('.cv-leg .lr', box).forEach(row => row.classList.toggle('on', !!R && rings[+row.dataset.i] === R));
  const out = () => { if (o.hover < 0) return; o.hover = -1; legOn(o.legPin); tip.hidden = true; cv.style.cursor = ''; if (still) draw(); };
  cv.addEventListener('pointermove', e => {
    if (box.closest('.cover.strip')) return;
    const {best, x, y, w} = pick(e); if (best < 0) { out(); return; }
    if (best !== o.hover) { o.hover = best; const b = bodies[best], h = b.h, dp = h.dayPct; legOn(b.R);
      tip.innerHTML = h.cash ? `<b>Cash</b><span>${cashTxt(h.value)} · ${pct(h.wt)} ${esc(share)} plus cash</span>`
        : `<b>${esc(h.name)}</b><span>${esc(b.R.k)} · ${/*[v2]*/ pct(h.bwt ?? h.wt)} ${esc(h.bwt != null ? 'of the basket' : share)}</span><span>${dp == null ? '' : `<i class="${dp >= 0 ? 'up' : 'dn'}">${spct(dp)} ${esc(when)}</i> · `}${h.nBooks ? `${h.nBooks} book${h.nBooks === 1 ? '' : 's'} · ` : ''}click to open</span>`;
      tip.hidden = false; cv.style.cursor = h.cash ? 'default' : 'pointer'; if (still) draw(); }
    tip.style.left = Math.max(4, Math.min(w - tip.offsetWidth - 4, x + 14)) + 'px'; tip.style.top = Math.max(4, y - tip.offsetHeight - 12 < 4 ? y + 18 : y - tip.offsetHeight - 12) + 'px';
  });
  cv.addEventListener('pointerleave', out);
  cv.addEventListener('click', e => { if (box.closest('.cover.strip')) return; const {best} = pick(e); if (best < 0) { closeInd(); return; } const h = bodies[best].h; if (!h.cash && h.symbol) { if (window.v2Open) window.v2Open(h.symbol, h.sector); else location.hash = '#stock/' + h.symbol; } });   // [v2]
  // the legend: hover lights an orbit, click lists its holdings
  const legSet = R => { o.legR = R || o.legPin || null; legOn(o.legR); if (still) draw(); };
  const closeInd = () => { o.legPin = null; panel.hidden = true; legSet(null); };
  const openInd = R => {
    if (o.legPin === R) { closeInd(); return; }
    o.legPin = R; legSet(R);
    if (R.iss) { const by = d.cashBy || [];
      panel.innerHTML = `<div class="ih"><span>Cash</span><b>${cashTxt(d.cash)}</b></div>` + (by.length ? `<div class="ic"><span></span><b>Cash</b><i>${/*[v2]*/ d.kind === 'fund' ? '' : 'Share'}</i></div>` + by.map(([nm, v]) => `<div class="ir"><span>${esc(nm)}</span><b>${cashTxt(v)}</b><i>${/*[v2]*/ d.kind === 'fund' ? '' : d.cash ? pct(v / d.cash) : '—'}</i></div>`).join('') : `<div class="ir"><span>${d.cash > 0 ? 'Of value plus cash' : 'No cash on hand'}</span><b>${d.cash > 0 ? pct(R.w) : ''}</b><i></i></div>`);
      panel.hidden = false; return; }
    const list = bodies.filter(b => b.R === R).sort((a, b) => (b.h.wt || 0) - (a.h.wt || 0));
    panel.innerHTML = `<div class="ih"><span>${esc(R.k)}</span><b>${/*[v2]*/ d.kind === 'fund' ? list.length + ' stocks' : pct(R.w)}</b></div><div class="ic"><span></span><b>Weight</b><i>${esc(when === 'today' ? 'Today' : when)}</i></div>` +
      list.map(b => { const h = b.h, dp = h.dayPct; return `<div class="ir" data-open="${esc(h.symbol)}"><span>${esc(shortName(h.name))}</span><b>${/*[v2]*/ pct(h.bwt ?? h.wt)}</b><i class="${dp == null ? '' : dp >= 0 ? 'up' : 'dn'}">${dp == null ? '–' : spct(dp)}</i></div>`; }).join('');
    panel.hidden = false; };
  $$('.cv-leg .lr', box).forEach(row => { const R = rings[+row.dataset.i];
    row.addEventListener('pointerenter', () => { if (o.hover < 0) legSet(R); });
    row.addEventListener('pointerleave', () => legSet(null));
    row.addEventListener('click', e => { if (box.closest('.cover.strip')) return; e.stopPropagation(); openInd(R); }); });
  panel.addEventListener('click', e => { const r = e.target.closest('.ir[data-open]'); if (r) { if (window.v2Open) window.v2Open(r.dataset.open); else location.hash = '#stock/' + r.dataset.open; } });   // [v2]
  const onKey = e => { if (!box.isConnected) { document.removeEventListener('keydown', onKey); return; } if (e.key === 'Escape' && o.legPin) closeInd(); };
  document.addEventListener('keydown', onKey);
}
let _cvRz = 0;
addEventListener('resize', () => { clearTimeout(_cvRz); _cvRz = setTimeout(() => { const n = COVER.node; if (n && n.isConnected && n._data) { COVER.sig = ''; coverDraw($('.cv-orb', n), n._data, true); } }, 300); });

/* the data each page hands the cover */
function coverFund(f, SW) {
  return {kind: 'fund', id: '', title: `${S.settings.brand || 'Portfolio'} · all books`, downLabel: 'Overview', share: 'of fund', when: SW.short, aum: f.totals.aum, cash: f.totals.cash,
    cashBy: f.books.filter(b => b.cash > 0).sort((a, b) => b.cash - a.cash).map(b => [b.name, b.cash]),
    holdings: f.holdings.map(h => ({symbol: h.symbol, ticker: h.ticker, name: h.name, sector: h.sector, wt: h.wt, value: h.value, dayPct: h.dayPct, nBooks: h.nBooks}))};
}
function coverBook(b, SW) {
  return {kind: 'book', id: b.id, title: b.name, downLabel: 'Holdings', share: 'of the book', when: SW.short, aum: b.value, cash: b.cash, cashBy: null,
    holdings: (b.holdings || []).map(h => ({symbol: h.symbol, ticker: h.ticker, name: h.name, sector: h.sector, wt: h.wt, value: h.value, dayPct: h.dayPct}))};
}
function coverMount(d) { const host = $('#cover'); if (!host) return; host._data = d; mountCover(host, d); if (COVER.node) COVER.node._data = d; }

/* the rail's Display settings: theme and the two cover switches */
function displayMenu(anchor) {
  let m = $('#dispMenu'); if (m) { m.remove(); return; }
  m = document.createElement('div'); m.id = 'dispMenu'; m.className = 'dispmenu';
  const dark = document.documentElement.classList.contains('dark');
  m.innerHTML = `<h4>Display</h4>
    <label><span>Dark theme</span><input type="checkbox" data-k="theme" ${dark ? 'checked' : ''}></label>
    <label><span>Overview cover</span><input type="checkbox" data-k="fund" ${coverOff('fund') ? '' : 'checked'}></label>
    <label><span>Book covers</span><input type="checkbox" data-k="book" ${coverOff('book') ? '' : 'checked'}></label>
    <label><span>Open on Gyan</span><input type="checkbox" data-k="gyan" ${localStorage.getItem('pf_gyan') === 'on' ? 'checked' : ''}></label>
    <p>The cover is the Earth with the holdings in orbit. It opens full size the first time each session, then as a strip you can click to open.</p>`;
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect(); m.style.left = Math.max(8, r.left) + 'px'; m.style.bottom = (innerHeight - r.top + 8) + 'px';
  $$('input', m).forEach(i => i.onchange = () => { const k = i.dataset.k; if (k === 'theme') { const b = $('#themeBtn'); if (b) b.click(); } else if (k === 'gyan') { localStorage.setItem('pf_gyan', i.checked ? 'on' : 'off'); toast(i.checked ? 'Opens on Gyan.' : 'Opens on the Overview.'); } else setCoverOff(k, !i.checked); });
  setTimeout(() => { const close = e => { if (!m.contains(e.target) && !anchor.contains(e.target)) { m.remove(); document.removeEventListener('pointerdown', close); } }; document.addEventListener('pointerdown', close); }, 0);
}
