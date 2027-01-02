// SMC Desk shared engine. One copy of the strategy, used by scanner.js (Node), index.html (window.SMC),
// backtest.js and engine.test.js. No network, no DOM, no secrets in here.
// Node:    const E = require('./engine.js').create({ MIN_RR: 2 });
// Browser: const E = SMC.create({ MIN_RR: 2 });
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; else root.SMC = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const TFMS = { '5m': 3e5, '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5 };
  const DEFAULTS = { VP_FILTER: false, VP_N: 96, VP_MIN_REL: 0.35, VP_MAX_ATR: 2, // volume check (off unless VP_FILTER=on): the entry price needs company (volume) and the point of control must be close
  SL_BUF_ATR: 0.5, // stop sits this many ATR beyond the swept extreme (was 0.1, almost on the sweep)
    MIN: 70, ADX_MIN: 20, MIN_STOP: 0, MIN_RR: 2, KZ_ONLY: false, EQ_TOL: 0.001, REQUIRE_LEVEL: true, MAX_TRADES: 3, CUT: 21,
    DISP_OUTER: 0.25,       // displacement candle must close in the outer 25% of its range
    LEGACY_SCORE: false,    // true = old scoring only (backtest baseline): no P/D, FVG, SMT, displacement cap
    PD_ONLY: false,         // with LEGACY_SCORE: switch on just the premium/discount chip (backtest row)
    HTF_ONLY: false,        // hard block against Daily/4H trend (default off)
    DAILY_LOSS_R: null, MAX_HEAT_R: null, MAX_SAME_DIR: 2, BE_AT_R: null, // risk desk (paper). null = off, MAX_SAME_DIR 0 = off
    DISABLED: [],           // switched-off setup combos as 'playbook|score band', e.g. 'box|70-79'. Blocks NEW orders only.
    CORR_HEAT: false,       // true = open heat counts correlated same-direction trades extra (needs MAX_HEAT_R to matter)
    CORR: { BTCUSDT: { ETHUSDT: 0.85, SOLUSDT: 0.75 }, ETHUSDT: { SOLUSDT: 0.80 } }, // pair correlations 0..1; same coin = 1, unknown pair = 0
    BLACKOUTS: [],          // [{ hm: '18:30', before: 10, after: 10 }] in the user's time zone
    PLAYBOOKS: 'smc'        // setup types to look for: smc (sweep+CHoCH+OB), pull (trend pullback), sess (Asia sweep in London), box (box breakout), amd (Judas swing, opt-in)
  };
  const SESS = [['asia', 'Asia', 0, 7], ['lkz', 'London killzone', 7, 10], ['lon', 'London', 10, 12], ['nkz', 'NY killzone', 12, 15], ['npm', 'NY PM', 15, 21]];

  // ---------- pure helpers ----------
  const ema = (a, n) => { const k = 2 / (n + 1); let e = a[0]; return a.map(v => e = v * k + e * (1 - k)); };
  const atr = (c, n = 14) => {
    let s = 0, q = 0;
    for (let i = Math.max(1, c.length - n); i < c.length; i++) {
      s += Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)); q++;
    }
    return s / q;
  };
  function piv(c, n = 3) {
    const H = [], L = [];
    for (let i = n; i < c.length - n; i++) {
      let h = 1, l = 1;
      for (let j = 1; j <= n; j++) {
        if (c[i].h <= c[i - j].h || c[i].h <= c[i + j].h) h = 0;
        if (c[i].l >= c[i - j].l || c[i].l >= c[i + j].l) l = 0;
      }
      if (h) H.push(i);
      if (l) L.push(i);
    }
    return { H, L };
  }
  function adx(c, n = 14) {
    if (c.length < n * 2) return 0;
    const tr = [], pdm = [], mdm = [];
    for (let i = 1; i < c.length; i++) {
      const up = c[i].h - c[i - 1].h, dn = c[i - 1].l - c[i].l;
      pdm.push(up > dn && up > 0 ? up : 0);
      mdm.push(dn > up && dn > 0 ? dn : 0);
      tr.push(Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)));
    }
    const sm = a => { let s = a.slice(0, n).reduce((x, y) => x + y, 0); const out = [s]; for (let i = n; i < a.length; i++) { s = s - s / n + a[i]; out.push(s); } return out; };
    const str = sm(tr), spdm = sm(pdm), smdm = sm(mdm), dx = [];
    for (let i = 0; i < str.length; i++) {
      const pdi = 100 * spdm[i] / (str[i] || 1), mdi = 100 * smdm[i] / (str[i] || 1);
      dx.push(100 * Math.abs(pdi - mdi) / ((pdi + mdi) || 1));
    }
    const adxArr = sm(dx).map(v => v / n);
    return adxArr.length ? adxArr[adxArr.length - 1] : 0;
  }
  const mir = c => c.map(x => ({ t: x.t, o: -x.o, h: -x.l, l: -x.h, c: -x.c }));
  const fx = v => v.toFixed(v > 1000 ? 1 : v > 10 ? 2 : 4);

  // ---------- time: trading day starts 05:00 in the user's zone ----------
  function validTz(z) { try { new Intl.DateTimeFormat('en', { timeZone: z }); return true; } catch (e) { return false; } }
  const _fmt = {};
  function localParts(ms, tz) {
    const f = _fmt[tz] || (_fmt[tz] = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }));
    const o = {};
    for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
    return o;
  }
  const localHour = (ms, tz) => parseInt(localParts(ms, tz).hour, 10) % 24;
  const _td = new Map();
  function tradingDay(ms, tz) {
    const key = tz + '|' + ms;
    let v = _td.get(key);
    if (v === undefined) {
      const o = localParts(ms - 5 * 3600e3, tz); v = `${o.year}-${o.month}-${o.day}`;
      if (_td.size > 60000) _td.clear();
      _td.set(key, v);
    }
    return v;
  }
  const killzone = ms => { const h = new Date(ms).getUTCHours(); return (h >= 7 && h < 10) || (h >= 12 && h < 15); };

  // ---------- structure helpers ----------
  const trendOf = c => {
    if (!c || c.length < 60) return null;
    const cl = c.map(x => x.c), e50 = ema(cl, 50).at(-1), e200 = ema(cl, Math.min(200, cl.length - 1)).at(-1), px = cl.at(-1);
    return e50 > e200 && px > e50 ? 'up' : e50 < e200 && px < e50 ? 'down' : 'flat';
  };
  // last close that broke a confirmed swing: BOS = with the previous break direction, CHoCH = against it
  function lastBreak(c, n = 2) {
    if (!c || c.length < 20) return null;
    const { H, L } = piv(c, n);
    let dir = 0, out = null, sh = null, sl = null, hi = 0, li = 0;
    for (let i = 0; i < c.length; i++) {
      while (hi < H.length && H[hi] + n <= i) { sh = { v: c[H[hi]].h, used: false }; hi++; }
      while (li < L.length && L[li] + n <= i) { sl = { v: c[L[li]].l, used: false }; li++; }
      if (sh && !sh.used && c[i].c > sh.v) { sh.used = true; out = { type: dir === -1 ? 'CHoCH' : 'BOS', dir: 1, level: sh.v, t: c[i].t }; dir = 1; }
      else if (sl && !sl.used && c[i].c < sl.v) { sl.used = true; out = { type: dir === 1 ? 'CHoCH' : 'BOS', dir: -1, level: sl.v, t: c[i].t }; dir = -1; }
    }
    return out;
  }
  // dealing range = the latest confirmed 1H swing and the opposite swing just before it (high to low); eq = 50%
  function dealingRange(h1) {
    if (!h1 || h1.length < 20) return null;
    const { H, L } = piv(h1, 2);
    if (!H.length || !L.length) return null;
    const ih = H[H.length - 1], il = L[L.length - 1];
    let hi, lo;
    if (ih > il) { hi = h1[ih].h; const p = [...L].reverse().find(i => i < ih); if (p === undefined) return null; lo = h1[p].l; }
    else { lo = h1[il].l; const p = [...H].reverse().find(i => i < il); if (p === undefined) return null; hi = h1[p].h; }
    return hi > lo ? { hi, lo, eq: (hi + lo) / 2 } : null;
  }
  // SMT: this coin swept the swing at pt, the peer did not (true), both did (false), no data (null)
  function smtCheck(dir, x, pc) {
    if (!pc || !pc.length || x.pt == null) return null;
    const k = pc.findIndex(q => q.t === x.pt), lg = dir === 'LONG';
    if (k < 0) return null;
    let ext = lg ? Infinity : -Infinity, seen = false;
    for (let j = k + 1; j < pc.length && pc[j].t <= x.t; j++) { seen = true; ext = lg ? Math.min(ext, pc[j].l) : Math.max(ext, pc[j].h); }
    if (!seen) return null;
    return lg ? ext >= pc[k].l : ext <= pc[k].h;
  }
  const peerOf = sym => sym === 'BTCUSDT' ? 'ETHUSDT' : (sym === 'ETHUSDT' || sym === 'SOLUSDT') ? 'BTCUSDT' : null;

  // ---------- sessions (UTC windows, shown in the user's zone) ----------
  function sessionRibbon(ms, tz) {
    const d = new Date(ms), mins = d.getUTCHours() * 60 + d.getUTCMinutes(), day0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const hm = t => { const o = localParts(t, tz); return o.hour.replace('24', '00') + ':' + o.minute; };
    const segs = SESS.map(([key, name, a, b]) => ({ key, name, from: hm(day0 + a * 36e5), to: hm(day0 + b * 36e5), kz: key === 'lkz' || key === 'nkz', on: mins >= a * 60 && mins < b * 60 }));
    let cur = segs.find(s => s.on), left, name, key;
    if (cur) { const b = SESS.find(s => s[0] === cur.key)[3]; left = b * 60 - mins; name = cur.name; key = cur.key; }
    else { name = 'Off hours'; key = 'off'; left = 1440 - mins; }
    const starts = [7 * 60, 12 * 60, 7 * 60 + 1440], nx = starts.find(s => s > mins), nk = nx >= 1440 || nx === 7 * 60 ? 'London killzone' : 'NY killzone';
    return { key, name, left, segs, nextKz: { name: nk, inMin: nx - mins }, killzone: key === 'lkz' || key === 'nkz' };
  }
  const hmText = m => (m >= 60 ? Math.floor(m / 60) + 'h ' : '') + (m % 60) + 'm';

  function create(cfg) {
    const C = Object.assign({}, DEFAULTS, cfg || {});

    function prevDayLevels(h1, tz) {
      const days = {};
      for (const x of h1) { const k = tradingDay(x.t, tz); (days[k] = days[k] || []).push(x); }
      const keys = Object.keys(days).sort();
      if (keys.length < 2) return null;
      const y = days[keys[keys.length - 2]];
      return { pdh: Math.max(...y.map(x => x.h)), pdl: Math.min(...y.map(x => x.l)) };
    }
    function equalGroups(h1) {
      const { H, L } = piv(h1, 2), tol = C.EQ_TOL;
      const grp = (idxs, key) => {
        const arr = idxs.map(i => ({ v: h1[i][key], i })).sort((a, b) => a.v - b.v), out = [];
        let i = 0;
        while (i < arr.length) {
          let j = i; while (j + 1 < arr.length && arr[j + 1].v <= arr[i].v * (1 + tol)) j++;
          if (j > i) out.push({ v: (arr[i].v + arr[j].v) / 2, i: Math.max(...arr.slice(i, j + 1).map(q => q.i)) });
          i = j + 1;
        }
        return out;
      };
      return { eqh: grp(H, 'h'), eql: grp(L, 'l') };
    }
    function equalLevels(h1) { const g = equalGroups(h1); return { eqh: g.eqh.map(q => q.v), eql: g.eql.map(q => q.v) }; }
    function sweptLevel(c, s, p, levels, tol) {
      for (const v of levels) {
        if (c[s].l < v && c[s].c > v && v - c[s].l <= Math.abs(v) * 0.01) return v;
        if (Math.abs(c[p].l - v) <= Math.abs(v) * tol) return v;
      }
      return null;
    }
    // nearest opposing internal liquidity on the 1H for the target; never below MIN_RR
    function internalTarget(h1, dir, en, sl) {
      const { H, L } = piv(h1, 2), risk = Math.abs(en - sl), minTp = dir === 'LONG' ? en + C.MIN_RR * risk : en - C.MIN_RR * risk;
      const pool = dir === 'LONG' ? H.map(i => h1[i].h).filter(v => v > en * 1.001) : L.map(i => h1[i].l).filter(v => v < en * 0.999);
      if (!pool.length) return minTp;
      const nearest = dir === 'LONG' ? Math.min(...pool) : Math.max(...pool);
      return Math.abs(nearest - en) / risk >= C.MIN_RR ? nearest : minTp;
    }
    function scanLong(c, a, levels) {
      const n = c.length, { H, L } = piv(c);
      for (let s = n - 1; s >= n - 16; s--) {
        const p = [...L].reverse().find(i => i < s - 2 && s - i <= 60 && c[s].l < c[i].l && c[s].c > c[i].l &&
          Math.min(...c.slice(i + 1, s).map(x => x.l)) >= c[i].l);
        if (p === undefined) continue;
        const lv = levels ? sweptLevel(c, s, p, levels, C.EQ_TOL * 3) : null;
        if (levels && lv === null && C.REQUIRE_LEVEL) continue;
        const ph = [...H].reverse().find(i => i < s);
        if (ph === undefined) continue;
        let d = -1;
        for (let i = s; i < Math.min(s + 7, n); i++) {
          if (c[i].c > c[i].o && c[i].c - c[i].o >= 0.8 * a && c[i].c > c[ph].h) { d = i; break; }
        }
        if (d < 0) continue;
        let ob = -1;
        for (let i = d - 1; i >= Math.max(0, s - 4); i--) { if (c[i].c < c[i].o) { ob = i; break; } }
        if (ob < 0) continue;
        const lo = c[ob].l, hi = c[ob].h, en = (lo + hi) / 2, sl = c[s].l - C.SL_BUF_ATR * a;
        const rng = c[d].h - c[d].l, dOuter = rng > 0 ? (c[d].c - c[d].l) / rng >= 1 - C.DISP_OUTER : false;
        let fvg = null; // gap left by the displacement push (needs the candle after it)
        if (d >= 1 && d + 1 < n && c[d + 1].l > c[d - 1].h) { const g = { lo: c[d - 1].h, hi: c[d + 1].l }; if (g.lo <= hi && g.hi >= lo) fvg = g; }
        return { t: c[s].t, age: n - 1 - d, lvl: c[p].l, lo, hi, en, sl, tp: en + 2 * (en - sl), major: lv !== null, pt: c[p].t, d, dOuter, fvg };
      }
      return null;
    }

    // ---------- liquidity ladder (nearest first) ----------
    function ladder(h1, px, a, ms, tz) {
      if (!h1 || h1.length < 40 || !a) return [];
      const n = h1.length, td = tradingDay(ms, tz), out = [];
      const swept = (v, high, from) => { for (let j = from + 1; j < n; j++) if (high ? h1[j].h > v : h1[j].l < v) return true; return false; };
      const add = (kind, label, v, high, from, forming) => out.push({ kind, label, price: v, high, side: v > px ? 'above' : 'below', atr: Math.abs(v - px) / a, swept: forming ? false : swept(v, high, from), forming: !!forming });
      let t0 = h1.findIndex(x => tradingDay(x.t, tz) === td); if (t0 < 0) t0 = n;
      const pd = prevDayLevels(h1, tz);
      if (pd) { add('PDH', 'Previous day high', pd.pdh, true, t0 - 1); add('PDL', 'Previous day low', pd.pdl, false, t0 - 1); }
      const sr = sessionRanges(h1, ms, tz);
      for (const [k, nm] of [['asia', 'Asia'], ['london', 'London']]) {
        const r = sr[k]; if (!r) continue;
        const idx = h1.findIndex(x => x.t === r.last);
        add(nm + ' H', nm + ' high', r.hi, true, idx, !r.done); add(nm + ' L', nm + ' low', r.lo, false, idx, !r.done);
      }
      const eq = equalGroups(h1);
      eq.eqh.forEach(g => add('EQH', 'Equal highs', g.v, true, g.i)); eq.eql.forEach(g => add('EQL', 'Equal lows', g.v, false, g.i));
      const { H, L } = piv(h1, 2), near = (v, arr) => arr.some(g => Math.abs(g.v - v) <= Math.abs(v) * C.EQ_TOL * 2);
      H.slice(-8).forEach(i => { if (!swept(h1[i].h, true, i) && !near(h1[i].h, eq.eqh)) add('SH', '1H swing high', h1[i].h, true, i); });
      L.slice(-8).forEach(i => { if (!swept(h1[i].l, false, i) && !near(h1[i].l, eq.eql)) add('SL', '1H swing low', h1[i].l, false, i); });
      return out.sort((p, q) => p.atr - q.atr);
    }
    function sessionRanges(h1, ms, tz) {
      const td = tradingDay(ms, tz), out = { asia: null, london: null };
      for (const x of h1) {
        if (tradingDay(x.t, tz) !== td) continue;
        const h = new Date(x.t).getUTCHours(), key = h < 7 ? 'asia' : h < 12 ? 'london' : null;
        if (!key) continue;
        const r = out[key] || (out[key] = { hi: -Infinity, lo: Infinity, last: 0, done: false, open: x.o });
        r.hi = Math.max(r.hi, x.h); r.lo = Math.min(r.lo, x.l); r.last = x.t;
      }
      for (const k of ['asia', 'london']) { const r = out[k]; if (r) r.done = new Date(r.last).getUTCHours() === (k === 'asia' ? 6 : 11) && ms >= r.last + 36e5; }
      return out;
    }
    // replaces "Waiting for a liquidity sweep": nearest untouched pool and the swing that must break after it
    function watchText(lad, c, px) {
      const pool = lad.find(p => !p.swept && !p.forming);
      if (!pool) return { text: 'No untouched liquidity pool in range.', pool: null, mustBreak: null };
      const { H, L } = piv(c), below = pool.side === 'below';
      const sw = below ? (H.length ? c[H.at(-1)].h : null) : (L.length ? c[L.at(-1)].l : null);
      return {
        pool, mustBreak: sw === null ? null : { side: below ? 'up' : 'down', price: sw },
        text: `Nearest pool: ${pool.label} ${fx(pool.price)} (${pool.atr.toFixed(1)} ATR ${pool.side}).` +
          (sw === null ? '' : ` After the sweep, price must close ${below ? 'above' : 'below'} the swing ${below ? 'high' : 'low'} at ${fx(sw)}.`)
      };
    }
    function biasStack(f) {
      const row = (label, c) => { const t = trendOf(c), b = lastBreak(c); return { label, trend: t, brk: b ? b.type + (b.dir > 0 ? ' up' : ' down') : null }; };
      return [row('Daily', f.d1), row('4H', f.h4), row('1H', f.h1), row(f.exTf || 'Exec', f.ex)];
    }

    // ---------- extra playbooks (each looks at the last closed candle only) ----------
    const PB = new Set(Array.isArray(C.PLAYBOOKS) ? C.PLAYBOOKS : String(C.PLAYBOOKS || 'smc').split(',').map(q => q.trim()));
    const PBN = { smc: 'Sweep + CHoCH + OB', pull: 'Trend pullback', sess: 'Asia sweep in London', box: 'Box breakout', amd: 'Judas swing (AMD)' };
    const BONUS = { pull: 'Strong close with the trend (top 40% of the candle)', sess: 'Sweep wick at least 0.3 ATR past the Asia extreme', box: 'Strong breakout candle (body 1 ATR, outer 30%)', amd: 'Manipulation wick at least 0.3 ATR past the Asia extreme' };
    const riskOk = (en, sl, a) => { const r = Math.abs(en - sl); return r >= 0.3 * a && r <= 4 * a; };
    // trend pullback: 1H trend and exec EMA20>EMA50, price dipped to the EMA20 and closed back with the trend
    function pullSetup(c, e20, e50, a, up, dn, i) {
      const x = c[i], rng = x.h - x.l; if (i < 52 || rng <= 0) return null;
      let lo3 = Infinity, hi3 = -Infinity, tl = false, ts = false, dl = false, ds = false;
      for (let j = i - 2; j <= i; j++) { lo3 = Math.min(lo3, c[j].l); hi3 = Math.max(hi3, c[j].h); if (c[j].l <= e20[j]) tl = true; if (c[j].h >= e20[j]) ts = true; if (j < i && c[j].c <= e20[j]) dl = true; if (j < i && c[j].c >= e20[j]) ds = true; }
      if (up && e20[i] > e50[i] && tl && dl && x.c > e20[i] && x.c > x.o) { const sl = lo3 - C.SL_BUF_ATR * a; if (riskOk(x.c, sl, a)) return { dir: 'LONG', en: x.c, sl, bonus: (x.c - x.l) / rng >= 0.6 }; }
      if (dn && e20[i] < e50[i] && ts && ds && x.c < e20[i] && x.c < x.o) { const sl = hi3 + C.SL_BUF_ATR * a; if (riskOk(x.c, sl, a)) return { dir: 'SHORT', en: x.c, sl, bonus: (x.h - x.c) / rng >= 0.6 }; }
      return null;
    }
    // Asia range swept during the London killzone, then closed back inside
    function sessSetup(c, a, as, i) {
      const x = c[i], h = new Date(x.t).getUTCHours();
      if (!as || !as.done || h < 7 || h > 9 || as.hi - as.lo < a) return null;
      if (x.l < as.lo && x.c > as.lo && x.c > x.o) { const sl = x.l - C.SL_BUF_ATR * a; if (riskOk(x.c, sl, a)) return { dir: 'LONG', en: x.c, sl, bonus: as.lo - x.l >= 0.3 * a, lvl: as.lo }; }
      if (x.h > as.hi && x.c < as.hi && x.c < x.o) { const sl = x.h + C.SL_BUF_ATR * a; if (riskOk(x.c, sl, a)) return { dir: 'SHORT', en: x.c, sl, bonus: x.h - as.hi >= 0.3 * a, lvl: as.hi }; }
      return null;
    }
    // Judas swing / AMD (accumulation, manipulation, distribution): the Asia range is the accumulation, a sweep of one side in the
    // London window is the manipulation, and the FIRST strong close back through the Asia open (without the other side being taken) starts the distribution.
    // Stop beyond the manipulation extreme. It only measures this pattern; it is opt-in (PLAYBOOKS) and unproven until the walk-forward ranks it.
    function amdSetup(c, a, as, i) {
      const x = c[i], h = new Date(x.t).getUTCHours();
      if (!as || !as.done || as.open == null || h < 8 || h > 11 || i < 20) return null;
      const rng = as.hi - as.lo, body = Math.abs(x.c - x.o); if (rng < a || rng > 10 * a || body < 0.8 * a) return null;
      const w = c.slice(i - 16, i + 1), lo = Math.min(...w.map(q => q.l)), hi = Math.max(...w.map(q => q.h));
      if (lo < as.lo && hi <= as.hi && x.c > as.open && x.c > x.o && c[i - 1].c <= as.open) { const sl = lo - C.SL_BUF_ATR * a; if (riskOk(x.c, sl, a)) return { dir: 'LONG', en: x.c, sl, bonus: as.lo - lo >= 0.3 * a, lvl: as.lo }; }
      if (hi > as.hi && lo >= as.lo && x.c < as.open && x.c < x.o && c[i - 1].c >= as.open) { const sl = hi + C.SL_BUF_ATR * a; if (riskOk(x.c, sl, a)) return { dir: 'SHORT', en: x.c, sl, bonus: hi - as.hi >= 0.3 * a, lvl: as.hi }; }
      return null;
    }
    // box breakout (Darvas style): a high that held 4+ candles, floor = lowest low since, entry on the retest of the ceiling
    function boxSetup(c, a, i) {
      if (i < 45) return null;
      const x = c[i], rng = x.h - x.l, body = Math.abs(x.c - x.o); if (rng <= 0 || body < 0.6 * a) return null;
      for (const dir of [1, -1]) {
        let k = -1, m = dir > 0 ? 0 : 1e18;
        for (let j = i - 40; j < i; j++) { const v = dir > 0 ? c[j].h : c[j].l; if (dir > 0 ? v > m : v < m) { m = v; k = j; } }
        if (k < i - 30 || k > i - 4) continue;
        let f = dir > 0 ? 1e18 : 0; for (let j = k; j < i; j++) f = dir > 0 ? Math.min(f, c[j].l) : Math.max(f, c[j].h);
        const hgt = Math.abs(m - f); if (hgt < 1.2 * a || hgt > 6 * a) continue;
        if (dir > 0 && x.c > m && x.c > x.o && c[i - 1].c <= m) { const sl = f - C.SL_BUF_ATR * a; if (riskOk(m, sl, a)) return { dir: 'LONG', en: m, sl, bonus: body >= a && (x.c - x.l) / rng >= 0.7, lvl: m }; }
        if (dir < 0 && x.c < m && x.c < x.o && c[i - 1].c >= m) { const sl = f + C.SL_BUF_ATR * a; if (riskOk(m, sl, a)) return { dir: 'SHORT', en: m, sl, bonus: body >= a && (x.h - x.c) / rng >= 0.7, lvl: m }; }
      }
      return null;
    }

    // ---------- analysis ----------
    function analyze0(all, now, h1, tz, ex) {
      now = now || new Date(); ex = ex || {};
      const c = all.slice(0, -1), px = all[all.length - 1].c, a = atr(c);
      const cl = c.map(x => x.c), e50 = ema(cl, 50).at(-1), e200 = ema(cl, 200).at(-1);
      const up5 = e50 > e200 && px > e50, dn5 = e50 < e200 && px < e50, h = now.getUTCHours(), found = [];
      const kz = (h >= 7 && h < 10) || (h >= 12 && h < 15);
      let up = up5, dn = dn5, adxV = null, levels = null, dr = null;
      if (h1 && h1.length >= 40) {
        const hc = h1.map(x => x.c), he50 = ema(hc, 50).at(-1), he200 = ema(hc, Math.min(200, hc.length - 1)).at(-1);
        up = he50 > he200 && px > he50; dn = he50 < he200 && px < he50;
        adxV = adx(h1);
        const pd = prevDayLevels(h1, tz || 'UTC'), eq = equalLevels(h1);
        levels = [...(eq.eqh || []), ...(eq.eql || [])]; if (pd) levels.push(pd.pdh, pd.pdl);
      }
      const flat = adxV !== null && adxV < C.ADX_MIN;
      const L = PB.has('smc') ? scanLong(c, a, levels) : null; if (L) found.push({ dir: 'LONG', kind: 'smc', ...L });
      const m = PB.has('smc') ? scanLong(mir(c), a, levels && levels.map(v => -v)) : null;
      if (m) found.push({ dir: 'SHORT', kind: 'smc', t: m.t, age: m.age, lvl: -m.lvl, lo: -m.hi, hi: -m.lo, en: -m.en, sl: -m.sl, tp: -m.tp, major: m.major,
        pt: m.pt, d: m.d, dOuter: m.dOuter, fvg: m.fvg ? { lo: -m.fvg.hi, hi: -m.fvg.lo } : null });
      const n = c.length, wantPB = PB.has('pull') || PB.has('sess') || PB.has('box') || PB.has('amd');
      if (wantPB && n > 60) {
        const e20 = PB.has('pull') ? ema(cl, 20) : null, e50s = PB.has('pull') ? ema(cl, 50) : null;
        const as = (PB.has('sess') || PB.has('amd')) && h1 && h1.length >= 40 ? sessionRanges(h1, now.getTime(), tz || 'UTC').asia : null;
        for (const i of [n - 1, n - 2]) {
          const raw = [];
          if (PB.has('pull') && h1 && h1.length >= 40) raw.push(['pull', pullSetup(c, e20, e50s, a, up, dn, i)]);
          if (PB.has('sess')) raw.push(['sess', sessSetup(c, a, as, i)]);
          if (PB.has('box')) raw.push(['box', boxSetup(c, a, i)]);
          if (PB.has('amd')) raw.push(['amd', amdSetup(c, a, as, i)]);
          for (const [kind, s] of raw) if (s) found.push({ dir: s.dir, kind, t: c[i].t, age: n - 1 - i, lvl: s.lvl || s.en, lo: s.en - 0.2 * a, hi: s.en + 0.2 * a,
            en: s.en, sl: s.sl, tp: s.en + 2 * (s.en - s.sl), major: false, pt: null, fvg: null, bonus: s.bonus });
        }
      }
      const pdOn = !C.LEGACY_SCORE || C.PD_ONLY;
      if (found.length && pdOn && h1 && h1.length >= 40) dr = dealingRange(h1);
      found.forEach(x => {
        const lg = x.dir === 'LONG', chips = [], add = (id, label, pts, hit) => chips.push({ id, label, pts, hit: !!hit });
        x.playbook = PBN[x.kind || 'smc'];
        if (x.kind && x.kind !== 'smc') {
          add('base', x.playbook + ' setup', 45, true);
          add('trend', 'With 1H trend', 15, lg ? up : dn);
          add('kz', 'Killzone', 10, kz);
          add('bonus', BONUS[x.kind], 10, x.bonus);
          add('adx', 'ADX not flat', 10, adxV !== null && !flat);
        } else {
        const base = h1 ? 45 : 65, weak = !C.LEGACY_SCORE && x.dOuter === false;
        add('sweep', weak ? 'Sweep + CHoCH + OB (displacement not in outer 25%)' : 'Sweep + CHoCH + OB', weak ? Math.min(base, 30) : base, true);
        add('key', 'Key level swept (PDH/PDL/EQ)', 20, x.major);
        add('trend', 'With 1H trend', 15, lg ? up : dn);
        add('kz', 'Killzone', 10, kz);
        add('ob', 'Price in order block', 10, (px >= x.lo && px <= x.hi) || Math.abs(px - x.en) <= a * 0.6);
        add('adx', 'ADX not flat', 10, adxV !== null && !flat);
        }
        if (pdOn) {
          x.zone = dr ? (x.en < dr.eq ? 'discount' : 'premium') : null;
          const agree = x.zone && (lg ? x.zone === 'discount' : x.zone === 'premium');
          if (x.zone && !agree) add('pdx', 'Premium/discount fights the trade', -15, true); else add('pd', 'Premium/discount agrees', 10, agree);
        }
        if (!C.LEGACY_SCORE && (!x.kind || x.kind === 'smc')) {
          add('fvg', 'FVG ∩ OB', 5, x.fvg);
          x.smt = ex.peer ? smtCheck(x.dir, x, ex.peer) : null;
          add('smt', 'SMT divergence', 5, x.smt === true);
        }
        let sc = 0; chips.forEach(q => { if (q.hit) sc += q.pts; });
        x.why = chips;
        if (h1 && h1.length >= 10) x.tp = internalTarget(h1, x.dir, x.en, x.sl);
        const prog = (lg ? px - x.en : x.en - px) / Math.abs(x.en - x.sl);
        x.sc = Math.max(0, Math.min(100, sc));
        x.st = lg ? (px <= x.sl ? 'INVALID' : px >= x.tp ? 'DONE' : prog >= 1 ? 'MISSED' : px <= x.hi ? 'IN ZONE' : 'WAITING')
                  : (px >= x.sl ? 'INVALID' : px <= x.tp ? 'DONE' : prog >= 1 ? 'MISSED' : px >= x.lo ? 'IN ZONE' : 'WAITING');
        x.live = x.st === 'IN ZONE' || x.st === 'WAITING';
        x.session = sessionRibbon(now.getTime(), tz || 'UTC').key;
      });
      if (flat) found.forEach(x => x.live = false);
      if (C.MIN_STOP > 0) found.forEach(x => { if (Math.abs(x.en - x.sl) / x.en < C.MIN_STOP / 100) x.live = false; });
      if (C.KZ_ONLY && !kz) found.forEach(x => x.live = false);
      if (C.HTF_ONLY && (ex.d1 || ex.h4)) {
        const t1 = trendOf(ex.d1), t4 = trendOf(ex.h4);
        found.forEach(x => { const bad = x.dir === 'LONG' ? 'down' : 'up'; if (t1 === bad || t4 === bad) { x.live = false; x.block = 'HTF only'; } });
      }
      found.sort((p, q) => (q.live - p.live) || (q.sc - p.sc) || (p.age - q.age));
      const res = { px, up, dn, adx: adxV, flat, a, sig: found[0] || null };
      if (ex.ctx) {
        const lad = ladder(h1, px, a, now.getTime(), tz || 'UTC');
        res.ctx = { ladder: lad, watch: watchText(lad, c, px), range: dr || dealingRange(h1), ribbon: sessionRibbon(now.getTime(), tz || 'UTC'),
          bias: biasStack({ d1: ex.d1, h4: ex.h4, h1, ex: c, exTf: ex.tf }) };
      }
      return res;
    }

    // ---------- simulated orders ----------
    function evalOrder(o, ms) {
      const lg = o.dir === 'LONG', ev = [];
      for (const x of ms) {
        if (o.st === 'PENDING') {
          if (lg ? x.l <= o.en : x.h >= o.en) { o.st = 'OPEN'; o.fillT = x.t; ev.push('fill'); }
          else if (lg ? x.h >= o.tp : x.l <= o.tp) { o.st = 'CANCELLED'; o.closeT = x.t; ev.push('cancel'); return ev; }
          else if (x.t - o.created > 12 * TFMS[o.tf]) { o.st = 'CANCELLED'; o.closeT = x.t; ev.push('expire'); return ev; }
        }
        if (o.st === 'OPEN') {
          if (lg ? x.l <= o.sl : x.h >= o.sl) {
            if (o.be) { o.st = 'BE'; o.r = 0; o.closeT = x.t; ev.push('be'); return ev; }
            o.st = 'LOSS'; o.r = -1; o.closeT = x.t; ev.push('loss'); return ev;
          }
          if (lg ? x.h >= o.tp : x.l <= o.tp) { o.st = 'WIN'; o.r = o.rr; o.closeT = x.t; ev.push('win'); return ev; }
          if (C.BE_AT_R != null && !o.be) { // honour a moved stop from the next candle on
            const r0 = Math.abs(o.en - o.sl), trig = lg ? o.en + C.BE_AT_R * r0 : o.en - C.BE_AT_R * r0;
            if (lg ? x.h >= trig : x.l <= trig) { o.sl0 = o.sl; o.sl = o.en; o.be = true; ev.push('be-set'); }
          }
        }
      }
      return ev;
    }

    // ---------- risk desk (paper) ----------
    const active = orders => orders.filter(o => o.st === 'OPEN' || o.st === 'PENDING');
    const closedRToday = (orders, td, tz) => orders.filter(o => (o.st === 'WIN' || o.st === 'LOSS' || o.st === 'BE') && o.closeT && tradingDay(o.closeT, tz) === td).reduce((s, o) => s + (o.r || 0), 0);
    const corrOf = (a, b) => {
      if (!a || !b) return 0; if (a === b) return 1;
      const m = C.CORR || {}, v = m[a] && m[a][b] != null ? m[a][b] : m[b] && m[b][a] != null ? m[b][a] : 0;
      return Math.min(1, Math.max(0, +v || 0));
    };
    // effective heat in R: every live risk counts 1R (0R once at breakeven), and each same-direction pair adds
    // correlation x the smaller of the two. Opposite directions add nothing (a cross-coin hedge is never perfect).
    const heatOf = list => {
      const w = list.map(o => (o.be ? 0 : 1)), raw = w.reduce((s, v) => s + v, 0); let extra = 0;
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++)
        if (list[i].dir === list[j].dir) extra += corrOf(list[i].sym, list[j].sym) * Math.min(w[i], w[j]);
      return { raw, extra, eff: raw + extra };
    };
    // r = the heat the cap is judged on (raw R unless CORR_HEAT is on); raw and eff are always given for display
    const openHeat = orders => { const a = active(orders), h = heatOf(a); return { n: a.length, r: C.CORR_HEAT ? h.eff : h.raw, raw: h.raw, eff: h.eff }; };
    function inBlackout(ms, tz) {
      if (!C.BLACKOUTS || !C.BLACKOUTS.length) return null;
      const o = localParts(ms, tz), now = (parseInt(o.hour, 10) % 24) * 60 + parseInt(o.minute, 10);
      for (const b of C.BLACKOUTS) {
        const mm = /^(\d{1,2}):(\d{2})$/.exec(b.hm || ''); if (!mm) continue;
        const d = ((now - (+mm[1] * 60 + +mm[2]) + 720 + 1440) % 1440) - 720;
        if (d >= -(b.before || 0) && d <= (b.after || 0)) return b.hm;
      }
      return null;
    }
    // reason a NEW order must not be placed, or null. Open trades are never touched by these gates.
    // ---------- expectancy dashboard (pure; closed orders in, numbers out) ----------
    const scoreBand = sc => sc >= 90 ? '90+' : sc >= 80 ? '80-89' : sc >= 70 ? '70-79' : '<70';
    const comboOf = o => (o.kind || 'smc') + '|' + scoreBand(o.sc);
    const statRow = list => {
      const n = list.length, rs = list.map(o => o.r || 0), sum = a => a.reduce((s, v) => s + v, 0);
      const W = list.filter(o => o.st === 'WIN'), L = list.filter(o => o.st === 'LOSS'), dec = W.length + L.length;
      const gw = sum(rs.filter(r => r > 0)), gl = -sum(rs.filter(r => r < 0));
      return { n, wins: W.length, losses: L.length, be: n - dec,
        winRate: n ? W.length / n : null,                 // wins / all closed trades (breakeven counts as not a win)
        avgR: n ? sum(rs) / n : null,                     // mean R over all closed trades, breakeven = 0R
        expectancy: dec ? (W.length / dec) * (sum(W.map(o => o.r || 0)) / W.length || 0) - (L.length / dec) * (-sum(L.map(o => o.r || 0)) / L.length || 0) : null, // per decided trade: pWin x avgWin - pLoss x avgLoss
        pf: gl ? gw / gl : (gw > 0 ? Infinity : null) };  // gross win R / gross loss R, Infinity = no losses yet
    };
    function performance(orders) {
      const closed = (orders || []).filter(o => o.st === 'WIN' || o.st === 'LOSS' || o.st === 'BE');
      const by = f => { const m = {}; closed.forEach(o => (m[f(o)] = m[f(o)] || []).push(o)); const r = {}; for (const k in m) r[k] = statRow(m[k]); return r; };
      return { all: statRow(closed), playbook: by(o => o.kind || 'smc'), band: by(o => scoreBand(o.sc)),
        session: by(o => o.session || sessionRibbon(o.fillT || o.created, 'UTC').key), combo: by(comboOf) };
    }

    // ---- self-learning with guardrails: blocks only, never raises risk ----
    const wilsonHi = (w, n, z = 1.96) => { if (!n) return 1; const p = w / n, d = 1 + z * z / n; return Math.min(1, (p + z * z / (2 * n) + z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d); };
    function autoLearn(orders, prev, ms, opt) {
      const o = Object.assign({ minN: 20, windowDays: 45, maxBlocks: 3 }, opt || {}), from = ms - o.windowDays * 864e5;
      const st = {}, closed = (orders || []).filter(x => (x.st === 'WIN' || x.st === 'LOSS') && x.sym && x.dir && (x.src === 'bt' || (x.closeT || x.fillT || x.created || 0) >= from)); // backtest seed trades always count; live trades only inside the window
      for (const x of closed) for (const k of ['c:' + comboOf(x), 's:' + x.sym + '|' + x.dir]) {
        const b = st[k] || (st[k] = { w: 0, n: 0, be: 0 }); b.n++; b.w += x.st === 'WIN'; b.be += 1 / (1 + (x.rr || 2));
      }
      const cand = [];
      for (const k in st) { const b = st[k], be = b.be / b.n, hi = wilsonHi(b.w, b.n); if (b.n >= o.minN && hi < be) cand.push({ key: k, n: b.n, winRate: Math.round(b.w / b.n * 1000) / 1000, be: Math.round(be * 1000) / 1000, gap: be - hi }); }
      cand.sort((a, b) => b.gap - a.gap);
      const old = (prev && prev.blocks) || [], oldMap = {}; old.forEach(b => { oldMap[b.key] = b; });
      const blocks = cand.slice(0, o.maxBlocks).map(c => ({ key: c.key, n: c.n, winRate: c.winRate, be: c.be, since: oldMap[c.key] ? oldMap[c.key].since : ms }));
      const events = [], keys = {}; blocks.forEach(b => { keys[b.key] = 1; if (!oldMap[b.key]) events.push({ at: ms, type: 'blocked', key: b.key, n: b.n, winRate: b.winRate, be: b.be }); });
      old.forEach(b => { if (!keys[b.key]) events.push({ at: ms, type: 'released', key: b.key }); });
      return { blocks, events, state: { updated: ms, closedInWindow: closed.length, windowDays: o.windowDays, minN: o.minN, blocks, log: (((prev && prev.log) || []).concat(events)).slice(-20) } };
    }
    function learnInput(live, seed, ms) { // backtest seed first, then only the live trades made after the seed was built (no double counting)
      const ok = seed && Array.isArray(seed.orders) && seed.made && ms - seed.made < 75 * 864e5;
      if (!ok) return (live || []).slice();
      return seed.orders.map(o => Object.assign({}, o, { src: 'bt' })).concat((live || []).filter(o => (o.closeT || o.fillT || o.created || 0) > seed.made));
    }
    function learnLabel(key) {
      const [t, v] = [key.slice(0, 1), key.slice(2)];
      if (t === 'c') { const [kind, band] = v.split('|'); return `${PBN[kind] || kind} ${band}`; }
      const [sym, dir] = v.split('|'); return `${sym.replace('USDT', '')} ${dir.toLowerCase()}`;
    }
    const setAutoBlocks = list => { C.AUTO_BLOCK = list || []; };
    function riskBlock(orders, x, ms, tz, sym) { // sym (or x.sym) is the coin of the new order; without it no correlation is applied
      const td = tradingDay(ms, tz);
      if (C.DAILY_LOSS_R != null && closedRToday(orders, td, tz) <= -C.DAILY_LOSS_R) return 'daily loss lock';
      if (C.DISABLED && C.DISABLED.length && C.DISABLED.indexOf(comboOf(x)) >= 0) return `${PBN[x.kind || 'smc']} ${scoreBand(x.sc)} is switched off`;
      if (C.AUTO_BLOCK && C.AUTO_BLOCK.length) { const k1 = 'c:' + comboOf(x), k2 = 's:' + (sym || x.sym) + '|' + x.dir; if (C.AUTO_BLOCK.indexOf(k1) >= 0 || C.AUTO_BLOCK.indexOf(k2) >= 0) return `learned to avoid ${learnLabel(C.AUTO_BLOCK.indexOf(k1) >= 0 ? k1 : k2)}`; }
      if (C.MAX_HEAT_R != null) {
        if (C.CORR_HEAT) {
          const after = heatOf(active(orders).concat([{ sym: sym || x.sym, dir: x.dir }])).eff;
          if (after > C.MAX_HEAT_R + 1e-9) return `max open heat (correlated ${after.toFixed(2)}R would exceed ${C.MAX_HEAT_R}R)`;
        } else if (openHeat(orders).r + 1 > C.MAX_HEAT_R) return 'max open heat';
      }
      if (C.MAX_SAME_DIR > 0 && active(orders).filter(o => o.dir === x.dir).length >= C.MAX_SAME_DIR) return `same-direction cap (${C.MAX_SAME_DIR})`;
      if (inBlackout(ms, tz)) return 'news blackout';
      return null;
    }

    // ---------- volume check: "don't count the touches, look at the volume" ----------
    function vpStats(c, n) {
      const w = c.filter(q => q.v > 0).slice(-n); if (w.length < Math.min(n, 48)) return null;
      let lo = Infinity, hi = -Infinity; w.forEach(q => { if (q.l < lo) lo = q.l; if (q.h > hi) hi = q.h; });
      const B = 40, step = (hi - lo) / B || 1, vol = new Array(B).fill(0);
      w.forEach(q => { const a = Math.min(B - 1, Math.floor((q.l - lo) / step)), b = Math.min(B - 1, Math.floor((q.h - lo) / step)); for (let k = a; k <= b; k++) vol[k] += q.v / (b - a + 1); });
      let poc = 0; vol.forEach((v, k) => { if (v > vol[poc]) poc = k; });
      const atr = w.slice(-14).reduce((s, q) => s + (q.h - q.l), 0) / Math.min(14, w.length);
      return { lo, step, vol, poc, atr };
    }
    // true when the entry has company (volume at its price, at least VP_MIN_REL of the busiest price) and the busiest price (point of control) is within VP_MAX_ATR of the entry. No volume data: never blocks.
    function vpOk(all, x, force) {
      if (!(force || C.VP_FILTER)) return true;
      const st = vpStats(all, C.VP_N); if (!st || !(st.vol[st.poc] > 0)) return true;
      const k = Math.min(st.vol.length - 1, Math.max(0, Math.floor((x.en - st.lo) / st.step)));
      const near = Math.max(st.vol[Math.max(0, k - 1)], st.vol[k], st.vol[Math.min(st.vol.length - 1, k + 1)]);
      const pocP = st.lo + (st.poc + 0.5) * st.step;
      return near / st.vol[st.poc] >= C.VP_MIN_REL && Math.abs(pocP - x.en) <= C.VP_MAX_ATR * st.atr;
    }
    function analyze(all, now, h1, tz, ex) {
      const r = analyze0(all, now, h1, tz, ex);
      if (r && r.sig && !vpOk(all, r.sig)) { r.vpBlocked = true; r.sig = null; }
      return r;
    }
    // the same trade as three schools would name it (a label view, it does not add confirmation)
    function views(x, fx2) {
      const f = fx2 || (v => String(v)), up = x.dir === 'LONG', k = x.kind || 'smc', side = up ? 'Buy' : 'Sell';
      const lvl = x.lvl !== undefined ? f(x.lvl) : '', ob = x.lo !== undefined ? `${f(x.lo)} to ${f(x.hi)}` : '';
      const T = {
        smc: [`${up ? 'Sell' : 'Buy'}-side liquidity taken at ${lvl}, then displacement`, `${up ? 'Bullish' : 'Bearish'} order block ${ob}${x.fvg ? ' with a fair value gap' : ''}`, `${up ? 'Support' : 'Resistance'} near ${lvl}, price rejected`],
        pull: ['Retracement in the trend, continuation entry', 'Trend intact, pullback into the average zone', 'Trend pullback to the moving average'],
        sess: [`Asia ${up ? 'low' : 'high'} liquidity swept in the London killzone`, `Range liquidity taken at ${lvl}, reversal`, `False break of the Asia range at ${lvl}`],
        box: ['Consolidation, then displacement out of the range', 'Range break with structure shift', `Breakout from the box at ${lvl}`],
        amd: ['Accumulation, manipulation, distribution (Judas swing)', `Manipulation sweep at ${lvl}, then reversal`, 'False break then reversal']
      }[k] || ['', '', ''];
      return [{ school: 'ICT', say: T[0], act: side }, { school: 'SMC', say: T[1], act: side }, { school: 'Price Action', say: T[2], act: side }];
    }
    return { cfg: C, views, vpOk, analyze, evalOrder, scanLong, mir, tradingDay, localParts, localHour, validTz, piv, ema, atr, adx, fx,
      prevDayLevels, equalLevels, equalGroups, internalTarget, ladder, watchText, sessionRanges, sessionRibbon, biasStack, dealingRange,
      trendOf, lastBreak, smtCheck, peerOf, killzone, riskBlock, autoLearn, learnInput, learnLabel, setAutoBlocks, closedRToday, openHeat, heatOf, corrOf, performance, scoreBand, comboOf, inBlackout, hmText, PBN };
  }
  return { create, DEFAULTS, PLAYBOOK_NAMES: { smc: 'Sweep + CHoCH + OB', pull: 'Trend pullback', sess: 'Asia sweep in London', box: 'Box breakout', amd: 'Judas swing (AMD)' }, TFMS, SESS, mir, piv, ema, atr, adx, tradingDay, localParts, validTz, trendOf, lastBreak, dealingRange, smtCheck, peerOf, sessionRibbon, killzone, hmText };
});
